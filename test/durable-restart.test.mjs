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
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => ctx.storage.transactionSync(() => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
      this.sql.exec("INSERT INTO schema_version SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM schema_version)");
      this.sql.exec("CREATE TABLE IF NOT EXISTS intent (id TEXT PRIMARY KEY, completed INTEGER NOT NULL)");
      if (revision === "v1" || this.version() >= 2) return;
      this.sql.exec("ALTER TABLE intent ADD COLUMN completed_by TEXT");
      if (revision === "interrupted-v2") throw new Error("interrupted SQLite upgrade");
      this.sql.exec("UPDATE schema_version SET version = 2");
    }));
  }
  version() {
    return this.sql.exec("SELECT version FROM schema_version").one().version;
  }
  async admit(withTimer) {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO intent (id, completed) VALUES ('pending-timer', 0)");
      if (withTimer) this.ctx.storage.setAlarm(Date.now() + 3000);
    });
    await this.ctx.storage.sync();
    return this.observe();
  }
  observe() {
    const row = this.sql.exec("SELECT id, completed FROM intent").one();
    const result = {
      instanceId: this.instanceId, intentId: row.id, completed: Boolean(row.completed), schema: this.version(),
      columns: this.sql.exec("PRAGMA table_info(intent)").toArray().map(({ name }) => name),
    };
    if (revision === "v2") result.completedBy = this.sql.exec("SELECT completed_by FROM intent").one().completed_by;
    return result;
  }
  async alarm() {
    if (revision === "v1") {
      this.sql.exec("UPDATE intent SET completed = 1 WHERE completed = 0");
    } else {
      this.sql.exec("UPDATE intent SET completed = 1, completed_by = ? WHERE completed = 0", revision);
    }
    await this.ctx.storage.sync();
    const { instanceId, intentId, schema } = this.observe();
    await this.env.WITNESS.fetch("http://witness/", {
      method: "POST", body: JSON.stringify({ instanceId, intentId, schema, revision }),
    });
  }
}
export default {
  async fetch(request, env) {
    const actor = env.ACTOR.getByName("fixture");
    try {
      const path = new URL(request.url).pathname;
      const result = path === "/inspect" ? await actor.observe() : await actor.admit(path === "/arm");
      return Response.json(result);
    } catch (error) {
      return new Response(String(error), { status: 500 });
    }
  },
};
`;

async function setup(t) {
  const storage = await mkdtemp(join(tmpdir(), "cloudfault-restart-"));
  let runtime;
  let deliverWitness;
  const witness = new Promise((resolve) => { deliverWitness = resolve; });
  const stop = async () => {
    if (runtime) await runtime.dispose();
    runtime = undefined;
  };
  t.after(async () => {
    try { await stop(); }
    finally { await rm(storage, { recursive: true, force: true }); }
  });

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
  await start("v1");
  let actorReads = 0;
  const call = async (path) => {
    actorReads++;
    const response = await runtime.dispatchFetch(`http://fixture${path}`);
    if (!response.ok) throw new Error(await response.text());
    return response.json();
  };
  return {
    witness,
    call,
    actorReads: () => actorReads,
    async replace(revision) {
      await stop();
      await start(revision);
    },
  };
}

test("cold SQLite upgrade recovers a pending timer and preserves the result for the previous reader", async (t) => {
  const local = await setup(t);
  const controller = new ScenarioController({ id: "restart", perturbations: [] });
  let armed;
  const result = await verifyDurableObjectRestart({
    kind: "process-replacement",
    controller,
    observe: async () => {
      if (armed) return local.call("/inspect");
      armed = await local.call("/arm");
      return armed;
    },
    replace: () => local.replace("v2"),
    waitForRecovery: async () => {
      let timer;
      const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("missing independent alarm witness")), 7500);
      });
      try {
        const observed = await Promise.race([local.witness, timeout]);
        assert.equal(local.actorReads(), 1);
        assert.equal(observed.revision, "v2");
        assert.equal(observed.schema, 2);
        return observed;
      } finally {
        clearTimeout(timer);
      }
    },
  });
  assert.equal(result.before.schema, 1);
  assert.deepEqual(result.before.columns, ["id", "completed"]);
  assert.equal(result.after.schema, 2);
  assert.deepEqual(result.after.columns, ["id", "completed", "completed_by"]);
  assert.equal(result.after.intentId, "pending-timer");
  assert.equal(result.after.completed, true);
  assert.equal(result.after.completedBy, "v2");
  assert.equal(result.witness.instanceId, result.after.instanceId);
  assert.equal(controller.history.snapshot().at(-1).tags.name, "durable-object-process-replacement");

  await local.replace("v1");
  const rollback = await local.call("/inspect");
  assert.notEqual(rollback.instanceId, result.after.instanceId);
  assert.equal(rollback.intentId, result.after.intentId);
  assert.equal(rollback.completed, true);
  assert.equal(rollback.schema, 2);
});

test("an interrupted migration rolls back its DDL and a subsequent upgrade can retry", async (t) => {
  const local = await setup(t);
  const admitted = await local.call("/admit");
  await local.replace("interrupted-v2");
  await assert.rejects(local.call("/inspect"), /interrupted SQLite upgrade/);

  await local.replace("v1");
  const restored = await local.call("/inspect");
  assert.equal(restored.intentId, admitted.intentId);
  assert.equal(restored.completed, false);
  assert.equal(restored.schema, 1);
  assert.deepEqual(restored.columns, ["id", "completed"]);

  await local.replace("v2");
  const upgraded = await local.call("/inspect");
  assert.equal(upgraded.schema, 2);
  assert.equal(upgraded.intentId, admitted.intentId);
  assert.equal(upgraded.completedBy, null);
});

test("a returned lifecycle callback supplies no cold-instance evidence on its own", async () => {
  await assert.rejects(verifyDurableObjectRestart({
    kind: "eviction",
    observe: () => ({ instanceId: "same", intentId: "retained" }),
    replace: () => {},
  }), /instance did not change/);
});
