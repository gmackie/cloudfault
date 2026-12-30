import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Miniflare } from "miniflare";
import { ScenarioController } from "../packages/core/dist/index.js";
import { verifyDurableObjectRestart } from "../packages/cloudflare/dist/index.js";

const worker = `
import { DurableObject } from "cloudflare:workers";
const revision = "__REVISION__";
export class Fixture extends DurableObject {
  instanceId = crypto.randomUUID();
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/arm") {
      await this.ctx.storage.put("intent", "pending-timer");
      await this.ctx.storage.setAlarm(Date.now() + 3000);
    }
    return Response.json({
      instanceId: this.instanceId,
      intentId: await this.ctx.storage.get("intent"),
      completed: (await this.ctx.storage.get("completed")) ?? false,
    });
  }
  async alarm() {
    const intentId = await this.ctx.storage.get("intent");
    await this.ctx.storage.put("completed", true);
    await this.env.WITNESS.fetch("http://witness/", {
      method: "POST",
      body: JSON.stringify({ intentId, instanceId: this.instanceId, revision }),
    });
  }
}
export default { fetch(request, env) { return env.ACTOR.getByName("fixture").fetch(request); } };
`;

test("process replacement preserves SQLite intent and independently witnesses the timer", async (t) => {
  const storage = await mkdtemp(join(tmpdir(), "cloudfault-restart-"));
  let runtime;
  t.after(async () => {
    await runtime?.dispose();
    await rm(storage, { recursive: true, force: true });
  });
  let deliverWitness;
  const witness = new Promise((resolve) => { deliverWitness = resolve; });
  let actorReads = 0;
  const start = async (revision) => {
    runtime = new Miniflare({
      modules: true,
      script: worker.replace("__REVISION__", revision),
      compatibilityDate: "2026-07-30",
      durableObjects: { ACTOR: { className: "Fixture", useSQLite: true } },
      durableObjectsPersist: storage,
      serviceBindings: { WITNESS: async (request) => {
        deliverWitness(await request.json());
        return new Response(null, { status: 204 });
      } },
    });
    await runtime.ready;
  };
  const call = async (path) => {
    actorReads++;
    return (await runtime.dispatchFetch(`http://fixture${path}`)).json();
  };

  await start("v1");
  const controller = new ScenarioController({ id: "restart", perturbations: [] });
  let armed;
  const result = await verifyDurableObjectRestart({
    kind: "process-replacement",
    controller,
    observe: async () => {
      if (armed) return call("/inspect");
      armed = await call("/arm");
      return armed;
    },
    replace: async () => {
      await runtime.dispose();
      runtime = undefined;
      await start("v2");
    },
    waitForRecovery: async () => {
      let timer;
      const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("missing independent alarm witness")), 7500);
      });
      try {
        const observed = await Promise.race([witness, timeout]);
        assert.equal(actorReads, 1);
        assert.equal(observed.revision, "v2");
        return observed;
      } finally {
        clearTimeout(timer);
      }
    },
  });
  assert.equal(result.before.instanceId, armed.instanceId);
  assert.equal(result.after.intentId, "pending-timer");
  assert.equal(result.after.completed, true);
  assert.equal(result.witness.instanceId, result.after.instanceId);
  assert.notEqual(result.after.instanceId, armed.instanceId);
  assert.equal(controller.history.snapshot().at(-1).tags.name, "durable-object-process-replacement");
});

test("a returned lifecycle callback supplies no cold-instance evidence on its own", async () => {
  await assert.rejects(verifyDurableObjectRestart({
    kind: "eviction",
    observe: () => ({ instanceId: "same", intentId: "retained" }),
    replace: () => {},
  }), /instance did not change/);
});
