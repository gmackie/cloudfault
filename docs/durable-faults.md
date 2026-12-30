# Durable writes and runtime fault tests

## D1 guarded writes

Use `createD1FaultProxy(db, { controller })` to inject at the same binding the application already uses. The proxy hands real prepared statements to one native `batch()` call. `d1BatchRejectBeforeCommit` prevents dispatch. `d1BatchCommitThenResponseLost` lets the batch return and then drops its result. The opt-in partial application contract probe deliberately bypasses native atomicity.

`d1BatchRollbackAt("DB", 1)` inserts a failing SQLite expression immediately after the first application statement. An index equal to the number of statements appends it. The proxy preserves the native error and records a confirmed activation when D1 reports the expected SQLite path error carrying the injected attempt marker. Use a fixture where the preceding statements cannot produce that same error, and independently read the affected rows to verify rollback. The adapter cannot see which native statements started.

A successful binding reply can describe a guarded no-op. An optional `observeWriteResult` classifier runs on the successful binding result before any reply fault. Select the relevant terminal operation and inspect the application's guard result. Return `undefined` to use the adapter's existing defaults. Return `{ actual: "unknown" }` when the result cannot establish the business effect.

```ts
const faulted = createD1FaultProxy(env.DB, {
  target: "DB",
  controller,
  identify: () => ({ logicalId: receiptKey, parentId: invocationId }),
  observeWriteResult: ({ operation, result }) => {
    if (operation.name !== "d1.batch") return;
    const changes = (result as D1Result[])[0]?.meta.changes;
    if (changes === undefined) return { actual: "unknown" };
    return { actual: changes === 1 ? "committed" : "not-committed", evidence: { changes } };
  },
});
```

This classifier assumes the first statement is the revision guard and the remaining writes are conditional on it. A classified result preserves the distinction between the caller's observation and the business effect. After response loss, look up the original receipt key through a fresh binding call. Keep a new attempt ID for each retry and use the same logical ID across attempts. The adapter leaves replay and reconciliation with the caller.

The [workerd D1 fixture](../examples/storage-vitest/test/d1-durable.test.js) uses an independently read revision and outbox row. It covers a native rollback, a zero-row guard with a missing reply, and recovery by durable receipt. These cases exercise the pinned local binding and modeled transport cuts.

## Durable Object and workflow boundaries

Use `runDurableOperation` from `@gmacko/cloudfault` at an injected capability, such as a SQLite transaction, KV write, alarm registration, or RPC client method. Give each attempt a unique ID and use `logicalId` for the shared intent and `parentId` for causal links.

- `durableBoundaryFault(target, operation, "reject")` skips dispatch.
- `durableBoundaryFault(target, operation, "lose-reply")` executes the unmodified capability and suppresses its result. Supply `observeResult` only when the native result establishes the business outcome. An RPC return has whatever durability guarantee the receiver implements.
- `durableBoundaryFault(target, checkpointName, "interrupt")` cuts an explicitly named point inside the callback. The default throws. Supply `onInterrupt` to apply a fixture control such as policy revocation or cancellation. Keep storage transaction callbacks and any checkpoints inside `transactionSync` synchronous. Use an explicit scheduler yield outside the transaction to let a conflicting actor act before continuing.

`runDurableObjectAlarmScenario` drives explicitly scheduled callbacks through Workers Vitest. A second callback is controlled delivery. A test must arrange a second alarm and assert that it actually ran. Use the existing interleaving scheduler to arrange duplicate and reordered signals across declared suspension points.

Use `verifyDurableObjectRestart` with the actual Workers Vitest eviction callback or the local runner's process disposal and replacement. It compares a per-instance identity and persisted intent. Process replacement also requires a matching recovery witness from outside the actor, obtained before the first read of the new instance. The caller controls the capability, the witness source, and its deadline. Pass the runtime API directly and let an unsupported capability fail the test.

The [Workers Vitest fixture](../examples/durable-object-vitest/test/alarm-reset.test.js) verifies SQL and alarm rollback, SQLite and KV persistence through eviction, two deliberate alarm callbacks and a modeled lost RPC reply. The [Miniflare fixture](../test/durable-restart.test.mjs) upgrades an existing SQLite schema while a timer is pending. It verifies that the replacement fires the timer before any actor read, and that the previous Worker revision can read the completed intent. A second test interrupts the upgrade after the DDL, checks that SQLite restored the original schema and pending intent, and retries the migration successfully.

## Checking and replaying histories

`inspectDurableHistory(history, { requiredPerturbations })` verifies invocation and completion pairing, parent identity, and attempts that exercised the requested perturbations. Run it for each scenario. A `fault` or `semantic` event supplies activation evidence only when it names an invoked attempt and precedes that attempt's completion. Lifecycle evidence and native durable readback require their own assertions.

Each inspected attempt carries the caller's observation and one evidence-based result: `committed`, `definitely-failed`, or `indeterminate`. A pending attempt or missing evidence stays indeterminate, even when the call returned normally. An indeterminate caller can coexist with independently established commitment. Record reconciliation as another operation under the same logical ID. Keep prior observations intact.

Start a fresh `ScenarioController` for every execution. Give `History` a caller-owned clock for deterministic logs, and use `SeededRandom` with the scenario seed for workload choices. `runInterleaving` replays the release order of named, cooperative suspension points. Assert that it did not diverge and inspect every actor's result. Persist the seed, schedule and any external inputs with the failure. `minimizeActivatedFailure` removes perturbations one at a time while requiring causal history, activation of all remaining perturbations, and a failure of the same named business check. It preserves scenario metadata so the caller can replay the schedule. The result is 1-minimal for the supplied executor.

Use independent evidence for each assertion:

| Check | Observation |
| --- | --- |
| `checkAcknowledgedDurability` | Acknowledged logical keys and the durable receipts or state visible after recovery. |
| `checkIdempotent` | Committed business effects read from a receiver capable of observing or deduplicating by logical key. Pass effect rows, not request or retry counts. |
| `checkAtomicStateEvent` | State transitions and event/outbox rows from the same consistent observation, keyed by logical ID and revision. This detects torn or unmatched observed pairs. It cannot see intermediate states between samples. |
| `checkRevisionMonotonicity` | Ordered observed revisions per logical resource. Equal readbacks are allowed. |
| `checkFencedEffects` | Grants and committed effects in the authoritative order. An effect has to use the latest granted fence. |
| `checkBoundedRecovery` | Expected recovery windows and actual completion witnesses, on the same clock. Missing and late completions fail. |

A check over an empty expected workload may pass. Pair it with a baseline that proves the fixture submitted work, an activation check for each selected cut, and independent witnesses for effects and recovery.

## Consuming the TypeScript API

- **Raw Durable Objects.** Inject the native SQL transaction, KV/alarm operation, or stub RPC as a closure. Preserve the normal Worker and actor entry points. Run lifecycle helpers in the test harness, and keep schema, fence allocation, timer generations and policy in the application.
- **Effect 4.2.1.** Lift the promise boundary with `Effect.tryPromise` and supply your normal error mapping. Invoke the effect in the consumer's ordinary runtime or layer. If cancellation interrupts the Fiber before the binding settles, reconcile with the original logical key. Fiber cancellation does not establish a durable outcome.
- **Effect and Durability 5.7.2.** In a `new Durability({ context, handlers })` handler, put the hook around the injected activity, receiver call, or receipt lookup. Pass the existing registration ID through as the logical ID and use a fresh attempt ID for each boundary call. Observe receiver effects independently from the operation receipt.
- **Native workflows.** Put the hook at the injected durable activity or external effect boundary. Use the engine's test support to deliver timers and signals. Use a separate receiver witness when qualifying runtime replacement. Keep checkpoint and retry semantics in the actual engine.

```ts
import { Effect } from "effect";
import { runDurableOperation } from "@gmacko/cloudfault";

const send = (ref: Parameters<typeof runDurableOperation>[1], key: string) =>
  Effect.tryPromise({
    try: () => runDurableOperation(controller, ref, () => receiver.send(key)),
    catch: (cause) => ({ _tag: "ReceiverUnavailable" as const, cause }),
  });
```

The [packed consumer fixture](../examples/durable-engine-qualification/README.md) exercises these seams inside a native Effect workflow, an Effect-wrapped Durability handler, and a hybrid with separate actor registrations. It observes receipt identity and receiver effects across lost replies and process replacement. The package keeps Effect and Durability out of its dependency graph.

The unit fixtures use modeled delivery, cancellation and fencing. Workers Vitest and Miniflare supply provider-behavior evidence for the named local fixtures and versions. Hosted behavior, production recovery bounds, and deployment migrations require separate qualification.
