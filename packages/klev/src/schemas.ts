import { z } from 'zod';

/**
 * Cutting mode supported by the Klev Engine.
 * - `symmetric`: divides the entity into `fragmentCount` pieces with equal target values of a selector parameter.
 * - `non_symmetric`: progressively measures one or more selector parameters and opens a cleave zone upon reaching thresholds.
 */
export const KlevModeSchema = z.enum(['symmetric', 'non_symmetric']);
export type KlevMode = z.infer<typeof KlevModeSchema>;

/**
 * Multi-parameter submode for `non_symmetric` cutting:
 * - `any`: the cleave zone opens as soon as ANY enabled selector parameter meets its threshold.
 * - `all`: the cleave zone opens only when ALL enabled selector parameters meet their thresholds.
 */
export const KlevMultiParamSubmodeSchema = z.enum(['any', 'all']);
export type KlevMultiParamSubmode = z.infer<typeof KlevMultiParamSubmodeSchema>;

/**
 * Threshold comparison operator for selector parameters.
 */
export const KlevThresholdOperatorSchema = z.enum(['gte', 'gt']);
export type KlevThresholdOperator = z.infer<typeof KlevThresholdOperatorSchema>;

/**
 * Fallback behavior when a cleave zone opens in `non_symmetric` mode but no cleave point rule matches
 * before the overshoot limit is reached.
 */
export const KlevZoneFallbackPolicySchema = z.enum([
  'cut_at_zone_start',
  'cut_at_max_overshoot',
  'defer_to_end',
]);
export type KlevZoneFallbackPolicy = z.infer<typeof KlevZoneFallbackPolicySchema>;

/**
 * Declarative selector parameter specification for `non_symmetric` mode.
 */
export const KlevSelectorParamSpecSchema = z.object({
  id: z.string().min(1),
  metric: z.string().min(1),
  threshold: z.number().positive(),
  operator: KlevThresholdOperatorSchema.default('gte'),
  enabled: z.boolean().default(true),
});
export type KlevSelectorParamSpec = z.input<typeof KlevSelectorParamSpecSchema>;
export type KlevSelectorParamRuntime = z.infer<typeof KlevSelectorParamSpecSchema>;

/**
 * Configuration schema for `symmetric` cutting mode.
 */
export const KlevSymmetricConfigSchema = z.object({
  mode: z.literal('symmetric'),
  fragmentCount: z.number().int().min(1),
  selectorParam: z.string().min(1),
  allowRuleFallback: z.boolean().default(true),
  maxBoundarySearchRatio: z.number().positive().max(2).default(0.5),
});
export type KlevSymmetricConfig = z.input<typeof KlevSymmetricConfigSchema>;

/**
 * Configuration schema for `non_symmetric` cutting mode.
 */
export const KlevNonSymmetricConfigSchema = z.object({
  mode: z.literal('non_symmetric'),
  selectorParams: z.array(KlevSelectorParamSpecSchema).min(1),
  submode: KlevMultiParamSubmodeSchema.default('any'),
  maxZoneOvershootRatio: z.number().nonnegative().default(0.75),
  fallbackPolicy: KlevZoneFallbackPolicySchema.default('defer_to_end'),
});
export type KlevNonSymmetricConfig = z.input<typeof KlevNonSymmetricConfigSchema>;

/**
 * Unified Zod schema for Klev cutting configuration.
 */
export const KlevConfigSchema = z.discriminatedUnion('mode', [
  KlevSymmetricConfigSchema,
  KlevNonSymmetricConfigSchema,
]);
export type KlevConfig = z.input<typeof KlevConfigSchema>;
export type KlevNormalizedConfig = z.infer<typeof KlevConfigSchema>;

/**
 * Validation result returned by Klev schema validators.
 * Prefixed to avoid symbol collisions at the root Kloks export surface.
 */
export interface KlevValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * A candidate cleave position discovered on an entity by its adapter or candidate provider.
 */
export interface KlevCandidatePoint<TMeta = Record<string, unknown>> {
  position: number;
  tags: readonly string[];
  label?: string;
  metadata?: TMeta;
}

/**
 * Entity-specific synchronous cleave operation that cuts `[start, end)` from an entity
 * into a discrete fragment (e.g. slicing a `Uint8Array` binary blob, partitioning a list,
 * extracting an audio/video segment, or slicing text/code).
 */
export type KlevCleaveOperation<TEntity, TFragment = TEntity> = (
  entity: TEntity,
  start: number,
  end: number,
) => TFragment;

/**
 * Entity-specific async cleave operation for I/O-, stream-, or transcoder-backed entities
 * (e.g. ffmpeg MP3/MP4 cutting, WebCodecs frame extraction, remote byte-range reads).
 */
export type KlevAsyncCleaveOperation<TEntity, TFragment = TEntity> = (
  entity: TEntity,
  start: number,
  end: number,
) => TFragment | Promise<TFragment>;

/**
 * Context passed to a cleave point selector rule when evaluating whether a candidate position
 * is a safe semantic or structural cut point.
 */
export interface KlevCleaveRuleContext<TEntity, TMeta = Record<string, unknown>> {
  entity: TEntity;
  fragmentStart: number;
  cleaveZoneStart: number;
  candidate: KlevCandidatePoint<TMeta>;
  entityLength: number;
  fragmentIndex: number;
  measurements: Readonly<Record<string, number>>;
  activeSubmode: KlevMultiParamSubmode | null;
}

/**
 * A cleave point selector rule that constrains where an actual cleave point may be placed
 * once a cleave zone begins (or when snapping symmetric boundaries) so the entity is never distorted.
 */
export interface KlevCleavePointRule<TEntity, TMeta = Record<string, unknown>> {
  id: string;
  description?: string;
  priority?: number;
  test: (context: KlevCleaveRuleContext<TEntity, TMeta>) => boolean;
}

/**
 * Async-capable cleave point selector rule for `engine.cleaveAsync(...)`.
 */
export interface KlevAsyncCleavePointRule<TEntity, TMeta = Record<string, unknown>> {
  id: string;
  description?: string;
  priority?: number;
  test: (context: KlevCleaveRuleContext<TEntity, TMeta>) => boolean | Promise<boolean>;
}

/**
 * Entity-specific measurement function for a selector parameter over range `[start, end)`.
 */
export type KlevMetricMeasurer<TEntity> = (
  entity: TEntity,
  start: number,
  end: number,
) => number;

/**
 * Async-capable measurement function for `engine.cleaveAsync(...)`.
 */
export type KlevAsyncMetricMeasurer<TEntity> = (
  entity: TEntity,
  start: number,
  end: number,
) => number | Promise<number>;

/**
 * Async-capable candidate point provider for `engine.cleaveAsync(...)`.
 */
export type KlevAsyncCandidatePointsProvider<TEntity, TMeta = Record<string, unknown>> = (
  entity: TEntity,
) => readonly KlevCandidatePoint<TMeta>[] | Promise<readonly KlevCandidatePoint<TMeta>[]>;

/**
 * Adapter defining how a specific entity type is measured, inspected for candidate cleave points,
 * and cleaved into discrete fragments.
 */
export interface KlevAdapter<
  TEntity,
  TFragment = TEntity,
  TMeta = Record<string, unknown>,
> {
  id: string;
  getLength: (entity: TEntity) => number;
  cleave: KlevCleaveOperation<TEntity, TFragment>;
  getCandidatePoints: (entity: TEntity) => readonly KlevCandidatePoint<TMeta>[];
  measurers: Readonly<Record<string, KlevMetricMeasurer<TEntity>>>;
  defaultRules?: readonly KlevCleavePointRule<TEntity, TMeta>[];
}

/**
 * Mutable procedural state carried across a `non_symmetric` cleaving run,
 * enabling dynamic submode/threshold/rule transitions.
 */
export interface KlevProceduralState<TEntity, TMeta = Record<string, unknown>> {
  submode: KlevMultiParamSubmode;
  selectorParams: KlevSelectorParamRuntime[];
  cleavePointRules: KlevCleavePointRule<TEntity, TMeta>[];
  metadata: Record<string, unknown>;
}

/**
 * Context passed to procedural transition hooks during `non_symmetric` scanning.
 */
export interface KlevProceduralTransitionContext<
  TEntity,
  TMeta = Record<string, unknown>,
> {
  entity: TEntity;
  position: number;
  fragmentStart: number;
  fragmentIndex: number;
  measurements: Readonly<Record<string, number>>;
  triggeredParamIds: readonly string[];
  state: Readonly<KlevProceduralState<TEntity, TMeta>>;
}

/**
 * Procedural cutting transition rule: when `when(ctx)` returns true (e.g. a selector parameter
 * crosses a threshold or a fragment milestone is reached), `apply(ctx)` mutates the active
 * submode, selector parameters, cleave point rules, or metadata.
 */
export interface KlevProceduralTransition<
  TEntity,
  TMeta = Record<string, unknown>,
> {
  id: string;
  description?: string;
  once?: boolean;
  when: (context: KlevProceduralTransitionContext<TEntity, TMeta>) => boolean;
  apply: (
    context: KlevProceduralTransitionContext<TEntity, TMeta>,
  ) => Partial<KlevProceduralState<TEntity, TMeta>> | void;
}

/**
 * Record of a procedural transition fired during cleaving.
 */
export interface KlevTransitionEvent {
  transitionId: string;
  fragmentIndex: number;
  position: number;
  previousSubmode: KlevMultiParamSubmode;
  nextSubmode: KlevMultiParamSubmode;
}

/**
 * A single cleaved fragment produced by the Klev Engine.
 */
export interface KlevFragment<TFragment, TMeta = Record<string, unknown>> {
  index: number;
  start: number;
  end: number;
  value: TFragment;
  measurements: Record<string, number>;
  cleaveZoneStart: number | null;
  cleavePointRuleId: string | null;
  triggeredParamIds: string[];
  activeSubmode: KlevMultiParamSubmode | null;
  candidateMetadata?: TMeta;
}

/**
 * Result returned by `klevEngine.cleave(...)` and `klevEngine.cleaveAsync(...)`.
 */
export interface KlevResult<TFragment, TMeta = Record<string, unknown>> {
  mode: KlevMode;
  adapterId: string;
  fragments: KlevFragment<TFragment, TMeta>[];
  totalLength: number;
  totalMeasurements: Record<string, number>;
  transitionsApplied: KlevTransitionEvent[];
}

/**
 * Adapter-backed options for `createKlevEngine`.
 * Supports optionally overriding the adapter's `cleave` function directly.
 */
export interface KlevAdapterEngineOptions<
  TEntity,
  TFragment = TEntity,
  TMeta = Record<string, unknown>,
> {
  adapter: KlevAdapter<TEntity, TFragment, TMeta>;
  cleave?: KlevCleaveOperation<TEntity, TFragment>;
  cleavePointRules?: readonly KlevCleavePointRule<TEntity, TMeta>[];
  transitions?: readonly KlevProceduralTransition<TEntity, TMeta>[];
  extraMeasurers?: Readonly<Record<string, KlevMetricMeasurer<TEntity>>>;
}

/**
 * Direct entity-agnostic options for `createKlevEngine` — pass your own entity-specific
 * `cleave` function, `getLength`, and `measurers` directly without wrapping an adapter.
 */
export interface KlevDirectEngineOptions<
  TEntity,
  TFragment = TEntity,
  TMeta = Record<string, unknown>,
> {
  adapter?: undefined;
  /**
   * Optional identifier for this entity type (defaults to `'klev:custom'`).
   */
  entityType?: string;
  /**
   * Returns the total addressable span of the entity (bytes, items, frames, characters, ticks, etc.).
   */
  getLength: (entity: TEntity) => number;
  /**
   * Entity-specific cleave operation that cuts `[start, end)` into a fragment.
   */
  cleave: KlevCleaveOperation<TEntity, TFragment>;
  /**
   * Selector parameter measurers for this entity type.
   */
  measurers: Readonly<Record<string, KlevMetricMeasurer<TEntity>>>;
  /**
   * Optional candidate cleave point discovery function. When omitted, Klev generates
   * evenly-spaced default candidate positions across the entity span.
   */
  getCandidatePoints?: (entity: TEntity) => readonly KlevCandidatePoint<TMeta>[];
  cleavePointRules?: readonly KlevCleavePointRule<TEntity, TMeta>[];
  transitions?: readonly KlevProceduralTransition<TEntity, TMeta>[];
  extraMeasurers?: Readonly<Record<string, KlevMetricMeasurer<TEntity>>>;
}

/**
 * Options passed to `createKlevEngine`.
 * Accepts either a reusable `KlevAdapter` or a direct entity-specific `cleave` definition.
 */
export type KlevEngineOptions<
  TEntity,
  TFragment = TEntity,
  TMeta = Record<string, unknown>,
> =
  | KlevAdapterEngineOptions<TEntity, TFragment, TMeta>
  | KlevDirectEngineOptions<TEntity, TFragment, TMeta>;

/**
 * Per-call overrides for `klevEngine.cleave(entity, config, options?)`.
 * Allows supplying or overriding the entity-specific `cleave` function per invocation.
 */
export interface KlevRunOptions<
  TEntity,
  TFragment = TEntity,
  TMeta = Record<string, unknown>,
> {
  cleave?: KlevCleaveOperation<TEntity, TFragment>;
  getCandidatePoints?: (entity: TEntity) => readonly KlevCandidatePoint<TMeta>[];
  cleavePointRules?: readonly KlevCleavePointRule<TEntity, TMeta>[];
  transitions?: readonly KlevProceduralTransition<TEntity, TMeta>[];
  extraMeasurers?: Readonly<Record<string, KlevMetricMeasurer<TEntity>>>;
}

/**
 * Per-call overrides for `klevEngine.cleaveAsync(entity, config, options?)`.
 * Supports async `cleave` operations (e.g. ffmpeg/WebCodecs/stream cutters),
 * async measurers, async candidate discovery, and async cleave point rules.
 */
export interface KlevAsyncRunOptions<
  TEntity,
  TFragment = TEntity,
  TMeta = Record<string, unknown>,
> {
  cleave?: KlevAsyncCleaveOperation<TEntity, TFragment>;
  getCandidatePoints?: KlevAsyncCandidatePointsProvider<TEntity, TMeta>;
  cleavePointRules?: readonly KlevAsyncCleavePointRule<TEntity, TMeta>[];
  transitions?: readonly KlevProceduralTransition<TEntity, TMeta>[];
  extraMeasurers?: Readonly<Record<string, KlevAsyncMetricMeasurer<TEntity>>>;
}

/**
 * Validates a Klev configuration against `KlevConfigSchema`.
 */
export function validateKlevConfig(config: unknown): KlevValidationResult {
  const parsed = KlevConfigSchema.safeParse(config);
  if (parsed.success) {
    return { valid: true, errors: [] };
  }
  return {
    valid: false,
    errors: parsed.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      return `${path}${issue.message}`;
    }),
  };
}
