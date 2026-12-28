/**
 * Kloks Gravity Engine — Health & Circuit Breaker Tracker + Evaluator
 *
 * Stateful, provider-independent circuit breaker & cooldown tracker with
 * injectable clock support and pure health evaluation.
 */

import {
  EXCLUSION_CODES,
  HEALTH_STATES,
  clampNumber,
  parseTimestampMs,
} from './contract.js';
import type {
  EvaluationReason,
  HealthFailureInput,
  HealthPolicy,
  HealthRecord,
  HealthState,
  HealthTracker,
  HealthTrackerOptions,
  NormalizedResourceDescriptor,
} from './types.js';

/**
 * Stateful, provider-independent Health & Circuit Breaker tracker.
 */
export function createHealthTracker(options: HealthTrackerOptions = {}): HealthTracker {
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
  const circuitFailureThreshold =
    typeof options.circuitFailureThreshold === 'number' &&
    Number.isInteger(options.circuitFailureThreshold)
      ? Math.max(1, options.circuitFailureThreshold)
      : 3;
  const baseCooldownMs =
    typeof options.baseCooldownMs === 'number' && Number.isFinite(options.baseCooldownMs)
      ? Math.max(1000, options.baseCooldownMs)
      : 15_000;
  const maxCooldownMs =
    typeof options.maxCooldownMs === 'number' && Number.isFinite(options.maxCooldownMs)
      ? Math.max(baseCooldownMs, options.maxCooldownMs)
      : 300_000;
  const defaultRateLimitCooldownMs =
    typeof options.defaultRateLimitCooldownMs === 'number' &&
    Number.isFinite(options.defaultRateLimitCooldownMs)
      ? Math.max(1000, options.defaultRateLimitCooldownMs)
      : 60_000;

  const records = new Map<string, HealthRecord>();

  function recordSuccess(
    resourceId: string,
    { latencyMs = null }: { latencyMs?: number | null } = {},
  ): HealthRecord {
    const now = clock();
    const prev = records.get(resourceId);
    const totalCalls = (prev?.totalCalls ?? 0) + 1;
    const totalFailures = prev?.totalFailures ?? 0;
    const next: HealthRecord = {
      resourceId,
      state: HEALTH_STATES.HEALTHY,
      consecutiveFailures: 0,
      totalCalls,
      totalFailures,
      errorRate: totalCalls > 0 ? totalFailures / totalCalls : 0,
      latencyMs:
        typeof latencyMs === 'number' && Number.isFinite(latencyMs)
          ? latencyMs
          : (prev?.latencyMs ?? null),
      cooldownUntil: null,
      lastFailureCode: null,
      lastFailureReason: null,
      updatedAt: now,
    };
    records.set(resourceId, next);
    return { ...next };
  }

  function recordFailure(resourceId: string, failure: HealthFailureInput = {}): HealthRecord {
    const now = clock();
    const prev = records.get(resourceId);
    const statusCode = typeof failure.statusCode === 'number' ? failure.statusCode : null;
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    const totalCalls = (prev?.totalCalls ?? 0) + 1;
    const totalFailures = (prev?.totalFailures ?? 0) + 1;

    let state: HealthState = HEALTH_STATES.DEGRADED;
    let cooldownUntil: number | null = null;

    if (statusCode === 401 || statusCode === 403 || failure.authFailed === true) {
      state = HEALTH_STATES.UNHEALTHY;
      cooldownUntil = null; // Sticky until explicitly reset or healed
    } else if (statusCode === 429 || failure.rateLimited === true) {
      state = HEALTH_STATES.RATE_LIMITED;
      const retryMs =
        typeof failure.retryAfterSeconds === 'number' &&
        Number.isFinite(failure.retryAfterSeconds) &&
        failure.retryAfterSeconds > 0
          ? failure.retryAfterSeconds * 1000
          : defaultRateLimitCooldownMs;
      cooldownUntil = now + Math.min(retryMs, maxCooldownMs);
    } else {
      const backoffMs = Math.min(
        baseCooldownMs * Math.pow(2, consecutiveFailures - 1),
        maxCooldownMs,
      );
      cooldownUntil = now + backoffMs;
      state =
        consecutiveFailures >= circuitFailureThreshold
          ? HEALTH_STATES.CIRCUIT_OPEN
          : HEALTH_STATES.DEGRADED;
    }

    const next: HealthRecord = {
      resourceId,
      state,
      consecutiveFailures,
      totalCalls,
      totalFailures,
      errorRate: totalCalls > 0 ? totalFailures / totalCalls : 1,
      latencyMs: prev?.latencyMs ?? null,
      cooldownUntil,
      lastFailureCode: statusCode ?? failure.code ?? 'RUNTIME_ERROR',
      lastFailureReason: failure.reason ?? failure.message ?? 'Execution failed',
      updatedAt: now,
    };
    records.set(resourceId, next);
    return { ...next };
  }

  function getState(resourceId: string): HealthRecord | null {
    const rec = records.get(resourceId);
    return rec ? { ...rec } : null;
  }

  function reset(resourceId?: string): void {
    if (resourceId === undefined) {
      records.clear();
      return;
    }
    records.delete(resourceId);
  }

  function snapshot(): Record<string, HealthRecord> {
    const out: Record<string, HealthRecord> = {};
    for (const [id, rec] of records.entries()) {
      out[id] = { ...rec };
    }
    return out;
  }

  return {
    recordSuccess,
    recordFailure,
    getState,
    reset,
    snapshot,
  };
}

export interface HealthEvaluation {
  eligible: boolean;
  hardBlocked: boolean;
  effectiveState: HealthState;
  errorRate: number;
  latencyMs: number | null;
  healthScore: number;
  latencyScore: number;
  reasons: EvaluationReason[];
}

/**
 * Evaluate resource health, circuit state, staleness, error rate, and latency.
 */
export function evaluateHealth(
  resource: NormalizedResourceDescriptor,
  policy: HealthPolicy = {},
  context: { now?: number; healthTracker?: HealthTracker | null } = {},
): HealthEvaluation {
  const now = typeof context.now === 'number' ? context.now : Date.now();
  const allowDegraded = policy.allowDegraded === true;
  const allowUnknown = policy.allowUnknown !== false;
  const maxStalenessMs =
    typeof policy.maxStalenessMs === 'number' && Number.isFinite(policy.maxStalenessMs)
      ? policy.maxStalenessMs
      : null;
  const maxErrorRate =
    typeof policy.maxErrorRate === 'number' && Number.isFinite(policy.maxErrorRate)
      ? policy.maxErrorRate
      : null;
  const targetLatencyMs =
    typeof policy.targetLatencyMs === 'number' && Number.isFinite(policy.targetLatencyMs)
      ? policy.targetLatencyMs
      : 1000;

  const tracked = context.healthTracker ? context.healthTracker.getState(resource.id) : null;
  const rawHealth = resource.health || {};

  // Prefer tracker state when it is at least as fresh as the static descriptor snapshot
  const rawUpdatedAt = parseTimestampMs(rawHealth.updatedAt);
  const useTracked = Boolean(
    tracked && (rawUpdatedAt === null || tracked.updatedAt >= rawUpdatedAt),
  );
  const merged =
    useTracked && tracked
      ? {
          ...rawHealth,
          ...tracked,
          latencyMs: tracked.latencyMs ?? rawHealth.latencyMs ?? null,
        }
      : rawHealth;

  let effectiveState: HealthState = merged.state || HEALTH_STATES.UNKNOWN;
  const cooldownUntil = parseTimestampMs(merged.cooldownUntil);
  const cooldownActive = cooldownUntil !== null && cooldownUntil > now;

  // If cooldown has expired on rate_limited or circuit_open, transition to degraded (half-open probe)
  if (
    (effectiveState === HEALTH_STATES.RATE_LIMITED ||
      effectiveState === HEALTH_STATES.CIRCUIT_OPEN) &&
    cooldownUntil !== null &&
    cooldownUntil <= now
  ) {
    effectiveState = HEALTH_STATES.DEGRADED;
  }

  const reasons: EvaluationReason[] = [];
  let hardBlocked = false;

  if (effectiveState === HEALTH_STATES.UNHEALTHY) {
    hardBlocked = true;
    reasons.push({
      code: EXCLUSION_CODES.HEALTH_UNHEALTHY,
      reason: merged.lastFailureReason || 'Resource health state is unhealthy.',
      hard: true,
    });
  } else if (effectiveState === HEALTH_STATES.CIRCUIT_OPEN) {
    hardBlocked = true;
    reasons.push({
      code: EXCLUSION_CODES.HEALTH_CIRCUIT_OPEN,
      reason: `Circuit breaker is open${cooldownActive && cooldownUntil !== null ? ` until ${new Date(cooldownUntil).toISOString()}` : ''}.`,
      hard: true,
    });
  } else if (effectiveState === HEALTH_STATES.RATE_LIMITED) {
    hardBlocked = true;
    reasons.push({
      code: EXCLUSION_CODES.HEALTH_RATE_LIMITED,
      reason: `Resource is rate-limited${cooldownActive && cooldownUntil !== null ? ` until ${new Date(cooldownUntil).toISOString()}` : ''}.`,
      hard: true,
    });
  } else if (effectiveState === HEALTH_STATES.DEGRADED && !allowDegraded) {
    reasons.push({
      code: EXCLUSION_CODES.HEALTH_DEGRADED_BLOCKED,
      reason: 'Resource health is degraded and allowDegraded is false.',
      hard: false,
    });
  } else if (effectiveState === HEALTH_STATES.UNKNOWN && !allowUnknown) {
    reasons.push({
      code: EXCLUSION_CODES.HEALTH_UNKNOWN_BLOCKED,
      reason: 'Resource health is unknown and allowUnknown is false.',
      hard: false,
    });
  }

  // Heartbeat / probe staleness check
  const effectiveUpdatedAt = parseTimestampMs(merged.updatedAt);
  if (
    maxStalenessMs !== null &&
    effectiveUpdatedAt !== null &&
    now - effectiveUpdatedAt > maxStalenessMs
  ) {
    reasons.push({
      code: EXCLUSION_CODES.HEALTH_STALE,
      reason: `Health snapshot is stale (${now - effectiveUpdatedAt}ms > ${maxStalenessMs}ms).`,
      hard: policy.failClosedOnStaleHealth !== false,
    });
    if (policy.failClosedOnStaleHealth !== false) hardBlocked = true;
  }

  // Error rate gate
  const errorRate =
    typeof merged.errorRate === 'number' && Number.isFinite(merged.errorRate)
      ? clampNumber(merged.errorRate, 0, 1, 0)
      : 0;
  if (maxErrorRate !== null && errorRate > maxErrorRate) {
    reasons.push({
      code: EXCLUSION_CODES.HEALTH_ERROR_RATE_EXCEEDED,
      reason: `Observed error rate ${(errorRate * 100).toFixed(1)}% exceeds max ${(maxErrorRate * 100).toFixed(1)}%.`,
      hard: false,
    });
  }

  // Compute healthScore (0..1)
  const baseByState: Record<HealthState, number> = {
    [HEALTH_STATES.HEALTHY]: 1.0,
    [HEALTH_STATES.DEGRADED]: 0.55,
    [HEALTH_STATES.UNKNOWN]: 0.65,
    [HEALTH_STATES.RATE_LIMITED]: 0.1,
    [HEALTH_STATES.CIRCUIT_OPEN]: 0.05,
    [HEALTH_STATES.UNHEALTHY]: 0.0,
  };
  const healthScore = clampNumber(
    (baseByState[effectiveState] ?? 0.5) * (1 - errorRate * 0.5),
    0,
    1,
    0.5,
  );

  // Compute latencyScore (0..1)
  const latencyMs =
    typeof merged.latencyMs === 'number' &&
    Number.isFinite(merged.latencyMs) &&
    merged.latencyMs >= 0
      ? merged.latencyMs
      : null;
  const latencyScore =
    latencyMs === null
      ? 0.65
      : clampNumber(1 / (1 + latencyMs / Math.max(1, targetLatencyMs)), 0.05, 1, 0.65);

  return {
    eligible: reasons.length === 0,
    hardBlocked,
    effectiveState,
    errorRate,
    latencyMs,
    healthScore,
    latencyScore,
    reasons,
  };
}
