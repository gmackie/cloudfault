import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const consumer = process.env.CLOUDFAULT_CONSUMER;
if (!consumer || !isAbsolute(consumer)) {
  throw new Error("CLOUDFAULT_CONSUMER must name a clean consumer containing the installed CloudFault tarball");
}
const requirePacked = createRequire(join(consumer, "package.json"));
const manifestPath = requirePacked.resolve("@gmacko/cloudfault/package.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const cloudfault = join(dirname(manifestPath), manifest.exports["."].import);
const { checkIdempotent, durableBoundaryFault, inspectDurableHistory } = await import(pathToFileURL(cloudfault).href);

const bundle = await build({
  alias: { "@gmacko/cloudfault": cloudfault },
  entryPoints: [fileURLToPath(new URL("./worker.mjs", import.meta.url))],
  bundle: true, format: "esm", platform: "browser", target: "es2023", write: false,
  external: ["cloudflare:workers", "node:*"], metafile: true,
});
const effectCopies = Object.keys(bundle.metafile.inputs).filter((path) => path.endsWith("node_modules/effect/dist/Effect.js"));
assert.equal(effectCopies.length, 1);

async function eventually(sample, accept, timeoutMs = 10000) {
  let value;
  const deadline = performance.now() + timeoutMs;
  do {
    value = await sample();
    if (accept(value)) return value;
    await setTimeout(25);
  } while (performance.now() < deadline);
  assert.fail(`No expected result within ${timeoutMs}ms. Last observation: ${JSON.stringify(value)}`);
}

async function setup(t) {
  const storage = await mkdtemp(join(tmpdir(), "cloudfault-engine-"));
  const calls = [];
  const effects = [];
  const histories = [];
  const receiver = async (request) => {
    const path = new URL(request.url).pathname;
    const value = await request.json();
    if (path === "/history") {
      histories.push(value);
      return Response.json(null);
    }
    if (path !== "/effect") return new Response(null, { status: 404 });
    calls.push(value);
    const existing = effects.find(({ id }) => id === value.id);
    if (existing) {
      if (existing.input !== value.input) return new Response("conflicting input", { status: 409 });
      return Response.json(existing.receipt);
    }
    const receipt = `receipt:${value.id}`;
    effects.push({ id: value.id, input: value.input, receipt });
    return Response.json(receipt);
  };
  const boot = (revision) => {
    const binding = (exportName) => ({ type: "durable-object", worker: "qualification", exportName });
    return new Miniflare({
      cf: false,
      telemetry: { enabled: false },
      resourcePersistencePath: storage,
      workers: [{ config: {
        name: "qualification",
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "worker.mjs", modules: {
          "worker.mjs": { type: "esm", contents: bundle.outputFiles[0].text },
        } },
        exports: {
          ClusterWorkflow: { type: "durable-object", storage: "sqlite" },
          Operations: { type: "durable-object", storage: "sqlite" },
        },
        env: {
          WORKFLOWS: binding("ClusterWorkflow"),
          OPERATIONS: binding("Operations"),
          RECEIVER: { type: "fetcher", handler: receiver },
          REVISION: { type: "text", value: revision },
        },
      } }],
    });
  };
  let runtime = boot("v1");
  t.after(async () => {
    try { await runtime.dispose(); }
    finally { await rm(storage, { recursive: true, force: true }); }
  });
  return {
    calls, effects, histories,
    async replace() {
      await runtime.dispose();
      runtime = boot("v2");
      await runtime.ready;
    },
    async call(path, mode, payload) {
      const response = await runtime.dispatchFetch(`http://fixture/${path}`, {
        method: "POST", body: JSON.stringify({ mode, payload }),
      });
      assert.ok(response.ok, !response.ok ? await response.text() : undefined);
      return response.json();
    },
  };
}

function assertHistory(events, target, actual) {
  assert.equal(events.length, 2);
  const fault = durableBoundaryFault(target, "rpc", "lose-reply");
  const reports = events.map(({ history }, index) => inspectDurableHistory(history, {
    requiredPerturbations: index === 0 ? [fault] : [],
    rejectUnexpectedPerturbations: true,
  }));
  for (const { check } of reports) assert.equal(check.valid, true, JSON.stringify(check));
  const [first, second] = reports.map(({ attempts }) => attempts[0]);
  assert.deepEqual([first.observed, second.observed], ["indeterminate", "success"]);
  assert.deepEqual([first.outcome, second.outcome], [actual, actual]);
  assert.equal(first.operation.logicalId, second.operation.logicalId);
  assert.notEqual(first.operation.id, second.operation.id);
  assert.deepEqual([first.operation.attempt, second.operation.attempt], [1, 2]);
  return [first, second].map(({ completion }) => completion.outcome.evidence.receipt);
}

for (const mode of ["native-effect", "durability"]) {
  test(`${mode}: lost activity reply retries under the original logical ID`, { timeout: 20000 }, async (t) => {
    const run = await setup(t);
    const payload = { id: mode, input: "original", cut: true, delay: 1 };
    const start = await run.call("start", mode, payload);
    const result = await eventually(() => run.call("result", mode, payload), ({ status }) => status === "completed");
    assert.equal(result.result, `receipt:${payload.id}`);
    assert.equal(await run.call("start", mode, payload), start);
    assert.deepEqual(run.calls.map(({ id, attempt }) => [id, attempt]), [[payload.id, 1], [payload.id, 2]]);
    assert.deepEqual(run.effects, [{ id: payload.id, input: payload.input, receipt: result.result }]);
    assert.equal(checkIdempotent(run.effects, ({ id }) => id).valid, true);
    assert.deepEqual(assertHistory(run.histories, mode, "committed"), [result.result, result.result]);
  });
}

test("hybrid: an independently witnessed restart recovers a lost workflow admission reply", { timeout: 35000 }, async (t) => {
  const run = await setup(t);
  const payload = { id: "hybrid", input: "original", cut: true, delay: 1 };
  await run.call("start", "hybrid", payload);
  await eventually(() => run.histories, (items) => items.some(({ target }) => target === "hybrid"));
  const pending = await eventually(() => run.call("result", "hybrid", payload), (result) =>
    result.status === "pending" && result.attempt === 1 && result.lastError?.includes("durable-lose-reply"));
  const alarm = await eventually(() => run.call("alarm", "hybrid", payload), (at) => at !== null && at >= pending.nextAttemptAt);
  const remaining = alarm - Date.now();
  assert.ok(remaining > 0, "Retry alarm must still be pending at replacement");
  await run.replace();
  // Only the independent receiver is sampled until the replacement actually retries.
  const admission = await eventually(() => run.histories.filter(({ target }) => target === "hybrid"),
    (items) => items.length === 2, Math.max(0, alarm - Date.now()) + 5000);
  const ids = assertHistory(admission, "hybrid", "indeterminate");
  assert.deepEqual(admission.map(({ revision }) => revision), ["v1", "v2"]);
  await eventually(() => run.effects, (effects) => effects.length === 1);
  const registered = await eventually(() => run.call("result", "hybrid", payload), ({ status }) => status === "completed");
  assert.match(registered.result, /^[a-f0-9]+$/);
  assert.deepEqual(ids, [registered.result, registered.result]);
  const completed = await eventually(() => run.call("result", "native-effect", payload), ({ status }) => status === "completed");
  assert.equal(completed.executionId, registered.result);
  assert.equal(completed.result, `receipt:${payload.id}`);
  assert.ok(run.calls.length >= 1);
  assert.ok(run.calls.every(({ id }) => id === payload.id));
  assert.deepEqual(run.effects, [{ id: payload.id, input: payload.input, receipt: completed.result }]);
});
