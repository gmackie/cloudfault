import { ExecutionIndexer } from "./execution-index.js";
import { History } from "./history.js";
import { isFault, matchesPerturbation, operationTarget } from "./perturbation-matcher.js";
import type {
  FaultPhase,
  OperationRef,
  OutcomeMetadata,
  Perturbation,
  PerturbationActivation,
  Scenario,
} from "./types.js";

export interface ScenarioControllerOptions {
  history?: History;
  indexer?: ExecutionIndexer;
  defaultMaxActivations?: number;
}

/**
 * Runtime state for one scenario. The controller is intentionally runtime-
 * agnostic: MSW, auxiliary Workers, Miniflare shims, or staging proxies can
 * all ask the same controller which perturbations should activate.
 */
export class ScenarioController {
  readonly scenario: Scenario;
  readonly history: History;
  readonly indexer: ExecutionIndexer;
  readonly #defaultMaxActivations: number;
  readonly #activations = new Map<string, number>();
  readonly #reservations = new Map<string, number>();
  readonly #operationOccurrences = new Map<string, number>();
  readonly #activationLog: PerturbationActivation[] = [];

  constructor(scenario: Scenario, options: ScenarioControllerOptions = {}) {
    this.scenario = scenario;
    this.history = options.history ?? new History();
    this.indexer = options.indexer ?? new ExecutionIndexer();
    this.#defaultMaxActivations = options.defaultMaxActivations ?? 1;
  }

  begin<T extends OperationRef>(operation: T, value?: unknown): T & { executionIndex: string; occurrence: number } {
    const indexed = this.indexer.assign(operation);
    const occurrenceKey = [
      indexed.parentId ?? "root",
      operationTarget(indexed) ?? "app",
      indexed.name,
      indexed.resource ?? "*",
      indexed.callsite ?? "*",
    ].join("\u0000");
    const occurrence = (this.#operationOccurrences.get(occurrenceKey) ?? 0) + 1;
    this.#operationOccurrences.set(occurrenceKey, occurrence);
    const complete = { ...indexed, occurrence };
    this.history.invoke(complete, value);
    return complete;
  }

  eligible(operation: OperationRef, phase?: FaultPhase): readonly Perturbation[] {
    return this.scenario.perturbations.filter((perturbation) => {
      const selector = perturbation.selector;
      const count = (this.#activations.get(perturbation.id) ?? 0) + (this.#reservations.get(perturbation.id) ?? 0);
      const max = selector?.maxActivations ?? this.#defaultMaxActivations;
      if (count >= max) return false;
      return matchesPerturbation(perturbation, operation, phase);
    });
  }

  activate(perturbation: Perturbation, operation: OperationRef): PerturbationActivation {
    const count = (this.#activations.get(perturbation.id) ?? 0) + 1;
    this.#activations.set(perturbation.id, count);
    const event = this.history.perturb(perturbation, operation);
    const activation: PerturbationActivation = {
      perturbationId: perturbation.id,
      operationId: operation.id,
      executionIndex: operation.executionIndex,
      occurrence: operation.occurrence ?? 1,
      at: event.at,
    };
    this.#activationLog.push(activation);
    return activation;
  }

  take(operation: OperationRef, phase?: FaultPhase): Perturbation | undefined {
    const perturbation = this.eligible(operation, phase)[0];
    if (perturbation) this.activate(perturbation, operation);
    return perturbation;
  }

  /** Hold an activation slot across an asynchronous binding call until there is evidence it fired. */
  reserve(perturbation: Perturbation, operation: OperationRef): ((confirmed: boolean) => void) | undefined {
    if (!this.eligible(operation, isFault(perturbation) ? perturbation.phase : undefined).includes(perturbation)) {
      return undefined;
    }
    const id = perturbation.id;
    this.#reservations.set(id, (this.#reservations.get(id) ?? 0) + 1);
    let settled = false;
    return (confirmed) => {
      if (settled) return;
      settled = true;
      const remaining = (this.#reservations.get(id) ?? 1) - 1;
      if (remaining) this.#reservations.set(id, remaining);
      else this.#reservations.delete(id);
      if (confirmed) this.activate(perturbation, operation);
    };
  }

  complete(
    operation: OperationRef,
    type: "ok" | "fail" | "info",
    value?: unknown,
    outcome?: OutcomeMetadata,
  ): void {
    this.history.complete(operation, type, value, outcome);
  }

  activations(): readonly PerturbationActivation[] {
    return this.#activationLog.map((item) => ({ ...item }));
  }

  activationCount(perturbationId: string): number {
    return this.#activations.get(perturbationId) ?? 0;
  }
}
