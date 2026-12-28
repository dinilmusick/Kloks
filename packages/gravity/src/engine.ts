/**
 * Kloks Gravity Engine — Unified Magni + YangZ Engine
 *
 * Combines the Magni Scorer Engine (Zod-validated schema-driven scoring with
 * 0–1 weights and cutoff-threshold admission) and the YangZ Router Engine
 * (5 routing modes, epsilon/softmax normalization, and 4 fallback behaviours)
 * into a single cohesive engine with clean separation of concerns.
 */

import {
  MagniCutoffSchema,
  createMagniScorer,
  type MagniCandidateInput,
  type MagniCutoffConfig,
  type MagniDefinitionInput,
  type MagniScoreBatchResult,
  type MagniScoredItem,
  type MagniScorer,
  type NormalizedMagniCutoffConfig,
} from './magni.js';
import {
  createYangZRouter,
  type YangZExecuteOverrides,
  type YangZExecuteResult,
  type YangZExecutor,
  type YangZRouter,
  type YangZRouterConfigInput,
  type YangZRouterOptions,
  type YangZSelectionResult,
} from './yangz.js';

export const GRAVITY_ENGINE_VERSION = '1.0.0' as const;

export interface GravityEngineOptions {
  magni?: MagniScorer;
  magniDefinition?: MagniDefinitionInput;
  defaultCutoff?: MagniCutoffConfig | null;
  yangz?: YangZRouter;
  yangzOptions?: YangZRouterOptions;
}

export interface GravityScoreOptions {
  scorer?: MagniScorer;
  definition?: MagniDefinitionInput;
}

export interface GravityScoreManyOptions extends GravityScoreOptions {
  cutoff?: MagniCutoffConfig | null;
}

export interface GravityRouteOptions extends GravityScoreManyOptions {
  routerOptions?: YangZRouterConfigInput;
}

export interface GravityRouteResult<TPayload = Record<string, unknown>> {
  scoring: MagniScoreBatchResult<TPayload>;
  routing: YangZSelectionResult<MagniScoredItem<TPayload>>;
  selected: MagniScoredItem<TPayload> | null;
}

export interface GravityExecuteOptions<TPayload = Record<string, unknown>>
  extends GravityScoreManyOptions {
  routerOptions?: YangZExecuteOverrides<MagniScoredItem<TPayload>>;
}

export interface GravityExecuteResult<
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

export interface GravityEngine {
  readonly version: typeof GRAVITY_ENGINE_VERSION;
  readonly magni: MagniScorer | null;
  readonly yangz: YangZRouter;
  readonly defaultCutoff: NormalizedMagniCutoffConfig | null;
  score<TPayload = Record<string, unknown>>(
    candidate: MagniCandidateInput<TPayload>,
    options?: GravityScoreOptions,
  ): MagniScoredItem<TPayload>;
  scoreMany<TPayload = Record<string, unknown>>(
    candidates: ReadonlyArray<MagniCandidateInput<TPayload>>,
    options?: GravityScoreManyOptions,
  ): MagniScoreBatchResult<TPayload>;
  route<TPayload = Record<string, unknown>>(
    candidates: ReadonlyArray<MagniCandidateInput<TPayload>>,
    options?: GravityRouteOptions,
  ): GravityRouteResult<TPayload>;
  execute<TPayload = Record<string, unknown>, TResult = unknown>(
    candidates: ReadonlyArray<MagniCandidateInput<TPayload>>,
    executor: YangZExecutor<MagniScoredItem<TPayload>, TResult>,
    options?: GravityExecuteOptions<TPayload>,
  ): Promise<GravityExecuteResult<TPayload, TResult>>;
}

/**
 * Create a unified Gravity Engine instance combining Magni scoring,
 * cutoff-threshold admission, and YangZ routing/execution.
 */
export function createGravityEngine(options: GravityEngineOptions = {}): GravityEngine {
  const magni: MagniScorer | null =
    options.magni ?? (options.magniDefinition ? createMagniScorer(options.magniDefinition) : null);
  const yangz = options.yangz ?? createYangZRouter(options.yangzOptions);
  const defaultCutoff: NormalizedMagniCutoffConfig | null = options.defaultCutoff
    ? Object.freeze(MagniCutoffSchema.parse(options.defaultCutoff))
    : null;

  function resolveScorer(scorer?: MagniScorer, definition?: MagniDefinitionInput): MagniScorer {
    if (scorer) return scorer;
    if (definition) return createMagniScorer(definition);
    if (magni) return magni;
    throw new Error(
      'GravityEngine requires a Magni scorer or definition (configure magni/magniDefinition on createGravityEngine or pass scorer/definition).',
    );
  }

  function resolveCutoff(optionsArg?: { cutoff?: MagniCutoffConfig | null }): MagniCutoffConfig | null {
    if (optionsArg && Object.prototype.hasOwnProperty.call(optionsArg, 'cutoff')) {
      return optionsArg.cutoff ?? null;
    }
    return defaultCutoff;
  }

  function score<TPayload = Record<string, unknown>>(
    candidate: MagniCandidateInput<TPayload>,
    scoreOptions: GravityScoreOptions = {},
  ): MagniScoredItem<TPayload> {
    const activeScorer = resolveScorer(scoreOptions.scorer, scoreOptions.definition);
    return activeScorer.score(candidate);
  }

  function scoreMany<TPayload = Record<string, unknown>>(
    candidates: ReadonlyArray<MagniCandidateInput<TPayload>>,
    scoreOptions: GravityScoreManyOptions = {},
  ): MagniScoreBatchResult<TPayload> {
    const activeScorer = resolveScorer(scoreOptions.scorer, scoreOptions.definition);
    return activeScorer.scoreMany(candidates, {
      cutoff: resolveCutoff(scoreOptions),
    });
  }

  function route<TPayload = Record<string, unknown>>(
    candidates: ReadonlyArray<MagniCandidateInput<TPayload>>,
    routeOptions: GravityRouteOptions = {},
  ): GravityRouteResult<TPayload> {
    const scoring = scoreMany(candidates, routeOptions);
    const routing = yangz.select(scoring.admitted, routeOptions.routerOptions);
    return {
      scoring,
      routing,
      selected: routing.selected,
    };
  }

  async function execute<TPayload = Record<string, unknown>, TResult = unknown>(
    candidates: ReadonlyArray<MagniCandidateInput<TPayload>>,
    executor: YangZExecutor<MagniScoredItem<TPayload>, TResult>,
    executeOptions: GravityExecuteOptions<TPayload> = {},
  ): Promise<GravityExecuteResult<TPayload, TResult>> {
    const scoring = scoreMany(candidates, executeOptions);
    const execution = await yangz.execute(
      scoring.admitted,
      executor,
      executeOptions.routerOptions,
    );
    return {
      scoring,
      execution,
      ok: execution.ok,
      selected: execution.selected,
      result: execution.result,
      error: execution.error,
    };
  }

  return {
    version: GRAVITY_ENGINE_VERSION,
    magni,
    yangz,
    defaultCutoff,
    score,
    scoreMany,
    route,
    execute,
  };
}
