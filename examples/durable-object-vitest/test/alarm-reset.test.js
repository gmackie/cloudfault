import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { durableBoundaryFault, DurableBoundaryError, runDurableOperation, ScenarioController } from "@cloudfault/core";
import {
  applyDurableObjectResetScenario,
  duplicateAlarmDelivery,
  durableObjectReset,
  runDurableObjectAlarmScenario,
  verifyDurableObjectRestart,
} from "@cloudfault/cloudflare";

const cloudflareTestApi = {
  runDurableObjectAlarm,
  evictDurableObject,
};

describe("CloudFault Durable Object runtime semantics", () => {
  it("executes repeated alarm delivery against a real Durable Object", async () => {
    const stub = env.COUNTER.getByName("alarm-retry");
    await stub.scheduleAlarm();

    const results = await runDurableObjectAlarmScenario(stub, {
      perturbations: [duplicateAlarmDelivery("COUNTER")],
    }, { target: "COUNTER", api: cloudflareTestApi });

    expect(results).toEqual([true, true]);
    expect(await stub.getAlarmFires()).toBe(2);
  });

  it("evicts in-memory state while preserving durable storage", async () => {
    const stub = env.COUNTER.getByName("reset");
    await stub.incrementStored();
    await stub.incrementStored();
    await stub.recordHit();
    await stub.recordHit();
    expect(await stub.getStored()).toBe(2);
    expect(await stub.getHits()).toBe(2);

    const applied = await applyDurableObjectResetScenario(stub, {
      perturbations: [durableObjectReset("COUNTER")],
    }, { target: "COUNTER", api: cloudflareTestApi });

    expect(applied).toBe(true);
    expect(await stub.getStored()).toBe(2);
    expect(await stub.getHits()).toBe(0);
  });
});

it("keeps a committed SQLite and KV intent through a lost RPC reply and real eviction", async () => {
  const stub = env.COUNTER.getByName("durable-intent");
  const fault = durableBoundaryFault("COUNTER", "do.rpc.persist", "lose-reply");
  const controller = new ScenarioController({ id: "do-reply", perturbations: [fault] });
  await expect(runDurableOperation(controller, {
    id: "client:1", logicalId: "intent-1", name: "do.rpc.persist", target: "COUNTER", process: "client",
  }, () => stub.persist("intent-1"), {
    observeResult: (receipt) => ({ actual: "committed", evidence: { receipt } }),
  })).rejects.toBeInstanceOf(DurableBoundaryError);
  const before = await stub.observeIntent();
  expect(before.intentId).toBe("intent-1");
  expect(before.kvIntent).toBe("intent-1");
  expect(controller.activationCount(fault.id)).toBe(1);
  expect(controller.history.snapshot().at(-1).outcome).toMatchObject({
    actual: "committed", observed: "indeterminate",
  });

  const evidence = await verifyDurableObjectRestart({
    kind: "eviction",
    controller,
    replace: () => evictDurableObject(stub),
    observe: () => stub.observeIntent(),
  });
  expect(evidence.after.kvIntent).toBe("intent-1");
  expect(evidence.after.alarmAt).toBe(before.alarmAt);
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect(await stub.getAlarmFires()).toBe(1);
});

it("cuts a local claim inside transactionSync and rolls back the SQL and alarm together", async () => {
  const stub = env.COUNTER.getByName("interrupted-claim");
  const fault = durableBoundaryFault("COUNTER", "claim-written", "interrupt");
  const controller = new ScenarioController({ id: "do-claim", perturbations: [fault] });
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("CREATE TABLE claims (fence INTEGER)");
  });
  const claim = (attempt) => runInDurableObject(stub, async (_instance, state) => {
    await runDurableOperation(controller, {
      id: `claim:${attempt}`, logicalId: "claim", name: "do.sqlite.claim", target: "COUNTER", process: "actor", attempt,
    }, ({ checkpoint }) => state.storage.transactionSync(() => {
      state.storage.sql.exec("INSERT INTO claims VALUES (1)");
      state.storage.setAlarm(Date.now() + 60_000);
      checkpoint("claim-written");
    }));
  });
  await expect(claim(1)).rejects.toThrow(/durable-interrupt/);

  const readback = () => runInDurableObject(stub, async (_instance, state) => ({
    claims: state.storage.sql.exec("SELECT COUNT(*) AS n FROM claims").one().n,
    alarmAt: await state.storage.getAlarm(),
  }));
  expect(await readback()).toEqual({ claims: 0, alarmAt: null });
  await claim(2);
  expect(await readback()).toEqual({ claims: 1, alarmAt: expect.any(Number) });
  expect(controller.activationCount(fault.id)).toBe(1);
});
