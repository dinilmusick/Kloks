/**
 * Kloks Gravity Engine — Hard Exclusions & Pinning Policy Evaluator
 *
 * Hard exclusions and explicit pins are inviolable boundaries that can never
 * be bypassed by any fallback strategy.
 */

import { EXCLUSION_CODES, normalizeStringList } from './contract.js';
import type {
  EvaluationReason,
  ExclusionPolicyLayer,
  HardExclusionRule,
  NormalizedResourceDescriptor,
  RouteRequest,
} from './types.js';

function resolvePath(obj: unknown, dotPath: string): unknown {
  if (!obj || typeof obj !== 'object' || typeof dotPath !== 'string') return undefined;
  const parts = dotPath.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function evaluateDeclarativeRule(
  rule: HardExclusionRule,
  resource: NormalizedResourceDescriptor,
): boolean {
  if (typeof rule.field !== 'string') return false;
  const actual = resolvePath(resource, rule.field);
  const expected = rule.value;
  switch (rule.op) {
    case 'eq':
      return actual === expected;
    case 'neq':
      return actual !== expected;
    case 'in':
      return Array.isArray(expected) && expected.includes(actual);
    case 'not_in':
      return Array.isArray(expected) && !expected.includes(actual);
    case 'contains':
      if (Array.isArray(actual)) return actual.includes(expected);
      if (typeof actual === 'string' && typeof expected === 'string') {
        return actual.includes(expected);
      }
      return false;
    case 'gt':
      return typeof actual === 'number' && typeof expected === 'number' && actual > expected;
    case 'gte':
      return typeof actual === 'number' && typeof expected === 'number' && actual >= expected;
    case 'lt':
      return typeof actual === 'number' && typeof expected === 'number' && actual < expected;
    case 'lte':
      return typeof actual === 'number' && typeof expected === 'number' && actual <= expected;
    case 'exists':
      return expected
        ? actual !== undefined && actual !== null
        : actual === undefined || actual === null;
    default:
      return false;
  }
}

export interface HardExclusionEvaluation {
  excluded: boolean;
  reasons: EvaluationReason[];
}

/**
 * Evaluate all hard exclusions (global, profile, request) plus explicit pinning.
 * Hard exclusions are NEVER bypassed by any fallback strategy.
 */
export function evaluateHardExclusions(
  resource: NormalizedResourceDescriptor,
  request: RouteRequest,
  policyLayers: ExclusionPolicyLayer[] = [],
): HardExclusionEvaluation {
  const reasons: EvaluationReason[] = [];

  // 1. Explicit pinning is an inviolable hard boundary
  if (request?.pin) {
    const { resourceId, provider, account } = request.pin;
    if (resourceId && resource.id !== resourceId) {
      reasons.push({
        code: EXCLUSION_CODES.PINNED_TARGET_MISMATCH,
        reason: `Resource "${resource.id}" does not match pinned resourceId "${resourceId}".`,
        hard: true,
        source: 'pin',
      });
    }
    if (provider && resource.provider !== provider.trim().toLowerCase()) {
      reasons.push({
        code: EXCLUSION_CODES.PINNED_TARGET_MISMATCH,
        reason: `Provider "${resource.provider}" does not match pinned provider "${provider}".`,
        hard: true,
        source: 'pin',
      });
    }
    if (account && resource.account !== account.trim()) {
      reasons.push({
        code: EXCLUSION_CODES.PINNED_TARGET_MISMATCH,
        reason: `Account "${resource.account ?? 'none'}" does not match pinned account "${account}".`,
        hard: true,
        source: 'pin',
      });
    }
  }

  // 2. Evaluate each hard exclusion policy layer (global -> profile -> request)
  for (const layer of policyLayers) {
    if (!layer || !layer.policy) continue;
    const { source = 'policy', policy } = layer;

    const excludedIds = normalizeStringList(policy.excludedResourceIds);
    if (excludedIds.includes(resource.id)) {
      reasons.push({
        code: EXCLUSION_CODES.HARD_EXCLUDED_ID,
        reason: `Resource "${resource.id}" is hard-excluded by ${source}.`,
        hard: true,
        source,
      });
    }

    const excludedProviders = normalizeStringList(policy.excludedProviders, { lowercase: true });
    if (excludedProviders.includes(resource.provider)) {
      reasons.push({
        code: EXCLUSION_CODES.HARD_EXCLUDED_PROVIDER,
        reason: `Provider "${resource.provider}" is hard-excluded by ${source}.`,
        hard: true,
        source,
      });
    }

    const excludedAccounts = normalizeStringList(policy.excludedAccounts);
    if (resource.account && excludedAccounts.includes(resource.account)) {
      reasons.push({
        code: EXCLUSION_CODES.HARD_EXCLUDED_ACCOUNT,
        reason: `Account "${resource.account}" is hard-excluded by ${source}.`,
        hard: true,
        source,
      });
    }

    const excludedRegions = normalizeStringList(policy.excludedRegions, { lowercase: true });
    if (excludedRegions.length > 0 && resource.regions.some((r) => excludedRegions.includes(r))) {
      const matched = resource.regions.filter((r) => excludedRegions.includes(r));
      reasons.push({
        code: EXCLUSION_CODES.HARD_EXCLUDED_REGION,
        reason: `Region(s) [${matched.join(', ')}] hard-excluded by ${source}.`,
        hard: true,
        source,
      });
    }

    const excludedTags = normalizeStringList(policy.excludedTags, { lowercase: true });
    if (excludedTags.length > 0 && resource.tags.some((t) => excludedTags.includes(t))) {
      const matched = resource.tags.filter((t) => excludedTags.includes(t));
      reasons.push({
        code: EXCLUSION_CODES.HARD_EXCLUDED_TAG,
        reason: `Tag(s) [${matched.join(', ')}] hard-excluded by ${source}.`,
        hard: true,
        source,
      });
    }

    const excludedCapabilities = normalizeStringList(policy.excludedCapabilities, {
      lowercase: true,
    });
    if (
      excludedCapabilities.length > 0 &&
      resource.capabilities.some((c) => excludedCapabilities.includes(c))
    ) {
      const matched = resource.capabilities.filter((c) => excludedCapabilities.includes(c));
      reasons.push({
        code: EXCLUSION_CODES.HARD_EXCLUDED_CAPABILITY,
        reason: `Capability(s) [${matched.join(', ')}] hard-excluded by ${source}.`,
        hard: true,
        source,
      });
    }

    const excludedTiers = normalizeStringList(policy.excludedTiers, { lowercase: true });
    if (excludedTiers.includes(resource.tier)) {
      reasons.push({
        code: EXCLUSION_CODES.HARD_EXCLUDED_TIER,
        reason: `Cost/scarcity tier "${resource.tier}" is hard-excluded by ${source}.`,
        hard: true,
        source,
      });
    }

    // Allowlist boundaries
    const allowedProviders = normalizeStringList(policy.allowedProviders, { lowercase: true });
    if (allowedProviders.length > 0 && !allowedProviders.includes(resource.provider)) {
      reasons.push({
        code: EXCLUSION_CODES.PROVIDER_NOT_ALLOWED,
        reason: `Provider "${resource.provider}" is outside ${source} allowedProviders.`,
        hard: true,
        source,
      });
    }

    const allowedAccounts = normalizeStringList(policy.allowedAccounts);
    if (
      allowedAccounts.length > 0 &&
      (!resource.account || !allowedAccounts.includes(resource.account))
    ) {
      reasons.push({
        code: EXCLUSION_CODES.ACCOUNT_NOT_ALLOWED,
        reason: `Account "${resource.account ?? 'none'}" is outside ${source} allowedAccounts.`,
        hard: true,
        source,
      });
    }

    const allowedRegions = normalizeStringList(policy.allowedRegions, { lowercase: true });
    if (
      allowedRegions.length > 0 &&
      (resource.regions.length === 0 || !resource.regions.some((r) => allowedRegions.includes(r)))
    ) {
      reasons.push({
        code: EXCLUSION_CODES.REGION_NOT_ALLOWED,
        reason: `Resource regions [${resource.regions.join(', ')}] do not intersect ${source} allowedRegions.`,
        hard: true,
        source,
      });
    }

    const allowedTiers = normalizeStringList(policy.allowedTiers, { lowercase: true });
    if (allowedTiers.length > 0 && !allowedTiers.includes(resource.tier)) {
      reasons.push({
        code: EXCLUSION_CODES.TIER_NOT_ALLOWED,
        reason: `Tier "${resource.tier}" is outside ${source} allowedTiers.`,
        hard: true,
        source,
      });
    }

    const requiredResidency = normalizeStringList(policy.requiredDataResidency, {
      lowercase: true,
    });
    if (
      requiredResidency.length > 0 &&
      !requiredResidency.some((zone) => resource.dataResidency.includes(zone))
    ) {
      reasons.push({
        code: EXCLUSION_CODES.DATA_RESIDENCY_VIOLATION,
        reason: `Resource dataResidency [${resource.dataResidency.join(', ')}] does not satisfy required [${requiredResidency.join(', ')}].`,
        hard: true,
        source,
      });
    }

    const forbiddenPrivacy = normalizeStringList(policy.forbiddenPrivacyBoundaries, {
      lowercase: true,
    });
    if (forbiddenPrivacy.includes(resource.privacyBoundary)) {
      reasons.push({
        code: EXCLUSION_CODES.PRIVACY_BOUNDARY_VIOLATION,
        reason: `Resource privacyBoundary "${resource.privacyBoundary}" is forbidden by ${source}.`,
        hard: true,
        source,
      });
    }

    // Custom hard rules (predicate or declarative)
    if (Array.isArray(policy.rules)) {
      for (const rule of policy.rules) {
        let excluded = false;
        if (typeof rule.predicate === 'function') {
          excluded = Boolean(rule.predicate(resource, request));
        } else if (typeof rule.field === 'string' && typeof rule.op === 'string') {
          excluded = evaluateDeclarativeRule(rule, resource);
        }
        if (excluded) {
          reasons.push({
            code: rule.code || EXCLUSION_CODES.HARD_EXCLUSION_RULE,
            reason: rule.reason || `Excluded by hard rule "${rule.id}".`,
            hard: true,
            source,
            ruleId: rule.id,
          });
        }
      }
    }
  }

  return {
    excluded: reasons.length > 0,
    reasons,
  };
}
