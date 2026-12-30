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

The [Workers Vitest fixture](../examples/durable-object-vitest/test/alarm-reset.test.js) verifies SQL and alarm rollback, SQLite and KV persistence through eviction, two deliberate alarm callbacks and a modeled lost RPC reply. The [Miniflare fixture](../test/durable-restart.test.mjs) disposes one runtime, opens a new runtime against the same SQLite storage with updated configuration, and observes the recovered timer through a separate service. It does not test a storage migration.
