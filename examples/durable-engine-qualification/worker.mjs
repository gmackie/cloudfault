import { DurableObject } from "cloudflare:workers";
import { ClusterWorkflow, setInitializer } from "@effect/platform-cloudflare/CloudflareDurableObjects";
import { layer as workflowEngine } from "@effect/platform-cloudflare/CloudflareWorkflowEngine";
import { Cause, Effect, Exit, Layer, ManagedRuntime, Option, Schema } from "effect";
import { Activity, DurableClock, Workflow } from "effect/workflow";
import { Durability } from "durability";
import { durableBoundaryFault, History, runDurableOperation, ScenarioController } from "@gmacko/cloudfault";

export { ClusterWorkflow };

async function witness(env, path, value) {
  const response = await env.RECEIVER.fetch(`http://receiver/${path}`, {
    method: "POST", body: JSON.stringify(value),
  });
  if (!response.ok) throw new Error(`Receiver ${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

function send(env, { id, input, attempt, cut, target, action }) {
  let tick = 0;
  const operation = { id: `${target}:${id}:${attempt}`, name: "rpc", process: "worker", logicalId: id, target, attempt };
  const fault = durableBoundaryFault(target, operation.name, "lose-reply");
  const controller = new ScenarioController({
    id: operation.id,
    perturbations: cut && attempt === 1 ? [fault] : [],
  }, { history: new History(() => tick++) });
  return Effect.tryPromise({
    try: async () => {
      try {
        return await runDurableOperation(controller, operation, action ?? (() =>
          witness(env, "effect", { id, input, attempt, target })), {
          observeResult: (receipt) => ({
            actual: action ? "unknown" : "committed",
            evidence: { receipt },
          }),
        });
      } finally {
        await witness(env, "history", { id, target, history: controller.history.snapshot(), revision: env.REVISION });
      }
    },
    catch: (error) => String(error),
  });
}

const workflow = Workflow.make("cloudfault.fixture", {
  payload: { id: Schema.String, input: Schema.String, cut: Schema.Boolean, delay: Schema.Number },
  idempotencyKey: ({ id }) => id,
  success: Schema.String,
  error: Schema.String,
});

const initialize = setInitializer(async (env) => {
  const implementation = workflow.toLayer((payload) => Effect.gen(function* () {
    yield* DurableClock.sleep({ name: "fixture-delay", duration: payload.delay });
    const activity = Activity.make({
      name: "execute",
      success: Schema.String,
      error: Schema.String,
      execute: Effect.gen(function* () {
        const attempt = yield* Activity.CurrentAttempt;
        return yield* send(env, { ...payload, attempt, target: "native-effect" });
      }),
    });
    return yield* Activity.retry(activity, { times: 1 });
  }));
  const runtime = ManagedRuntime.make(implementation.pipe(
    Layer.provideMerge(workflowEngine({ workflowNamespace: env.WORKFLOWS })),
  ));
  await runtime.context();
  return runtime;
});

async function startWorkflow(env, payload) {
  const runtime = await initialize(env);
  return runtime.runPromise(workflow.execute(payload, { discard: true }));
}

export class Operations extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.operations = new Durability({
      context: ctx,
      methods: {
        execute: { retries: { maxAttempts: 2, delay: () => 0 } },
        start: { retries: { maxAttempts: 2, delay: () => 500 } },
      },
      handlers: {
        execute: ({ id, payload, attempt }) => Effect.runPromise(send(env, {
          ...payload, id, attempt, target: "durability",
        })),
        start: ({ id, payload, attempt }) => Effect.runPromise(send(env, {
          ...payload, id, attempt, target: "hybrid",
          action: () => startWorkflow(env, { ...payload, id, cut: false }),
        })),
      },
    });
  }

  async register(handler, payload) {
    await this.operations[handler]({ id: payload.id, payload });
  }

  result(handler, id) { return this.operations[handler].getResult(id); }
  alarmAt() { return this.ctx.storage.getAlarm(); }
  alarm(info) { return this.operations.alarm(info); }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const { mode, payload } = await request.json();
    const handler = mode === "hybrid" ? "start" : "execute";
    try {
      if (pathname === "/start" && mode === "native-effect") {
        return Response.json(await startWorkflow(env, payload));
      }
      if (pathname === "/result" && mode === "native-effect") {
        const runtime = await initialize(env);
        const id = await runtime.runPromise(workflow.executionId(payload));
        const option = await runtime.runPromise(workflow.poll(id));
        if (Option.isNone(option) || option.value._tag === "Suspended") return Response.json({ status: "pending" });
        const exit = option.value.exit;
        return Response.json(Exit.isSuccess(exit)
          ? { status: "completed", result: exit.value, executionId: id }
          : { status: "failed", error: Cause.pretty(exit.cause) });
      }
      const stub = env.OPERATIONS.getByName(payload.id);
      if (pathname === "/start") return Response.json(await stub.register(handler, payload) ?? null);
      if (pathname === "/result") return Response.json(await stub.result(handler, payload.id));
      if (pathname === "/alarm") return Response.json(await stub.alarmAt());
      return new Response("unknown route", { status: 404 });
    } catch (error) {
      return new Response(String(error), { status: 500 });
    }
  },
};
