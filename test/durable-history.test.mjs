import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkAcknowledgedDurability,
  checkAtomicStateEvent,
  checkBoundedRecovery,
  checkFencedEffects,
  checkIdempotent,
  checkRevisionMonotonicity,
  durableBoundaryFault,
  History,
  inspectDurableHistory,
  minimizeActivatedFailure,
  runDurableOperation,
  runInterleaving,
  ScenarioController,
  SeededRandom,
} from "../packages/core/dist/index.js";

const root = { id: "first", name: "dispatch", process: "host", target: "receiver", logicalId: "intent" };

test("joins a lost reply, a definitely failed retry, and a successful reconciliation by identity", () => {
  let tick = 0;
  const history = new History(() => tick++);
  history.invoke(root);
  history.complete(root, "info", undefined, { observed: "indeterminate", actual: "committed" });
  const retry = { ...root, id: "retry", parentId: root.id, attempt: 2 };
  history.invoke(retry);
  history.complete(retry, "fail", undefined, { observed: "definite-failure", actual: "not-committed" });
  const readback = { ...root, id: "readback", parentId: retry.id, name: "reconcile" };
  history.invoke(readback);
  history.complete(readback, "ok", undefined, { observed: "success", actual: "committed" });
  history.invoke({ ...root, id: "pending" });

  const report = inspectDurableHistory(history.snapshot());
  assert.equal(report.check.valid, true);
  assert.deepEqual(report.attempts.map(({ operation, observed, outcome }) =>
    [operation.id, operation.logicalId, observed, outcome]), [
    ["first", "intent", "indeterminate", "committed"],
    ["retry", "intent", "definite-failure", "definitely-failed"],
    ["readback", "intent", "success", "committed"],
    ["pending", "intent", "indeterminate", "indeterminate"],
  ]);
});

test("rejects late activation, missing parent and unexercised perturbations", () => {
  const fault = durableBoundaryFault("receiver", "dispatch", "lose-reply");
  const omitted = inspectDurableHistory([], { requiredPerturbations: [fault.id] });
  assert.equal(omitted.check.valid, false);
  assert.match(omitted.check.message, /unexercised/i);
  const history = new History();
  history.invoke(root);
  history.complete(root, "ok");
  history.perturb(fault, root);
  assert.match(inspectDurableHistory(history.snapshot()).check.message, /after completion/i);
  const missing = new History();
  missing.invoke({ ...root, parentId: "absent" });
  assert.match(inspectDurableHistory(missing.snapshot()).check.message, /unknown parent/i);
});

test("rejects duplicate completions and a caller outcome inconsistent with the event type", () => {
  const history = new History();
  history.invoke(root);
  history.complete(root, "fail", undefined, { observed: "indeterminate" });
  assert.match(inspectDurableHistory(history.snapshot()).check.message, /observation/i);
  const duplicate = new History();
  duplicate.invoke(root);
  duplicate.complete(root, "ok");
  duplicate.complete(root, "ok");
  assert.match(inspectDurableHistory(duplicate.snapshot()).check.message, /after completion/i);
});

test("shrinks to the exercised perturbations that still fail the same check", async () => {
  const a = durableBoundaryFault("receiver", "first", "reject");
  const b = durableBoundaryFault("receiver", "second", "lose-reply");
  const noise = durableBoundaryFault("receiver", "third", "reject");
  const execute = async (scenario) => {
    let now = 0;
    const controller = new ScenarioController(scenario, { history: new History(() => now++) });
    const random = new SeededRandom(scenario.seed);
    assert.equal(random.integer(1, 1000), new SeededRandom(42).integer(1, 1000));
    const has = (fault) => scenario.perturbations.includes(fault);
    const combination = has(a) && has(b);
    // A reduced run with b alone has a different failure and never dispatches b.
    const actions = combination ? ["first", "second", "third"] : ["first", "third"];
    for (const name of actions) {
      await runDurableOperation(controller, { ...root, id: name, name }, () => undefined).catch(() => {});
    }
    return {
      scenario,
      history: controller.history.snapshot(),
      checks: [{ valid: !combination, checker: "same-invariant" }, { valid: !has(b), checker: "incidental" }],
    };
  };

  const original = await execute({ id: "all", perturbations: [a, b, noise], seed: 42 });
  const result = await minimizeActivatedFailure(original, execute, "same-invariant");
  assert.deepEqual(result.minimal, [a, b]);
});

test("a replay that requests an extra delivery is divergent", async () => {
  const actors = [{ name: "signal", run: ({ yield: park }) => park("first delivery") }];
  const run = await runInterleaving(actors, ["signal", "signal"]);
  assert.deepEqual(run.observed, ["signal"]);
  assert.equal(run.divergent, true);
});

test("independent readback distinguishes loss, duplication, torn effects and stale fences", () => {
  const ack = ["run-a", "run-b"];
  const receiver = [{ key: "run-a", revision: 2 }, { key: "run-a", revision: 2 }];
  const state = [{ key: "run-a", revision: 2 }, { key: "run-b", revision: 3 }];
  assert.equal(checkAcknowledgedDurability(ack, state.map(({ key }) => key)).valid, true);
  assert.equal(checkAcknowledgedDurability(ack, receiver.map(({ key }) => key)).valid, false);
  assert.equal(checkIdempotent(receiver, ({ key }) => key).valid, false);
  assert.equal(checkAtomicStateEvent(state, state).valid, true);
  assert.equal(checkAtomicStateEvent(state, receiver).valid, false);
  assert.equal(checkAtomicStateEvent(state, [{ key: "run-a", revision: 2 }, { key: "run-b", revision: 2 }]).valid, false);
  assert.equal(checkRevisionMonotonicity([state[0], { key: "run-a", revision: 1 }]).valid, false);
  const claims = [
    { kind: "grant", resource: "actor", fence: 1 },
    { kind: "grant", resource: "actor", fence: 2 },
  ];
  assert.equal(checkFencedEffects([...claims, { kind: "effect", resource: "actor", fence: 2 }]).valid, true);
  assert.equal(checkFencedEffects([...claims, { kind: "effect", resource: "actor", fence: 1 }]).valid, false);
  assert.equal(checkFencedEffects([{ kind: "effect", resource: "other", fence: 1 }]).valid, false);
  assert.equal(checkBoundedRecovery([{ key: "timer", eligibleAt: 20, finishedAt: 24 }], 5).valid, true);
  assert.equal(checkBoundedRecovery([{ key: "timer", eligibleAt: 20, finishedAt: 26 }], 5).valid, false);
  assert.equal(checkBoundedRecovery([{ key: "late", eligibleAt: 20 }], 5).valid, false);
});

test("replays a late reply after cancellation, a replacement claim and reordered duplicate signals", async () => {
  const schedule = ["old", "control", "deliver", "old", "deliver"];
  async function replay() {
    const receiver = [];
    const leases = [{ kind: "grant", resource: "actor", fence: 1 }];
    const completion = [];
    let fence = 1;
    let cancelled = false;
    let revision = 1;
    let admittedSignal;
    const accept = (signal) => {
      if (signal.revision !== revision || admittedSignal) return;
      admittedSignal = signal.id;
    };
    const result = await runInterleaving([
      { name: "old", run: async ({ yield: park }) => {
        const claim = fence;
        await park("before-receiver");
        receiver.push({ key: "intent", receipt: "original" });
        leases.push({ kind: "effect", resource: "actor", fence: claim });
        await park("before-reply");
        if (!cancelled && claim === fence) completion.push("late receipt advanced cancelled work");
      } },
      { name: "control", run: async ({ yield: park }) => {
        await park("cancel-and-replace");
        cancelled = true;
        leases.push({ kind: "grant", resource: "actor", fence: ++fence });
        revision++;
      } },
      { name: "deliver", run: async ({ yield: park }) => {
        await park("current-signal");
        accept({ id: "current", revision: 2 });
        await park("late-and-duplicate-signals");
        accept({ id: "stale", revision: 1 });
        accept({ id: "current", revision: 2 });
      } },
    ], schedule);
    return { result, receiver, leases, completion, admittedSignal };
  }
  const first = await replay();
  assert.deepEqual(await replay(), first);
  assert.equal(first.result.divergent, false);
  assert.equal(first.result.results.every(({ status }) => status === "ok"), true);
  assert.equal(first.admittedSignal, "current");
  assert.deepEqual(first.completion, []);
  assert.deepEqual(first.receiver, [{ key: "intent", receipt: "original" }]);
  assert.equal(checkFencedEffects(first.leases).valid, true);
  assert.equal(checkIdempotent(first.receiver, ({ key }) => key).valid, true);
});

test("wrong-target or unexpected activation cannot qualify a run or its reduced witness", async () => {
  const fault = durableBoundaryFault("receiver", "dispatch", "lose-reply");
  const unrelated = durableBoundaryFault("somewhere-else", "dispatch", "lose-reply");
  const history = new History();
  history.invoke(root);
  history.perturb(unrelated, root);
  history.complete(root, "ok");
  assert.match(inspectDurableHistory(history.snapshot(), { requiredPerturbations: [unrelated] }).check.message, /selector/i);

  const scenario = { id: "activation", seed: 42, perturbations: [fault] };
  const controller = new ScenarioController(scenario);
  await assert.rejects(runDurableOperation(controller, root, () => null));
  const cached = { scenario, history: controller.history.snapshot(), checks: [{ valid: false, checker: "business" }] };
  const result = await minimizeActivatedFailure(cached, async (request) => ({ ...cached, scenario: request }), "business");
  assert.deepEqual(result.minimal, [fault]);
});

test("malformed outcomes and non-finite atomic witnesses do not count as evidence", () => {
  const history = new History();
  history.invoke(root);
  history.complete(root, "ok", undefined, { actual: "committed", actualSource: "unknown" });
  assert.match(inspectDurableHistory(history.snapshot()).check.message, /provenance/i);
  assert.match(inspectDurableHistory(history.snapshot().map((event) =>
    event.type === "ok" ? { ...event, type: "invalid" } : event)).check.message, /event type/i);
  assert.equal(checkAtomicStateEvent([{ key: "intent", revision: NaN }], [{ key: "intent", revision: Infinity }]).valid, false);
});
