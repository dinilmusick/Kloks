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
 * Zod schema validating the runtime shape of a candidate cleave point.
 */
export const KlevCandidatePointSchema = z.object({
  position: z.number().finite().nonnegative(),
  tags: z.array(z.string()).readonly(),
  label: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
});

/**
 * Zod schema validating the runtime structure of `createKlevEngine` options.
 */
export const KlevEngineOptionsSchema = z.object({
  entityType: z.string().min(1).optional(),
  getLength: z.function(),
  cleave: z.function(),
  measurers: z.record(z.string().min(1), z.function()),
  getCandidatePoints: z.function().optional(),
  cleavePointRules: z
    .array(
      z.object({
        id: z.string().min(1),
        description: z.string().optional(),
        priority: z.number().finite().optional(),
        test: z.function(),
      }),
    )
    .optional(),
  transitions: z
    .array(
      z.object({
        id: z.string().min(1),
        description: z.string().optional(),
        once: z.boolean().optional(),
        when: z.function(),
        apply: z.function(),
      }),
    )
    .optional(),
});

/**
 * Validation result returned by Klev schema validators.
 * Prefixed to avoid symbol collisions at the root Kloks export surface.
 */
export interface KlevValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * A candidate cleave position supplied by the user's `getCandidatePoints` function
 * (or generated automatically across the entity span when omitted).
 */
export interface KlevCandidatePoint<TMeta = Record<string, unknown>> {
  position: number;
  tags: readonly string[];
  label?: string;
  metadata?: TMeta;
}

/**
 * User-supplied synchronous cleave operation that cuts `[start, end)` from an entity
 * into a discrete fragment.
 */
export type KlevCleaveOperation<TEntity, TFragment = TEntity> = (
  entity: TEntity,
  start: number,
  end: number,
) => TFragment;

/**
 * User-supplied async cleave operation for I/O-, stream-, or external-tool-backed entities.
 */
export type KlevAsyncCleaveOperation<TEntity, TFragment = TEntity> = (
  entity: TEntity,
  start: number,
  end: number,
) => TFragment | Promise<TFragment>;

/**
 * Context passed to a cleave point selector rule when evaluating whether a candidate position
 * is a safe cut point.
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
 * A user-supplied cleave point selector rule that constrains where an actual cleave point may
 * be placed once a cleave zone begins (or when snapping symmetric boundaries) so the entity
 * is never degraded or corrupted.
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
 * User-supplied measurement function for a selector parameter over range `[start, end)`.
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
 * Mutable procedural state carried across a `non_symmetric` cleaving run,
 * enabling dynamic submode, threshold, and rule transitions.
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
 * Procedural cutting transition rule: when `when(ctx)` returns true, `apply(ctx)` updates
 * the active submode, selector parameters, cleave point rules, or metadata.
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
  entityType: string;
  fragments: KlevFragment<TFragment, TMeta>[];
  totalLength: number;
  totalMeasurements: Record<string, number>;
  transitionsApplied: KlevTransitionEvent[];
}

/**
 * Entity-agnostic options passed to `createKlevEngine`.
 * The caller supplies the entity-specific `getLength`, `cleave` function, `measurers`,
 * optional `getCandidatePoints`, `cleavePointRules`, and procedural `transitions`.
 */
export interface KlevEngineOptions<
  TEntity,
  TFragment = TEntity,
  TMeta = Record<string, unknown>,
> {
  /**
   * Optional label identifying the entity domain (defaults to `'custom'`).
   */
  entityType?: string;
  /**
   * Returns the total addressable span of the entity (bytes, items, frames, characters, ticks, etc.).
   */
  getLength: (entity: TEntity) => number;
  /**
   * User-supplied entity-specific cleave operation that cuts `[start, end)` into a fragment.
   */
  cleave: KlevCleaveOperation<TEntity, TFragment>;
  /**
   * User-supplied selector parameter measurers over range `[start, end)`.
   */
  measurers: Readonly<Record<string, KlevMetricMeasurer<TEntity>>>;
  /**
   * Optional candidate cleave point discovery function. When omitted, Klev generates
   * evenly-spaced default candidate positions across the entity span.
   */
  getCandidatePoints?: (entity: TEntity) => readonly KlevCandidatePoint<TMeta>[];
  cleavePointRules?: readonly KlevCleavePointRule<TEntity, TMeta>[];
  transitions?: readonly KlevProceduralTransition<TEntity, TMeta>[];
}

/**
 * Per-call overrides for `klevEngine.cleave(entity, config, options?)`.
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

/**
 * Validates `createKlevEngine` options against `KlevEngineOptionsSchema`.
 */
export function validateKlevEngineOptions(options: unknown): KlevValidationResult {
  const parsed = KlevEngineOptionsSchema.safeParse(options);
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
