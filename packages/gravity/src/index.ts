/**
 * @kloks/gravity — Standalone, Provider-Independent Gravity Routing Engine (gravity.v1)
 *
 * Reusable across any project requiring deterministic, policy-bounded resource
 * routing across compute, ai_inference, intelligence, hosting, and storage.
 */

export {
  GRAVITY_CONTRACT_VERSION,
  GRAVITY_DOMAINS,
  GRAVITY_DOMAIN_LIST,
  HEALTH_STATES,
  HEALTH_STATE_LIST,
  HEALTH_RANK,
  COST_TIERS,
  COST_TIER_RANK,
  FALLBACK_STRATEGIES,
  FALLBACK_STRATEGY_LIST,
  ROUTING_STATUS,
  EXCLUSION_CODES,
  SOFT_CONSTRAINTS,
  clampNumber,
  normalizeStringList,
  parseTimestampMs,
  validateResourceDescriptor,
  validateExclusionPolicy,
  validateFallbackPolicy,
  validateRouteRequest,
  validateRoutingProfile,
  normalizeResourceDescriptor,
} from './contract.js';

export { createResourceDiscoveryRegistry } from './discovery.js';

export {
  evaluateHardExclusions,
  createHealthTracker,
  evaluateHealth,
  evaluateQuota,
  evaluateCost,
  evaluateBaseEligibility,
} from './policies.js';

export type {
  HardExclusionEvaluation,
  HealthEvaluation,
  QuotaEvaluation,
  EvaluateQuotaOptions,
  CostEvaluation,
  BaseEligibilityEvaluation,
} from './policies.js';

export { BUILTIN_ROUTING_PROFILES, createProfileRegistry } from './profiles.js';

export { createGravityEngine } from './engine.js';

export type {
  GravityDomain,
  HealthState,
  CostTier,
  FallbackStrategy,
  RoutingStatus,
  SoftConstraint,
  DeclarativeRuleOp,
  ValidationResult,
  ResourceHealthSnapshot,
  QuotaMetricSnapshot,
  ConcurrencyQuotaSnapshot,
  ResourceQuotas,
  ResourceCostModel,
  ResourceLoadSnapshot,
  ResourceSpecs,
  ResourceDescriptor,
  NormalizedResourceDescriptor,
  HardExclusionRule,
  HardExclusionPolicy,
  ExclusionPolicyLayer,
  FallbackPolicy,
  RoutePin,
  RouteRequirements,
  RoutePreferences,
  RouteWorkload,
  RouteBudget,
  HealthPolicy,
  QuotaPolicy,
  RouteRequest,
  EvaluationReason,
  DomainEvaluationResult,
  DomainEvaluator,
  RoutingWeights,
  RoutingProfile,
  HealthRecord,
  HealthFailureInput,
  HealthTrackerOptions,
  HealthTracker,
  DiscoveryQuery,
  DiscoveryContext,
  ResourceSource,
  RegisteredResourceSource,
  DiscoverySourceSummary,
  DiscoverySourceQueryStatus,
  DiscoverySourceError,
  InvalidResourceEntry,
  DiscoveryReport,
  ResourceDiscoveryRegistryOptions,
  ResourceDiscoveryRegistry,
  ProfileRegistry,
  ScoreBreakdown,
  CandidateEvaluation,
  RouteDecision,
  ExecutionAttempt,
  ExecutionContext,
  GravityExecutor,
  ExecuteWithFallbackResult,
  RouteOptions,
  GravityEngineOptions,
  GravityEngine,
} from './types.js';
