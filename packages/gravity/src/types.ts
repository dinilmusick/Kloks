/**
 * Kloks Gravity Engine — Core Type Definitions (gravity.v1)
 *
 * Provider-independent routing types across five resource domains:
 *   compute | ai_inference | intelligence | hosting | storage
 * plus integrated Magni Scorer Engine and YangZ Router Engine types.
 */

import type {
  MagniCandidateInput,
  MagniCutoffConfig,
  MagniDefinitionInput,
  MagniScoreBatchResult,
  MagniScoredItem,
  MagniScorer,
} from './magni.js';
import type {
  YangZExecuteOverrides,
  YangZExecuteResult,
  YangZExecutor,
  YangZRouter,
  YangZRouterConfigInput,
  YangZRouterOptions,
  YangZSelectionResult,
} from './yangz.js';

export type GravityDomain =
  | 'compute'
  | 'ai_inference'
  | 'intelligence'
  | 'hosting'
  | 'storage';

export type HealthState =
  | 'healthy'
  | 'degraded'
  | 'rate_limited'
  | 'circuit_open'
  | 'unhealthy'
  | 'unknown';

export type CostTier =
  | 'free'
  | 'included'
  | 'low'
  | 'standard'
  | 'premium'
  | 'scarce';

export type FallbackStrategy =
  | 'fail_closed'
  | 'ordered_ranked'
  | 'degraded_allowed'
  | 'relax_soft_constraints'
  | 'cross_tier';

export type RoutingStatus =
  | 'routed'
  | 'fallback_routed'
  | 'no_eligible_resource'
  | 'invalid_request';

export type SoftConstraint =
  | 'preferred_regions'
  | 'preferred_tags'
  | 'preferred_providers'
  | 'quota_reserve_ratio'
  | 'max_latency_ms';

export type DeclarativeRuleOp =
  | 'eq'
  | 'neq'
  | 'in'
  | 'not_in'
  | 'contains'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'exists';

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

export interface ResourceHealthSnapshot {
  state?: HealthState;
  latencyMs?: number | null;
  errorRate?: number;
  cooldownUntil?: string | number | null;
  updatedAt?: string | number | null;
  consecutiveFailures?: number;
  lastFailureCode?: string | number | null;
  lastFailureReason?: string | null;
}

export interface QuotaMetricSnapshot {
  limit?: number | null;
  used?: number;
  remaining?: number | null;
  resetAt?: string | number | null;
  updatedAt?: string | number | null;
}

export interface ConcurrencyQuotaSnapshot {
  limit?: number;
  active?: number;
}

export interface ResourceQuotas {
  concurrency?: ConcurrencyQuotaSnapshot;
  updatedAt?: string | number | null;
  metrics?: Record<string, QuotaMetricSnapshot>;
  [metricName: string]: unknown;
}

export interface ResourceCostModel {
  tier?: CostTier;
  currency?: string;
  fixedPerCall?: number;
  perUnit?: number;
  perInputUnit?: number;
  perOutputUnit?: number;
  perGbMonth?: number;
  perHour?: number;
  freeTierRemaining?: number;
}

export interface ResourceLoadSnapshot {
  active?: number;
  recentDispatches?: number;
}

export interface ResourceSpecs {
  // Compute
  platform?: string;
  platforms?: string[];
  arch?: string;
  architectures?: string[];
  cpuCores?: number;
  memoryGb?: number;
  diskGb?: number;
  gpu?: boolean | string;
  ephemeral?: boolean;

  // AI Inference
  contextWindow?: number;
  modalities?: string[];
  streaming?: boolean;
  toolCalling?: boolean;
  structuredOutput?: boolean;
  tokensPerSecond?: number;

  // Intelligence
  intelligenceScore?: number;
  dimensions?: Record<string, number>;

  // Hosting
  runtime?: string;
  runtimes?: string[];
  customDomain?: boolean;
  tls?: boolean;
  websocket?: boolean;
  uptimeSla?: number;
  coldStartMs?: number;

  // Storage
  storageKind?: string;
  storageKinds?: string[];
  availableCapacityGb?: number;
  durabilityNines?: number;
  encryptionAtRest?: boolean;
  replicationFactor?: number;

  [key: string]: unknown;
}

export interface ResourceDescriptor {
  id: string;
  domain: GravityDomain;
  provider: string;
  account?: string | null;
  name?: string;
  enabled?: boolean;
  region?: string | null;
  regions?: string[];
  dataResidency?: string[];
  privacyBoundary?: string;
  capabilities?: string[];
  tags?: string[];
  tier?: CostTier;
  priority?: number;
  preference?: number;
  specs?: ResourceSpecs;
  health?: ResourceHealthSnapshot;
  quotas?: ResourceQuotas;
  cost?: ResourceCostModel;
  load?: ResourceLoadSnapshot;
  metadata?: Record<string, unknown>;
  discoveredAt?: string | number | null;
  sourceId?: string | null;
}

export interface NormalizedResourceDescriptor {
  id: string;
  domain: GravityDomain;
  provider: string;
  account: string | null;
  name: string;
  enabled: boolean;
  region: string | null;
  regions: string[];
  dataResidency: string[];
  privacyBoundary: string;
  capabilities: string[];
  tags: string[];
  tier: CostTier;
  priority: number;
  preference?: number;
  specs: ResourceSpecs;
  health: ResourceHealthSnapshot;
  quotas: ResourceQuotas;
  cost: ResourceCostModel;
  load: ResourceLoadSnapshot;
  metadata: Record<string, unknown>;
  discoveredAt: number | null;
  sourceId: string | null;
}

export interface HardExclusionRule {
  id: string;
  code?: string;
  reason?: string;
  field?: string;
  op?: DeclarativeRuleOp;
  value?: unknown;
  predicate?: (resource: NormalizedResourceDescriptor, request: RouteRequest) => boolean;
}

export interface HardExclusionPolicy {
  excludedResourceIds?: string[];
  excludedProviders?: string[];
  excludedAccounts?: string[];
  excludedRegions?: string[];
  excludedTags?: string[];
  excludedCapabilities?: string[];
  excludedTiers?: CostTier[];
  allowedProviders?: string[];
  allowedAccounts?: string[];
  allowedRegions?: string[];
  allowedTiers?: CostTier[];
  requiredDataResidency?: string[];
  forbiddenPrivacyBoundaries?: string[];
  rules?: HardExclusionRule[];
}

export interface ExclusionPolicyLayer {
  source?: string;
  policy?: HardExclusionPolicy | null;
}

export interface FallbackPolicy {
  strategy?: FallbackStrategy;
  strategies?: FallbackStrategy[];
  maxAttempts?: number;
  maxFallbacks?: number;
  allowUnknownInFallback?: boolean;
  bypassHardExclusions?: false;
}

export interface RoutePin {
  resourceId?: string;
  provider?: string;
  account?: string;
}

export interface RouteRequirements {
  capabilities?: string[];
  regions?: string[];
  maxLatencyMs?: number;
  strictLatencySla?: boolean;

  // Compute
  platform?: string;
  arch?: string;
  minCpuCores?: number;
  minMemoryGb?: number;
  minDiskGb?: number;
  gpuRequired?: boolean;
  ephemeral?: boolean;

  // AI Inference
  minContextWindow?: number;
  modalities?: string[];
  requiresStreaming?: boolean;
  requiresToolCalling?: boolean;
  requiresStructuredOutput?: boolean;

  // Intelligence
  minimumIntelligence?: number;
  tolerance?: number;
  minDimensions?: Record<string, number>;
  domainTags?: string[];

  // Hosting
  runtime?: string;
  requiresCustomDomain?: boolean;
  requiresTls?: boolean;
  requiresWebsocket?: boolean;
  minUptimeSla?: number;

  // Storage
  storageKind?: string;
  minCapacityGb?: number;
  minDurabilityNines?: number;
  requiresEncryptionAtRest?: boolean;
  requiresReplication?: boolean;

  [key: string]: unknown;
}

export interface RoutePreferences {
  providers?: string[];
  regions?: string[];
  tags?: string[];
}

export interface RouteWorkload {
  units?: number;
  inputUnits?: number;
  outputUnits?: number;
  storageGb?: number;
  durationHours?: number;
  concurrency?: number;
  quotaDemand?: Record<string, number>;
}

export interface RouteBudget {
  requireFreeTier?: boolean;
  maxEstimatedCost?: number;
}

export interface HealthPolicy {
  allowDegraded?: boolean;
  allowUnknown?: boolean;
  maxStalenessMs?: number;
  failClosedOnStaleHealth?: boolean;
  maxErrorRate?: number;
  targetLatencyMs?: number;
}

export interface QuotaPolicy {
  reserveRatio?: number;
  defaultReserveRatio?: number;
  maxStalenessMs?: number;
  failClosedOnStale?: boolean;
}

export interface RouteRequest {
  domain: GravityDomain;
  profileId?: string;
  candidates?: ResourceDescriptor[];
  requirements?: RouteRequirements;
  preferences?: RoutePreferences;
  workload?: RouteWorkload;
  budget?: RouteBudget;
  exclusions?: HardExclusionPolicy;
  fallback?: FallbackPolicy;
  pin?: RoutePin | null;
  healthPolicy?: HealthPolicy;
  quotaPolicy?: QuotaPolicy;
  refreshDiscovery?: boolean;
}

export interface EvaluationReason {
  code: string;
  reason: string;
  hard: boolean;
  source?: string;
  ruleId?: string;
  softConstraint?: SoftConstraint;
}

export interface DomainEvaluationResult {
  eligible: boolean;
  hardBlocked: boolean;
  qualityScore: number;
  reasons: EvaluationReason[];
}

export type DomainEvaluator = (
  resource: NormalizedResourceDescriptor,
  request: RouteRequest,
) => DomainEvaluationResult;

export interface RoutingWeights {
  health?: number;
  quota?: number;
  cost?: number;
  tier?: number;
  quality?: number;
  latency?: number;
  preference?: number;
  spread?: number;
  [key: string]: number | undefined;
}

export interface RoutingProfile {
  id: string;
  domain: GravityDomain;
  version?: string;
  description?: string;
  weights: RoutingWeights;
  healthPolicy?: HealthPolicy;
  quotaPolicy?: QuotaPolicy;
  hardExclusions?: HardExclusionPolicy | null;
  defaultFallback?: FallbackPolicy;
  evaluateDomain?: DomainEvaluator;
}

export interface HealthRecord {
  resourceId: string;
  state: HealthState;
  consecutiveFailures: number;
  totalCalls: number;
  totalFailures: number;
  errorRate: number;
  latencyMs: number | null;
  cooldownUntil: number | null;
  lastFailureCode: string | number | null;
  lastFailureReason: string | null;
  updatedAt: number;
}

export interface HealthFailureInput {
  statusCode?: number | null;
  authFailed?: boolean;
  rateLimited?: boolean;
  retryAfterSeconds?: number;
  code?: string;
  reason?: string;
  message?: string;
  retryable?: boolean;
}

export interface HealthTrackerOptions {
  clock?: () => number;
  circuitFailureThreshold?: number;
  baseCooldownMs?: number;
  maxCooldownMs?: number;
  defaultRateLimitCooldownMs?: number;
}

export interface HealthTracker {
  recordSuccess(resourceId: string, opts?: { latencyMs?: number | null }): HealthRecord;
  recordFailure(resourceId: string, failure?: HealthFailureInput): HealthRecord;
  getState(resourceId: string): HealthRecord | null;
  reset(resourceId?: string): void;
  snapshot(): Record<string, HealthRecord>;
}

export interface DiscoveryQuery {
  domain?: GravityDomain | null;
  inlineCandidates?: ResourceDescriptor[];
  refresh?: boolean;
  cacheKey?: string;
  [key: string]: unknown;
}

export interface DiscoveryContext {
  now?: number;
  bypassCache?: boolean;
  [key: string]: unknown;
}

export interface ResourceSource {
  id: string;
  domains?: Array<GravityDomain | '*'>;
  priority?: number;
  timeoutMs?: number;
  discover: (
    query: DiscoveryQuery,
    context: DiscoveryContext,
  ) => ResourceDescriptor[] | Promise<ResourceDescriptor[]>;
}

export interface RegisteredResourceSource {
  readonly id: string;
  readonly domains: ReadonlyArray<GravityDomain | '*'>;
  readonly priority: number;
  readonly timeoutMs: number;
  readonly discover: ResourceSource['discover'];
}

export interface DiscoverySourceSummary {
  id: string;
  domains: ReadonlyArray<GravityDomain | '*'>;
  priority: number;
  timeoutMs: number;
}

export interface DiscoverySourceQueryStatus {
  id: string;
  status: 'ok' | 'error';
  count?: number;
  durationMs?: number;
  code?: string;
  error?: string;
}

export interface DiscoverySourceError {
  sourceId: string;
  code: string;
  message: string;
}

export interface InvalidResourceEntry {
  sourceId: string;
  id: string | null;
  errors: string[];
}

export interface DiscoveryReport {
  discoveredAt: string;
  domain: GravityDomain | null;
  cacheHit: boolean;
  totalDiscovered: number;
  resources: NormalizedResourceDescriptor[];
  invalidResources: InvalidResourceEntry[];
  sourcesQueried: DiscoverySourceQueryStatus[];
  sourceErrors: DiscoverySourceError[];
}

export interface ResourceDiscoveryRegistryOptions {
  clock?: () => number;
  sources?: ResourceSource[];
  defaultTimeoutMs?: number;
  cacheTtlMs?: number;
}

export interface ResourceDiscoveryRegistry {
  registerSource(source: ResourceSource): RegisteredResourceSource;
  unregisterSource(sourceId: string): boolean;
  listSources(): DiscoverySourceSummary[];
  clearCache(): void;
  discover(query?: DiscoveryQuery, context?: DiscoveryContext): Promise<DiscoveryReport>;
}

export interface ProfileRegistry {
  register(profile: RoutingProfile, options?: { setAsDomainDefault?: boolean }): Readonly<RoutingProfile>;
  extend(
    baseProfileId: string,
    overrides?: Partial<RoutingProfile>,
    options?: { setAsDomainDefault?: boolean },
  ): Readonly<RoutingProfile>;
  get(profileId: string): Readonly<RoutingProfile> | null;
  getDefaultForDomain(domain: GravityDomain): Readonly<RoutingProfile> | null;
  list(domain?: GravityDomain | null): Array<Readonly<RoutingProfile>>;
}

export interface ScoreBreakdown {
  health: number;
  quota: number;
  cost: number;
  tier: number;
  quality: number;
  latency: number;
  preference: number;
  spread: number;
  [key: string]: number;
}

export interface CandidateEvaluation {
  resource: NormalizedResourceDescriptor;
  eligible: boolean;
  hardExcluded: boolean;
  gravityScore: number;
  scoreBreakdown: ScoreBreakdown;
  health: {
    effectiveState: HealthState;
    errorRate: number;
    latencyMs: number | null;
  };
  cost: {
    estimatedCost: number;
    currency: string;
    tier: CostTier;
    tierRank: number;
  };
  reasons: EvaluationReason[];
}

export interface RouteDecision {
  contractVersion: 'gravity.v1';
  status: RoutingStatus;
  domain: GravityDomain | null;
  profileId: string | null;
  routedAt: string;
  selected: CandidateEvaluation | null;
  rankedCandidates: CandidateEvaluation[];
  excludedCandidates: CandidateEvaluation[];
  fallback: {
    applied: boolean;
    stage: FallbackStrategy | null;
    relaxedConstraints: SoftConstraint[];
    strategiesEvaluated: FallbackStrategy[];
  };
  discovery: {
    totalDiscovered: number;
    invalidCount: number;
    sourceErrors: DiscoverySourceError[];
    cacheHit: boolean;
  };
  errors: string[];
}

export interface ExecutionAttempt {
  attempt: number;
  resourceId: string;
  provider: string;
  ok: boolean;
  latencyMs: number;
  statusCode?: number | null;
  retryable?: boolean;
  error?: string;
}

export interface ExecutionContext {
  attempt: number;
  maxAttempts: number;
  candidate: CandidateEvaluation;
  decision: RouteDecision;
}

export type GravityExecutor<TResult = unknown> = (
  resource: NormalizedResourceDescriptor,
  context: ExecutionContext,
) => TResult | Promise<TResult>;

export interface ExecuteWithFallbackResult<TResult = unknown> {
  contractVersion: 'gravity.v1';
  ok: boolean;
  status: RoutingStatus;
  selected: CandidateEvaluation | null;
  result: TResult | null;
  attempts: ExecutionAttempt[];
  decision: RouteDecision;
  error: string | null;
}

export interface RouteOptions {
  refreshDiscovery?: boolean;
  bypassCache?: boolean;
}

export interface GravityScoreAndRouteOptions {
  scorer?: MagniScorer;
  definition?: MagniDefinitionInput;
  cutoff?: MagniCutoffConfig | null;
  routerOptions?: YangZRouterConfigInput;
}

export interface GravityScoreAndRouteResult<TPayload = Record<string, unknown>> {
  scoring: MagniScoreBatchResult<TPayload>;
  routing: YangZSelectionResult<MagniScoredItem<TPayload>>;
  selected: MagniScoredItem<TPayload> | null;
}

export interface GravityScoreAndExecuteOptions<TPayload = Record<string, unknown>> {
  scorer?: MagniScorer;
  definition?: MagniDefinitionInput;
  cutoff?: MagniCutoffConfig | null;
  routerOptions?: YangZExecuteOverrides<MagniScoredItem<TPayload>>;
}

export interface GravityScoreAndExecuteResult<
  TPayload = Record<string, unknown>,
  TResult = unknown,
> {
  scoring: MagniScoreBatchResult<TPayload>;
  execution: YangZExecuteResult<MagniScoredItem<TPayload>, TResult>;
  ok: boolean;
  selected: MagniScoredItem<TPayload> | null;
  result: TResult | null;
  error: string | null;
}

export interface GravityEngineOptions {
  clock?: () => number;
  sources?: ResourceSource[];
  discovery?: ResourceDiscoveryRegistry;
  discoveryTimeoutMs?: number;
  discoveryCacheTtlMs?: number;
  profiles?: ProfileRegistry;
  customProfiles?: RoutingProfile[];
  healthTracker?: HealthTracker;
  healthTrackerOptions?: HealthTrackerOptions;
  globalHardExclusions?: HardExclusionPolicy;
  defaultFallbackPolicy?: FallbackPolicy;
  magni?: MagniScorer;
  magniDefinition?: MagniDefinitionInput;
  yangz?: YangZRouter;
  yangzOptions?: YangZRouterOptions;
}

export interface GravityEngine {
  readonly contractVersion: 'gravity.v1';
  readonly discovery: ResourceDiscoveryRegistry;
  readonly profiles: ProfileRegistry;
  readonly healthTracker: HealthTracker;
  readonly magni: MagniScorer | null;
  readonly yangz: YangZRouter;
  route(request: RouteRequest, options?: RouteOptions): Promise<RouteDecision>;
  executeWithFallback<TResult = unknown>(
    request: RouteRequest,
    executor: GravityExecutor<TResult>,
    options?: RouteOptions,
  ): Promise<ExecuteWithFallbackResult<TResult>>;
  scoreAndRoute<TPayload = Record<string, unknown>>(
    candidates: ReadonlyArray<MagniCandidateInput<TPayload>>,
    options?: GravityScoreAndRouteOptions,
  ): GravityScoreAndRouteResult<TPayload>;
  scoreAndExecute<TPayload = Record<string, unknown>, TResult = unknown>(
    candidates: ReadonlyArray<MagniCandidateInput<TPayload>>,
    executor: YangZExecutor<MagniScoredItem<TPayload>, TResult>,
    options?: GravityScoreAndExecuteOptions<TPayload>,
  ): Promise<GravityScoreAndExecuteResult<TPayload, TResult>>;
}
