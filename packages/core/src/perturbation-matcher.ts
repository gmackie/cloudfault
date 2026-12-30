import type { FaultPhase, OperationRef, Perturbation } from "./types.js";

export function isFault(value: Perturbation): value is Perturbation & { phase: FaultPhase } {
  return "phase" in value;
}

export function operationTarget(operation: OperationRef): string | undefined {
  return operation.target ?? operation.adapter;
}

export function matchesPerturbation(
  perturbation: Perturbation,
  operation: OperationRef,
  phase?: FaultPhase,
): boolean {
  const target = operationTarget(operation);
  const selector = perturbation.selector;
  if (perturbation.target && target && perturbation.target !== target) return false;
  if (perturbation.operation && perturbation.operation !== operation.name) return false;
  if (isFault(perturbation) && phase && perturbation.phase !== phase) return false;
  if (!selector) return true;
  if (selector.target && selector.target !== target) return false;
  if (selector.operation && selector.operation !== operation.name) return false;
  if (selector.resource && selector.resource !== operation.resource) return false;
  if (selector.process !== undefined && selector.process !== operation.process) return false;
  if (selector.callsite && selector.callsite !== operation.callsite) return false;
  if (selector.executionIndex && selector.executionIndex !== operation.executionIndex) return false;
  if (selector.occurrence !== undefined && selector.occurrence !== (operation.occurrence ?? 1)) return false;
  // statementIndex addresses one sub-operation of a multi-statement operation.
  // The enclosing operation (a D1 batch) carries no statementIndex, so it is
  // deliberately *not* filtered by this: the batch executor has to be able to
  // discover a statement-scoped fault in order to apply it at the right index.
  if (
    selector.statementIndex !== undefined
    && operation.statementIndex !== undefined
    && selector.statementIndex !== operation.statementIndex
  ) {
    return false;
  }
  return true;
}
