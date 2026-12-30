import { isFault, matchesPerturbation, operationTarget } from "./perturbation-matcher.js";
import { minimizeFailureSet } from "./search.js";
import type { CheckResult, HistoryEvent, ObservedOutcome, OperationRef, Perturbation, RunResult, Scenario } from "./types.js";

export type DurableAttemptOutcome = "committed" | "definitely-failed" | "indeterminate";

export interface DurableAttempt {
  operation: OperationRef;
  invocation: HistoryEvent;
  completion?: HistoryEvent;
  observed: ObservedOutcome;
  outcome: DurableAttemptOutcome;
}

export interface DurableHistoryReport {
  check: CheckResult;
  attempts: readonly DurableAttempt[];
}

export interface DurableHistoryOptions {
  requiredPerturbations?: readonly (string | Perturbation)[];
  rejectUnexpectedPerturbations?: boolean;
}

const observations = { ok: "success", fail: "definite-failure", info: "indeterminate" } as const;

/** Validate one ordered history. A pending attempt remains indeterminate after a crash or at the observation cutoff. */
export function inspectDurableHistory(
  history: readonly HistoryEvent[],
  options: DurableHistoryOptions = {},
): DurableHistoryReport {
  const checker = "durable-history";
  const attempts = new Map<string, DurableAttempt>();
  const activated = new Set<string>();
  const required = new Map((options.requiredPerturbations ?? []).map((item) =>
    typeof item === "string" ? [item, undefined] : [item.id, item]));
  const invalid = (message: string, details: unknown): DurableHistoryReport => ({
    check: { checker, valid: false, message, details },
    attempts: [...attempts.values()],
  });

  let lastSequence = -1;
  for (const event of history) {
    if (!Number.isSafeInteger(event.seq) || event.seq <= lastSequence || !Number.isFinite(event.at)) {
      return invalid("History sequence or timestamp is invalid", event);
    }
    lastSequence = event.seq;
    if (event.type === "checkpoint") continue;

    const operation = event.operation;
    if (event.type === "fault" || event.type === "semantic") {
      // Whole-scenario variations may have no operation. They cannot prove a cut.
      if (!operation) continue;
      const attempt = attempts.get(operation.id);
      if (!attempt) return invalid("Perturbation has no prior invocation", event);
      if (attempt.completion) return invalid("Perturbation recorded after completion", event);
      if (!sameAttempt(attempt.operation, operation)) return invalid("Perturbation changed attempt identity", event);
      const payload = event.value as Partial<Perturbation> | null | undefined;
      const id = event.tags?.perturbationId;
      if (typeof id !== "string" || payload?.id !== id || typeof payload.kind !== "string" || typeof payload.target !== "string") {
        return invalid("Perturbation ID or payload is invalid", event);
      }
      if (options.rejectUnexpectedPerturbations && !required.has(id)) {
        return invalid("Unexpected perturbation activation", event);
      }
      const configured = required.get(id);
      if (configured && (configured.kind !== payload.kind || (isFault(configured) && configured.phase !== (payload as Partial<typeof configured>).phase))) {
        return invalid("Perturbation payload differs from the configured fault", event);
      }
      for (const perturbation of [payload as Perturbation, ...(configured ? [configured] : [])]) {
        if ((perturbation.target && perturbation.target !== operationTarget(operation))
          || !matchesPerturbation(perturbation, operation)) {
          return invalid("Activation did not match the perturbation selector", event);
        }
      }
      if ((event.type === "fault") !== isFault(payload as Perturbation)) {
        return invalid("Perturbation payload disagrees with its event type", event);
      }
      activated.add(id);
      continue;
    }

    if (!operation?.id) return invalid("History event has no attempt ID", event);
    if (event.type === "invoke") {
      if (attempts.has(operation.id)) return invalid("Duplicate invocation for attempt", event);
      if (operation.parentId !== undefined && !attempts.has(operation.parentId)) {
        return invalid("Invocation has an unknown parent", event);
      }
      attempts.set(operation.id, { operation, invocation: event, observed: "indeterminate", outcome: "indeterminate" });
      continue;
    }

    if (event.type !== "ok" && event.type !== "fail" && event.type !== "info") {
      return invalid("Unknown history event type", event);
    }
    const attempt = attempts.get(operation.id);
    if (!attempt) return invalid("Completion has no prior invocation", event);
    if (attempt.completion) return invalid("Another event was recorded after completion", event);
    if (!sameAttempt(attempt.operation, operation)) return invalid("Completion changed attempt identity", event);
    const observed = observations[event.type];
    if (event.outcome?.observed !== undefined && event.outcome.observed !== observed) {
      return invalid("Caller observation disagrees with the completion type", event);
    }
    const actual = event.outcome?.actual;
    if (actual !== undefined && actual !== "unknown" && event.outcome?.actualSource === "unknown") {
      return invalid("Definitive outcome has unknown provenance", event);
    }
    attempt.completion = event;
    attempt.observed = observed;
    attempt.outcome = actual === "committed" ? "committed" : actual === "not-committed" ? "definitely-failed" : "indeterminate";
  }

  const missing = [...required.keys()].filter((id) => !activated.has(id));
  if (missing.length) return invalid("Scenario has unexercised perturbations", { missing });
  return { check: { checker, valid: true, details: { activated: [...activated] } }, attempts: [...attempts.values()] };
}

function sameAttempt(expected: OperationRef, actual: OperationRef): boolean {
  return expected.logicalId === actual.logicalId
    && expected.parentId === actual.parentId
    && expected.attempt === actual.attempt
    && expected.name === actual.name
    && expected.process === actual.process
    && expected.target === actual.target
    && expected.adapter === actual.adapter
    && expected.resource === actual.resource
    && expected.callsite === actual.callsite
    && expected.executionIndex === actual.executionIndex
    && expected.occurrence === actual.occurrence
    && expected.statementIndex === actual.statementIndex
    && expected.token === actual.token;
}

/** Reduce an exercised failure while keeping its failed business checker and the original seed. */
export async function minimizeActivatedFailure<State>(
  original: RunResult<State>,
  execute: (scenario: Scenario) => Promise<RunResult<State>>,
  checker: string,
): ReturnType<typeof minimizeFailureSet> {
  const { scenario } = original;
  const reproduces = (run: RunResult<State>, expected: Scenario): boolean => {
    if (run.scenario.id !== expected.id || run.scenario.seed !== expected.seed
      || run.scenario.perturbations.length !== expected.perturbations.length
      || !run.scenario.perturbations.every(({ id }, index) => id === expected.perturbations[index]?.id)) return false;
    return inspectDurableHistory(run.history, {
      requiredPerturbations: expected.perturbations,
      rejectUnexpectedPerturbations: true,
    }).check.valid
      && run.checks.some((check) => check.checker === checker && !check.valid);
  };
  if (!reproduces(original, scenario)) throw new Error(`Original run did not exercise failure '${checker}'`);

  return minimizeFailureSet(scenario.perturbations, async (candidate) => {
    const replay = {
      ...scenario,
      id: candidate.length ? candidate.map(({ id }) => id).join("+") : "baseline",
      perturbations: candidate,
    };
    return reproduces(await execute(replay), replay);
  });
}
