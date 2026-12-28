/**
 * Kloks Gravity Engine — Quota, Cost & Base Eligibility Policies
 *
 * Pure, deterministic policy evaluators with injectable clock support and
 * strict separation between inviolable hard exclusions and relaxable soft constraints.
 */

import {
  COST_TIERS,
  COST_TIER_RANK,
  EXCLUSION_CODES,
  SOFT_CONSTRAINTS,
  clampNumber,
  normalizeStringList,
  parseTimestampMs,
} from './contract.js';
import type {
  CostTier,
  EvaluationReason,
  NormalizedResourceDescriptor,
  QuotaMetricSnapshot,
  RouteRequest,
  SoftConstraint,
} from './types.js';

export { evaluateHardExclusions } from './exclusions.js';
export type { HardExclusionEvaluation } from './exclusions.js';
export { createHealthTracker, evaluateHealth } from './health.js';
export type { HealthEvaluation } from './health.js';

export interface QuotaEvaluation {
  eligible: boolean;
  hardBlocked: boolean;
  quotaScore: number;
  reasons: EvaluationReason[];
}

export interface EvaluateQuotaOptions {
  now?: number;
  defaultReserveRatio?: number;
  maxQuotaStalenessMs?: number;
  failClosedOnStale?: boolean;
  relaxReserve?: boolean;
}

/**
 * Evaluate multi-dimensional quotas and concurrency limits.
 */
export function evaluateQuota(
  resource: NormalizedResourceDescriptor,
  request: RouteRequest,
  options: EvaluateQuotaOptions = {},
): QuotaEvaluation {
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const relaxReserve = options.relaxReserve === true;
  const quotas = resource.quotas || {};
  const demand = request?.workload?.quotaDemand || {};
  const reserveRatio = relaxReserve
    ? 0
    : clampNumber(
        request?.quotaPolicy?.reserveRatio ?? options.defaultReserveRatio ?? 0.05,
        0,
        0.9,
        0.05,
      );
  const reqMaxStaleness = request?.quotaPolicy?.maxStalenessMs;
  const maxQuotaStalenessMs =
    typeof reqMaxStaleness === 'number' && Number.isFinite(reqMaxStaleness)
      ? reqMaxStaleness
      : typeof options.maxQuotaStalenessMs === 'number' &&
          Number.isFinite(options.maxQuotaStalenessMs)
        ? options.maxQuotaStalenessMs
        : null;
  const failClosedOnStale =
    request?.quotaPolicy?.failClosedOnStale ?? options.failClosedOnStale ?? false;

  const reasons: EvaluationReason[] = [];
  let hardBlocked = false;
  const headroomRatios: number[] = [];

  // Concurrency check if present
  if (quotas.concurrency && typeof quotas.concurrency === 'object') {
    const limit = quotas.concurrency.limit;
    const active = quotas.concurrency.active ?? 0;
    const needed = request?.workload?.concurrency ?? 1;
    if (typeof limit === 'number' && Number.isFinite(limit) && limit >= 0) {
      const remaining = Math.max(0, limit - active);
      if (remaining < needed) {
        hardBlocked = true;
        reasons.push({
          code: EXCLUSION_CODES.CONCURRENCY_EXHAUSTED,
          reason: `Concurrency remaining (${remaining}) is less than required (${needed}).`,
          hard: true,
        });
      } else if (limit > 0) {
        headroomRatios.push(remaining / limit);
      }
    }
  }

  // Named quota metrics
  const metrics: Record<string, unknown> =
    quotas.metrics && typeof quotas.metrics === 'object' ? quotas.metrics : quotas;
  for (const [metricName, rawEntry] of Object.entries(metrics)) {
    if (
      metricName === 'concurrency' ||
      metricName === 'updatedAt' ||
      !rawEntry ||
      typeof rawEntry !== 'object'
    ) {
      continue;
    }
    const rawMetric = rawEntry as QuotaMetricSnapshot;
    const limit =
      typeof rawMetric.limit === 'number' && Number.isFinite(rawMetric.limit)
        ? rawMetric.limit
        : null;
    const used =
      typeof rawMetric.used === 'number' && Number.isFinite(rawMetric.used) ? rawMetric.used : 0;
    const remaining =
      typeof rawMetric.remaining === 'number' && Number.isFinite(rawMetric.remaining)
        ? rawMetric.remaining
        : limit !== null
          ? Math.max(0, limit - used)
          : null;

    // Check reset window: if resetAt is in the past and limit is known, quota has refreshed
    const resetAt = parseTimestampMs(rawMetric.resetAt);
    const effectiveRemaining =
      resetAt !== null && resetAt <= now && limit !== null ? limit : remaining;

    const updatedAt = parseTimestampMs(rawMetric.updatedAt ?? quotas.updatedAt);
    if (
      maxQuotaStalenessMs !== null &&
      updatedAt !== null &&
      now - updatedAt > maxQuotaStalenessMs &&
      failClosedOnStale
    ) {
      hardBlocked = true;
      reasons.push({
        code: EXCLUSION_CODES.QUOTA_STALE_BLOCKED,
        reason: `Quota metric "${metricName}" is stale (${now - updatedAt}ms > ${maxQuotaStalenessMs}ms).`,
        hard: true,
      });
      continue;
    }

    const requestedUnits =
      typeof demand[metricName] === 'number' && Number.isFinite(demand[metricName])
        ? demand[metricName]
        : 0;

    if (effectiveRemaining !== null) {
      if (effectiveRemaining <= 0 || effectiveRemaining < requestedUnits) {
        hardBlocked = true;
        reasons.push({
          code: EXCLUSION_CODES.QUOTA_EXHAUSTED,
          reason: `Quota "${metricName}" exhausted (remaining=${effectiveRemaining}, required=${requestedUnits}).`,
          hard: true,
        });
        continue;
      }

      if (limit !== null && limit > 0) {
        const postRemaining = effectiveRemaining - requestedUnits;
        const ratio = clampNumber(postRemaining / limit, 0, 1, 0);
        headroomRatios.push(ratio);
        if (reserveRatio > 0 && ratio < reserveRatio) {
          reasons.push({
            code: EXCLUSION_CODES.QUOTA_INSUFFICIENT_HEADROOM,
            reason: `Quota "${metricName}" post-request headroom ${(ratio * 100).toFixed(1)}% is below reserve ${(reserveRatio * 100).toFixed(1)}%.`,
            hard: false,
            softConstraint: SOFT_CONSTRAINTS.QUOTA_RESERVE_RATIO,
          });
        }
      }
    }
  }

  const quotaScore =
    headroomRatios.length > 0
      ? clampNumber(
          Math.min(...headroomRatios) * 0.6 +
            (headroomRatios.reduce((a, b) => a + b, 0) / headroomRatios.length) * 0.4,
          0,
          1,
          0.7,
        )
      : 0.75;

  return {
    eligible: reasons.length === 0,
    hardBlocked,
    quotaScore,
    reasons,
  };
}

export interface CostEvaluation {
  eligible: boolean;
  hardBlocked: boolean;
  estimatedCost: number;
  currency: string;
  tier: CostTier;
  tierRank: number;
  tierScore: number;
  costScore: number;
  reasons: EvaluationReason[];
}

/**
 * Estimate workload cost and enforce hard budget gates.
 */
export function evaluateCost(
  resource: NormalizedResourceDescriptor,
  request: RouteRequest,
): CostEvaluation {
  const cost = resource.cost || {};
  const workload = request?.workload || {};
  const budget = request?.budget || {};

  const fixedPerCall =
    typeof cost.fixedPerCall === 'number' && Number.isFinite(cost.fixedPerCall)
      ? cost.fixedPerCall
      : 0;
  const perUnit =
    typeof cost.perUnit === 'number' && Number.isFinite(cost.perUnit) ? cost.perUnit : 0;
  const perInputUnit =
    typeof cost.perInputUnit === 'number' && Number.isFinite(cost.perInputUnit)
      ? cost.perInputUnit
      : 0;
  const perOutputUnit =
    typeof cost.perOutputUnit === 'number' && Number.isFinite(cost.perOutputUnit)
      ? cost.perOutputUnit
      : 0;
  const perGbMonth =
    typeof cost.perGbMonth === 'number' && Number.isFinite(cost.perGbMonth) ? cost.perGbMonth : 0;
  const perHour =
    typeof cost.perHour === 'number' && Number.isFinite(cost.perHour) ? cost.perHour : 0;

  const units =
    typeof workload.units === 'number' && Number.isFinite(workload.units)
      ? Math.max(0, workload.units)
      : 0;
  const inputUnits =
    typeof workload.inputUnits === 'number' && Number.isFinite(workload.inputUnits)
      ? Math.max(0, workload.inputUnits)
      : 0;
  const outputUnits =
    typeof workload.outputUnits === 'number' && Number.isFinite(workload.outputUnits)
      ? Math.max(0, workload.outputUnits)
      : 0;
  const storageGb =
    typeof workload.storageGb === 'number' && Number.isFinite(workload.storageGb)
      ? Math.max(0, workload.storageGb)
      : 0;
  const durationHours =
    typeof workload.durationHours === 'number' && Number.isFinite(workload.durationHours)
      ? Math.max(0, workload.durationHours)
      : 0;

  const freeTierRemaining =
    typeof cost.freeTierRemaining === 'number' && Number.isFinite(cost.freeTierRemaining)
      ? Math.max(0, cost.freeTierRemaining)
      : 0;
  const totalBillableUnits = Math.max(0, units - freeTierRemaining);
  const freeTierCoversAll =
    resource.tier === COST_TIERS.FREE ||
    (freeTierRemaining > 0 &&
      units > 0 &&
      totalBillableUnits === 0 &&
      inputUnits === 0 &&
      outputUnits === 0);

  const estimatedCost = freeTierCoversAll
    ? 0
    : Number(
        (
          fixedPerCall +
          totalBillableUnits * perUnit +
          inputUnits * perInputUnit +
          outputUnits * perOutputUnit +
          storageGb * perGbMonth +
          durationHours * perHour
        ).toFixed(8),
      );

  const reasons: EvaluationReason[] = [];
  let hardBlocked = false;

  if (budget.requireFreeTier === true && resource.tier !== COST_TIERS.FREE && estimatedCost > 0) {
    hardBlocked = true;
    reasons.push({
      code: EXCLUSION_CODES.FREE_TIER_REQUIRED,
      reason: `Free tier required, but resource "${resource.id}" has tier "${resource.tier}" and estimated cost ${estimatedCost}.`,
      hard: true,
    });
  }

  if (
    typeof budget.maxEstimatedCost === 'number' &&
    Number.isFinite(budget.maxEstimatedCost) &&
    estimatedCost > budget.maxEstimatedCost
  ) {
    hardBlocked = true;
    reasons.push({
      code: EXCLUSION_CODES.COST_BUDGET_EXCEEDED,
      reason: `Estimated cost ${estimatedCost} exceeds hard budget cap ${budget.maxEstimatedCost}.`,
      hard: true,
    });
  }

  const tierRank = COST_TIER_RANK[resource.tier] ?? COST_TIER_RANK[COST_TIERS.STANDARD];
  const tierScore = clampNumber(1 - tierRank / 5, 0, 1, 0.4);

  // Absolute cost score when budget is known, else smooth inverse curve
  const referenceBudget =
    typeof budget.maxEstimatedCost === 'number' && budget.maxEstimatedCost > 0
      ? budget.maxEstimatedCost
      : 1.0;
  const costScore =
    estimatedCost <= 0
      ? 1.0
      : clampNumber(1 / (1 + estimatedCost / referenceBudget), 0.05, 1, 0.5);

  return {
    eligible: reasons.length === 0,
    hardBlocked,
    estimatedCost,
    currency:
      typeof cost.currency === 'string' && cost.currency.trim()
        ? cost.currency.trim().toUpperCase()
        : 'USD',
    tier: resource.tier,
    tierRank,
    tierScore,
    costScore,
    reasons,
  };
}

export interface BaseEligibilityEvaluation {
  eligible: boolean;
  hardBlocked: boolean;
  preferenceScore: number;
  spreadScore: number;
  reasons: EvaluationReason[];
}

/**
 * Evaluate domain-agnostic base eligibility + soft preference alignment.
 */
export function evaluateBaseEligibility(
  resource: NormalizedResourceDescriptor,
  request: RouteRequest,
  options: { relaxedSoftConstraints?: SoftConstraint[] } = {},
): BaseEligibilityEvaluation {
  const relaxSoft = new Set<SoftConstraint>(options.relaxedSoftConstraints || []);
  const req = request?.requirements || {};
  const prefs = request?.preferences || {};
  const reasons: EvaluationReason[] = [];
  let hardBlocked = false;

  if (resource.domain !== request.domain) {
    hardBlocked = true;
    reasons.push({
      code: EXCLUSION_CODES.DOMAIN_MISMATCH,
      reason: `Resource domain "${resource.domain}" does not match request domain "${request.domain}".`,
      hard: true,
    });
  }

  if (!resource.enabled) {
    hardBlocked = true;
    reasons.push({
      code: EXCLUSION_CODES.RESOURCE_DISABLED,
      reason: `Resource "${resource.id}" is disabled.`,
      hard: true,
    });
  }

  // Required capabilities (hard)
  const requiredCaps = normalizeStringList(req.capabilities, { lowercase: true });
  const missingCaps = requiredCaps.filter((c) => !resource.capabilities.includes(c));
  if (missingCaps.length > 0) {
    hardBlocked = true;
    reasons.push({
      code: EXCLUSION_CODES.CAPABILITY_MISSING,
      reason: `Missing required capability(s): [${missingCaps.join(', ')}].`,
      hard: true,
    });
  }

  // Required regions (hard)
  const requiredRegions = normalizeStringList(req.regions, { lowercase: true });
  if (
    requiredRegions.length > 0 &&
    !requiredRegions.some((r) => resource.regions.includes(r))
  ) {
    hardBlocked = true;
    reasons.push({
      code: EXCLUSION_CODES.REGION_NOT_ALLOWED,
      reason: `Resource regions [${resource.regions.join(', ')}] do not match required [${requiredRegions.join(', ')}].`,
      hard: true,
    });
  }

  // Max latency SLA (hard if strictLatencySla === true, else soft-relaxable)
  if (
    typeof req.maxLatencyMs === 'number' &&
    Number.isFinite(req.maxLatencyMs) &&
    typeof resource.health?.latencyMs === 'number' &&
    resource.health.latencyMs > req.maxLatencyMs
  ) {
    const isHard = req.strictLatencySla === true;
    if (isHard || !relaxSoft.has(SOFT_CONSTRAINTS.MAX_LATENCY_MS)) {
      if (isHard) hardBlocked = true;
      reasons.push({
        code: EXCLUSION_CODES.LATENCY_SLA_EXCEEDED,
        reason: `Observed latency ${resource.health.latencyMs}ms exceeds maxLatencyMs ${req.maxLatencyMs}ms.`,
        hard: isHard,
        softConstraint: isHard ? undefined : SOFT_CONSTRAINTS.MAX_LATENCY_MS,
      });
    }
  }

  // Soft preferences bonus (0..1)
  let prefHits = 0;
  let prefTotal = 0;
  const preferredProviders = normalizeStringList(prefs.providers, { lowercase: true });
  if (preferredProviders.length > 0 && !relaxSoft.has(SOFT_CONSTRAINTS.PREFERRED_PROVIDERS)) {
    prefTotal += 1;
    if (preferredProviders.includes(resource.provider)) prefHits += 1;
  }
  const preferredRegions = normalizeStringList(prefs.regions, { lowercase: true });
  if (preferredRegions.length > 0 && !relaxSoft.has(SOFT_CONSTRAINTS.PREFERRED_REGIONS)) {
    prefTotal += 1;
    if (resource.regions.some((r) => preferredRegions.includes(r))) prefHits += 1;
  }
  const preferredTags = normalizeStringList(prefs.tags, { lowercase: true });
  if (preferredTags.length > 0 && !relaxSoft.has(SOFT_CONSTRAINTS.PREFERRED_TAGS)) {
    prefTotal += 1;
    const matched = preferredTags.filter((t) => resource.tags.includes(t)).length;
    prefHits += matched / preferredTags.length;
  }

  const resourcePref =
    typeof resource.preference === 'number' && Number.isFinite(resource.preference)
      ? clampNumber(resource.preference, 0, 1, 0.5)
      : 0.5;
  const preferenceScore =
    prefTotal > 0
      ? clampNumber((prefHits / prefTotal) * 0.7 + resourcePref * 0.3, 0, 1, 0.5)
      : resourcePref;

  // Deterministic workload spreading factor (higher when fewer active/recent dispatches)
  const activeCount =
    typeof resource.load?.active === 'number' && Number.isFinite(resource.load.active)
      ? Math.max(0, resource.load.active)
      : 0;
  const dispatchCount =
    typeof resource.load?.recentDispatches === 'number' &&
    Number.isFinite(resource.load.recentDispatches)
      ? Math.max(0, resource.load.recentDispatches)
      : 0;
  const spreadScore = clampNumber(1 / (1 + dispatchCount * 0.35 + activeCount * 0.5), 0.05, 1, 1);

  return {
    eligible: reasons.length === 0,
    hardBlocked,
    preferenceScore,
    spreadScore,
    reasons,
  };
}
