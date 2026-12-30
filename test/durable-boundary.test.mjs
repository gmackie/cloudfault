import assert from "node:assert/strict";
import { test } from "node:test";
import { History, ScenarioController, durableBoundaryFault, runDurableOperation, DurableBoundaryError } from "../packages/core/dist/index.js";

const operation = { id: "run:1", logicalId: "run", process: "caller", target: "actor", name: "rpc" };

test("a reply cut preserves the effect and the attempt's caller uncertainty", async () => {
  const fault = durableBoundaryFault("actor", "rpc", "lose-reply");
  let time = 0;
  const controller = new ScenarioController({ id: "reply", perturbations: [fault] }, { history: new History(() => time++) });
  const ledger = new Map();
  await assert.rejects(runDurableOperation(controller, operation, () => {
    ledger.set("run", "stored");
    return ledger.get("run");
  }, { observeResult: () => ({ actual: "committed" }) }), DurableBoundaryError);
  assert.equal(ledger.get("run"), "stored");
  assert.deepEqual(controller.history.snapshot().map(({ type, at }) => [type, at]), [["invoke", 0], ["fault", 1], ["info", 2]]);
  assert.equal(controller.activations()[0].at, 1);
  assert.equal(controller.history.snapshot().at(-1).outcome.actual, "committed");
  assert.equal(controller.history.snapshot().at(-1).outcome.observed, "indeterminate");
});

test("a cut action has its own execution index and can drive a policy change", async () => {
  const fault = durableBoundaryFault("actor", "before-provider", "interrupt");
  const controller = new ScenarioController({ id: "revoke", perturbations: [fault] });
  let allowed = true;
  let effects = 0;
  const result = await runDurableOperation(controller, { ...operation, executionIndex: "provided#1", occurrence: 1 }, ({ checkpoint }) => {
    checkpoint("before-claim");
    assert.equal(allowed, true);
    checkpoint("before-provider");
    if (!allowed) return "revoked";
    effects++;
    return "applied";
  }, {
    onInterrupt: () => { allowed = false; },
    observeResult: () => ({ actual: "not-committed", observed: "definite-failure" }),
  });
  assert.equal(result, "revoked");
  assert.equal(effects, 0);
  const events = controller.history.snapshot();
  const faultEvent = events.find(({ type }) => type === "fault");
  assert.equal(faultEvent.operation.parentId, operation.id);
  assert.equal(faultEvent.operation.logicalId, operation.logicalId);
  assert.match(faultEvent.operation.executionIndex, /^provided#1\/actor\.before-provider/);
  assert.equal(events.at(-1).outcome.actual, "not-committed");
});

test("an async JavaScript interrupt callback fails at the synchronous cut", async () => {
  const fault = durableBoundaryFault("actor", "commit", "interrupt");
  const controller = new ScenarioController({ id: "invalid-handler", perturbations: [fault] });
  await assert.rejects(runDurableOperation(controller, operation, ({ checkpoint }) => {
    checkpoint("commit");
    assert.fail("the commit path continued");
  }, { onInterrupt: async () => {} }), /must be synchronous/);
});

test("a pre-dispatch fault rejects before the native action is called", async () => {
  const fault = durableBoundaryFault("actor", "rpc", "reject");
  const controller = new ScenarioController({ id: "reject", perturbations: [fault] });
  await assert.rejects(runDurableOperation(controller, operation, () => {
    assert.fail("native operation was dispatched");
  }), DurableBoundaryError);
  assert.equal(controller.history.snapshot().at(-1).outcome.observed, "definite-failure");
});
