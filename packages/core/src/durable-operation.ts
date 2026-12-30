import type { ScenarioController } from "./controller.js";
import { outcomeMetadata } from "./privileged.js";
import type { Fault, OperationRef, OutcomeMetadata, Perturbation } from "./types.js";

const phases = {
  reject: "before-send",
  interrupt: "in-progress",
  "lose-reply": "after-commit-before-response",
} as const;

export type DurableBoundaryMode = keyof typeof phases;

export function durableBoundaryFault(target: string, operation: string, mode: DurableBoundaryMode): Fault {
  return {
    id: `${target}:${operation}:durable-${mode}`,
    target,
    operation,
    kind: `durable-${mode}`,
    phase: phases[mode],
    category: "application",
    selector: { target, operation },
    description: `Inject ${mode} at ${target}.${operation}`,
    actualOutcome: mode === "reject" ? "not-committed" : "unknown",
    observedOutcome: mode === "reject" ? "definite-failure" : "indeterminate",
  };
}

export class DurableBoundaryError extends Error {
  constructor(
    readonly operation: OperationRef,
    readonly perturbation: Perturbation,
  ) {
    super(`CloudFault injected '${perturbation.kind}' at ${operation.name}`);
    this.name = "DurableBoundaryError";
  }
}

export interface DurableOperationContext {
  /** A named synchronous cut usable inside transactionSync(). */
  checkpoint(name: string): void;
}

export type DurableOperationObservation = Pick<OutcomeMetadata, "actual" | "observed" | "evidence">;

export interface DurableOperationOptions<T> {
  onInterrupt?: (error: DurableBoundaryError) => undefined;
  observeResult?: (result: T) => DurableOperationObservation | undefined;
  observeError?: (error: unknown) => (Omit<DurableOperationObservation, "observed"> & {
    observed?: "definite-failure" | "indeterminate";
  }) | undefined;
}

/** Exercise caller-owned binding code without wrapping the native object or changing its transaction scope. */
export async function runDurableOperation<T>(
  controller: ScenarioController,
  ref: OperationRef & { target: string },
  action: (context: DurableOperationContext) => T | PromiseLike<T>,
  options: DurableOperationOptions<T> = {},
): Promise<T> {
  const operation = controller.begin(ref);
  const take = (boundary: OperationRef, mode: DurableBoundaryMode) => {
    const phase = phases[mode];
    const fault = controller.eligible(boundary, phase).find((candidate) =>
      "phase" in candidate && candidate.phase === phase && candidate.kind === `durable-${mode}`);
    if (fault) controller.activate(fault, boundary);
    return fault;
  };

  const rejected = take(operation, "reject");
  if (rejected) {
    controller.complete(operation, "fail", undefined, outcomeMetadata(undefined, {
      observed: "definite-failure", declared: "not-committed", detail: rejected.description,
    }));
    throw new DurableBoundaryError(operation, rejected);
  }

  let checkpointNumber = 0;
  const checkpoint = (name: string): void => {
    const cut = controller.begin({
      id: `${ref.id}/cut/${++checkpointNumber}`,
      name,
      parentId: operation.id,
      logicalId: operation.logicalId,
      process: operation.process,
      target: operation.target,
      resource: operation.resource,
      callsite: operation.callsite,
      attempt: operation.attempt,
    });
    const fault = take(cut, "interrupt");
    if (!fault) {
      controller.complete(cut, "ok");
      return;
    }
    const error = new DurableBoundaryError(cut, fault);
    controller.complete(cut, "info", undefined, { observed: "indeterminate", detail: error.message });
    if (!options.onInterrupt) throw error;
    const returned: unknown = options.onInterrupt(error);
    if (returned !== undefined) {
      // JavaScript callers can bypass the sync-only type. Fail the transaction
      // synchronously even if they returned an already-started promise.
      void Promise.resolve(returned).catch(() => {});
      throw new TypeError("Durable onInterrupt must be synchronous and return undefined");
    }
  };

  let result: T;
  let observation: DurableOperationObservation | undefined;
  const observerFailed = (cause: unknown): never => {
    const error = new Error("CloudFault durable outcome observer failed", { cause });
    controller.complete(operation, "info", undefined, {
      observed: "indeterminate", actual: "unknown", detail: error.message,
    });
    throw error;
  };
  try {
    result = await action({ checkpoint });
  } catch (error) {
    try {
      observation = options.observeError?.(error);
    } catch (cause) {
      return observerFailed(cause);
    }
    const observed = observation?.observed ?? "indeterminate";
    controller.complete(operation, observed === "definite-failure" ? "fail" : "info", undefined, outcomeMetadata(undefined, {
      observed,
      inferred: observation?.actual,
      evidence: observation?.evidence,
      detail: String(error),
    }));
    throw error;
  }

  try {
    observation = options.observeResult?.(result);
  } catch (cause) {
    return observerFailed(cause);
  }
  const lost = take(operation, "lose-reply");
  const observed = lost ? "indeterminate" : observation?.observed ?? "success";
  const type = observed === "success" ? "ok" : observed === "definite-failure" ? "fail" : "info";
  controller.complete(operation, type, undefined, outcomeMetadata(undefined, {
    observed,
    inferred: observation?.actual,
    evidence: observation?.evidence,
    detail: lost?.description,
  }));
  if (lost) throw new DurableBoundaryError(operation, lost);
  return result;
}
