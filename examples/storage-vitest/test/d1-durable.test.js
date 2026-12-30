import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { ScenarioController } from "@cloudfault/core";
import {
  createD1FaultProxy,
  D1IndeterminateError,
  D1ObservationError,
  d1BatchCommitThenResponseLost,
  d1BatchRollbackAt,
} from "@cloudfault/cloudflare";

beforeEach(async () => {
  await env.DB.exec("DROP TABLE IF EXISTS revisions; DROP TABLE IF EXISTS outbox;"
    + " CREATE TABLE revisions (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);"
    + " CREATE TABLE outbox (key TEXT PRIMARY KEY, revision INTEGER NOT NULL);"
    + " INSERT INTO revisions VALUES (1, 0);");
});

function guardedBatch(db, key, expected = 0) {
  return db.batch([
    db.prepare("UPDATE revisions SET revision = revision + 1 WHERE id = 1 AND revision = ?").bind(expected),
    db.prepare("INSERT INTO outbox SELECT ?, revision FROM revisions WHERE id = 1 AND changes() = 1").bind(key),
  ]);
}

async function readback(key) {
  return env.DB.prepare("SELECT revision FROM outbox WHERE key = ?").bind(key).first();
}

function setup(fault, key) {
  const controller = new ScenarioController({ id: "guarded", perturbations: [fault] });
  const db = createD1FaultProxy(env.DB, {
    controller,
    target: "DB",
    identify: () => ({ id: `write:${key}:1`, logicalId: key, attempt: 1 }),
    observeWriteResult: ({ operation, result }) => {
      if (operation.name !== "d1.batch") return;
      const changes = result[0].meta.changes;
      return { actual: changes === 1 ? "committed" : "not-committed", evidence: { changes } };
    },
  });
  return { db, controller };
}

it("forces a native rollback after the guarded UPDATE in the same batch", async () => {
  const fault = d1BatchRollbackAt("DB", 1);
  const { db, controller } = setup(fault, "rolled-back");
  await expect(guardedBatch(db, "rolled-back")).rejects.toThrow(/cloudfault-rollback-/i);
  expect(await env.DB.prepare("SELECT revision FROM revisions WHERE id = 1").first()).toEqual({ revision: 0 });
  expect(await readback("rolled-back")).toBeNull();
  expect(controller.activations()).toMatchObject([{ perturbationId: fault.id, operationId: "write:rolled-back:1" }]);
  expect(controller.history.snapshot().at(-1)).toMatchObject({
    type: "fail",
    operation: { logicalId: "rolled-back", attempt: 1 },
    outcome: { actual: "not-committed", observed: "definite-failure", evidence: { rollbackAt: 1 } },
  });
});

it("does not consume the rollback fault when an earlier statement fails", async () => {
  const fault = d1BatchRollbackAt("DB", 1);
  const { db, controller } = setup(fault, "earlier-failure");
  await expect(db.batch([db.prepare("INSERT INTO revisions VALUES (1, 0)")])).rejects.toThrow(/unique/i);
  expect(controller.activations()).toEqual([]);
  await expect(guardedBatch(db, "earlier-failure")).rejects.toThrow(/cloudfault-rollback-/i);
  expect(controller.activationCount(fault.id)).toBe(1);
  expect(await readback("earlier-failure")).toBeNull();
});

it("reserves a one-shot rollback while another native batch is in flight", async () => {
  const fault = d1BatchRollbackAt("DB", 1);
  const controller = new ScenarioController({ id: "concurrent", perturbations: [fault] });
  const db = createD1FaultProxy(env.DB, { target: "DB", controller });
  const results = await Promise.allSettled([guardedBatch(db, "first"), guardedBatch(db, "second")]);
  expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"]);
  expect(controller.activationCount(fault.id)).toBe(1);
  expect(await readback("first")).toBeNull();
  expect(await readback("second")).toEqual({ revision: 1 });
});

it("reports an observer exception separately from the committed database effect", async () => {
  const controller = new ScenarioController({ id: "observer", perturbations: [] });
  const db = createD1FaultProxy(env.DB, {
    controller,
    observeWriteResult: () => { throw new Error("bad classifier"); },
  });
  await expect(guardedBatch(db, "observer")).rejects.toBeInstanceOf(D1ObservationError);
  expect(await readback("observer")).toEqual({ revision: 1 });
  expect(controller.history.snapshot().at(-1)).toMatchObject({
    type: "info", outcome: { actual: "unknown", observed: "indeterminate" },
  });
});

it("keeps the result of a rejected guard separate from the lost batch response", async () => {
  const fault = d1BatchCommitThenResponseLost("DB");
  const { db, controller } = setup(fault, "stale");
  await expect(guardedBatch(db, "stale", -1)).rejects.toBeInstanceOf(D1IndeterminateError);
  expect(await readback("stale")).toBeNull();
  expect(controller.history.snapshot().at(-1)).toMatchObject({
    type: "info",
    outcome: { actual: "not-committed", observed: "indeterminate", evidence: { changes: 0 } },
  });
});

it("recovers the durable receipt under its original key after an acknowledged binding result was lost", async () => {
  const fault = d1BatchCommitThenResponseLost("DB");
  const { db, controller } = setup(fault, "receipt");
  await expect(guardedBatch(db, "receipt")).rejects.toBeInstanceOf(D1IndeterminateError);
  expect(await readback("receipt")).toEqual({ revision: 1 });
  // Replaying a stale guard under the same key creates no second outbox row.
  expect((await guardedBatch(env.DB, "receipt"))[0].meta.changes).toBe(0);
  expect(await readback("receipt")).toEqual({ revision: 1 });
  expect(controller.history.snapshot().at(-1)).toMatchObject({
    type: "info",
    outcome: { actual: "committed", observed: "indeterminate", evidence: { changes: 1 } },
  });
});
