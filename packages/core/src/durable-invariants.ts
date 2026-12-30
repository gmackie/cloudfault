import type { CheckResult } from "./types.js";

export function checkAcknowledgedDurability(
  acknowledgedKeys: readonly string[],
  durableKeys: readonly string[],
): CheckResult {
  const checker = "acknowledged-durability";
  const durable = new Set(durableKeys);
  const missing = [...new Set(acknowledgedKeys)].filter((key) => !durable.has(key));
  if (missing.length) return { valid: false, checker, message: "Acknowledged keys are missing from durable readback", details: { missing } };
  return { valid: true, checker };
}

export interface VersionedEffect {
  key: string;
  revision: number;
}

/** Match independent state-transition and event witnesses from the same consistent observation. */
export function checkAtomicStateEvent(
  stateTransitions: readonly VersionedEffect[],
  events: readonly VersionedEffect[],
): CheckResult {
  const checker = "atomic-state-event";
  const invalid = [...stateTransitions, ...events].find(({ revision }) => !Number.isSafeInteger(revision));
  if (invalid) return { valid: false, checker, message: "State or event revision is invalid", details: invalid };
  const identity = ({ key, revision }: VersionedEffect) => JSON.stringify([key, revision]);
  const state = new Set(stateTransitions.map(identity));
  const event = new Set(events.map(identity));
  const missingEvents = stateTransitions.filter((item) => !event.has(identity(item)));
  const orphanEvents = events.filter((item) => !state.has(identity(item)));
  const duplicated = state.size !== stateTransitions.length || event.size !== events.length;
  if (missingEvents.length || orphanEvents.length || duplicated) {
    return { valid: false, checker, message: "State and events do not have a one-to-one revision match", details: { missingEvents, orphanEvents, duplicated } };
  }
  return { valid: true, checker };
}

export function checkRevisionMonotonicity(observations: readonly VersionedEffect[]): CheckResult {
  const checker = "revision-monotonicity";
  const latest = new Map<string, number>();
  for (const observation of observations) {
    const previous = latest.get(observation.key);
    if (!Number.isSafeInteger(observation.revision) || (previous !== undefined && observation.revision < previous)) {
      return { valid: false, checker, message: "Revision is invalid or moved backwards", details: { observation, previous } };
    }
    latest.set(observation.key, observation.revision);
  }
  return { valid: true, checker };
}

export interface FenceObservation {
  kind: "grant" | "effect";
  resource: string;
  fence: number;
}

/** Check grants and committed effects in authoritative storage/receiver order. */
export function checkFencedEffects(observations: readonly FenceObservation[]): CheckResult {
  const checker = "fenced-effects";
  const active = new Map<string, number>();
  for (const observation of observations) {
    const current = active.get(observation.resource);
    const { kind, fence } = observation;
    const validFence = kind === "grant" ? current === undefined || fence > current : fence === current;
    if (!Number.isSafeInteger(fence) || !validFence) {
      return { valid: false, checker, message: "Effect has no current fence or a grant did not advance it", details: { observation, current } };
    }
    if (kind === "grant") active.set(observation.resource, fence);
  }
  return { valid: true, checker };
}

export interface RecoveryWindow {
  key: string;
  eligibleAt: number;
  finishedAt?: number;
}

/** Check each expected recovery using timestamps from the same clock, including missing witnesses. */
export function checkBoundedRecovery(windows: readonly RecoveryWindow[], boundMs: number): CheckResult {
  const checker = "bounded-recovery";
  if (!Number.isFinite(boundMs) || boundMs < 0) throw new RangeError("Recovery bound must be finite and non-negative");
  const unresolved = windows.filter(({ eligibleAt, finishedAt }) =>
    finishedAt === undefined || !Number.isFinite(eligibleAt) || !Number.isFinite(finishedAt)
    || finishedAt < eligibleAt || finishedAt - eligibleAt > boundMs);
  if (unresolved.length) return { valid: false, checker, message: "Recovery is unobserved or outside the requested bound", details: { boundMs, unresolved } };
  return { valid: true, checker };
}
