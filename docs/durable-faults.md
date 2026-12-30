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
