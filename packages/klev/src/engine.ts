import { runNonSymmetricAsync, runSymmetricAsync } from './engine-async.js';
import {
  KlevConfigSchema,
  type KlevAdapter,
  type KlevAsyncCandidatePointsProvider,
  type KlevAsyncCleaveOperation,
  type KlevAsyncCleavePointRule,
  type KlevAsyncMetricMeasurer,
  type KlevAsyncRunOptions,
  type KlevCandidatePoint,
  type KlevCleaveOperation,
  type KlevCleavePointRule,
  type KlevCleaveRuleContext,
  type KlevConfig,
  type KlevEngineOptions,
  type KlevFragment,
  type KlevMetricMeasurer,
  type KlevMultiParamSubmode,
  type KlevNormalizedConfig,
  type KlevProceduralState,
  type KlevProceduralTransition,
  type KlevResult,
  type KlevRunOptions,
  type KlevSelectorParamRuntime,
  type KlevTransitionEvent,
  type KlevValidationResult,
  validateKlevConfig,
} from './schemas.js';

export interface KlevEngine<
  TEntity,
  TFragment = TEntity,
  TMeta = Record<string, unknown>,
> {
  readonly adapter: KlevAdapter<TEntity, TFragment, TMeta>;
  validateConfig(config: unknown): KlevValidationResult;
  cleave<TOut = TFragment>(
    entity: TEntity,
    config: KlevConfig,
    options?: KlevRunOptions<TEntity, TOut, TMeta>,
  ): KlevResult<TOut, TMeta>;
  cleaveAsync<TOut = TFragment>(
    entity: TEntity,
    config: KlevConfig,
    options?: KlevAsyncRunOptions<TEntity, TOut, TMeta>,
  ): Promise<KlevResult<TOut, TMeta>>;
}

const MAX_DEFAULT_CANDIDATE_PROBES = 2048;

function generateDefaultCandidatePoints<TMeta>(
  totalLength: number,
): KlevCandidatePoint<TMeta>[] {
  if (totalLength <= 1) {
    return [];
  }
  const points: KlevCandidatePoint<TMeta>[] = [];
  if (totalLength <= MAX_DEFAULT_CANDIDATE_PROBES + 1) {
    for (let pos = 1; pos < totalLength; pos++) {
      points.push({ position: pos, tags: ['position'] });
    }
    return points;
  }

  const step = Math.max(1, Math.floor(totalLength / MAX_DEFAULT_CANDIDATE_PROBES));
  for (let pos = step; pos < totalLength; pos += step) {
    points.push({ position: pos, tags: ['position'] });
  }
  return points;
}

function normalizeEngineAdapter<TEntity, TFragment, TMeta>(
  engineOptions: KlevEngineOptions<TEntity, TFragment, TMeta>,
): KlevAdapter<TEntity, TFragment, TMeta> {
  if ('adapter' in engineOptions && engineOptions.adapter) {
    const base = engineOptions.adapter;
    if (!engineOptions.cleave) {
      return base;
    }
    return {
      ...base,
      cleave: engineOptions.cleave,
    };
  }

  const direct = engineOptions as Exclude<
    KlevEngineOptions<TEntity, TFragment, TMeta>,
    { adapter: KlevAdapter<TEntity, TFragment, TMeta> }
  >;

  return {
    id: direct.entityType ?? 'klev:custom',
    getLength: direct.getLength,
    cleave: direct.cleave,
    getCandidatePoints:
      direct.getCandidatePoints ??
      ((entity) => generateDefaultCandidatePoints<TMeta>(direct.getLength(entity))),
    measurers: direct.measurers,
    defaultRules: direct.cleavePointRules,
  };
}

function sortRulesByPriority<TRule extends { priority?: number }>(
  rules: readonly TRule[],
): TRule[] {
  return [...rules].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
}

function normalizeCandidates<TMeta>(
  candidates: readonly KlevCandidatePoint<TMeta>[],
  totalLength: number,
): KlevCandidatePoint<TMeta>[] {
  const byPos = new Map<number, KlevCandidatePoint<TMeta>>();
  for (const candidate of candidates) {
    if (candidate.position <= 0 || candidate.position >= totalLength) {
      continue;
    }
    const existing = byPos.get(candidate.position);
    if (!existing) {
      byPos.set(candidate.position, {
        ...candidate,
        tags: [...candidate.tags],
      });
    } else {
      const mergedTags = Array.from(new Set([...existing.tags, ...candidate.tags]));
      byPos.set(candidate.position, {
        ...existing,
        ...candidate,
        tags: mergedTags,
        metadata: {
          ...(existing.metadata as Record<string, unknown> | undefined),
          ...(candidate.metadata as Record<string, unknown> | undefined),
        } as TMeta,
      });
    }
  }
  return Array.from(byPos.values()).sort((a, b) => a.position - b.position);
}

function measureMetrics<TEntity>(
  entity: TEntity,
  start: number,
  end: number,
  metricNames: readonly string[],
  measurers: Readonly<Record<string, KlevMetricMeasurer<TEntity>>>,
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const metric of metricNames) {
    const fn = measurers[metric];
    if (!fn) {
      throw new Error(`Klev Engine: unknown selector parameter metric "${metric}".`);
    }
    result[metric] = fn(entity, start, end);
  }
  return result;
}

function meetsThreshold(
  value: number,
  param: KlevSelectorParamRuntime,
): boolean {
  return param.operator === 'gt'
    ? value > param.threshold
    : value >= param.threshold;
}

function findMatchingRule<TEntity, TMeta>(
  rules: readonly KlevCleavePointRule<TEntity, TMeta>[],
  context: KlevCleaveRuleContext<TEntity, TMeta>,
): KlevCleavePointRule<TEntity, TMeta> | null {
  for (const rule of rules) {
    if (rule.test(context)) {
      return rule;
    }
  }
  return null;
}

function findIdealSymmetricPosition<TEntity>(
  entity: TEntity,
  start: number,
  totalLength: number,
  targetMetric: number,
  measurer: KlevMetricMeasurer<TEntity>,
): number {
  let lo = start + 1;
  let hi = totalLength - 1;
  let bestPos = lo;
  let bestDiff = Number.POSITIVE_INFINITY;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const val = measurer(entity, start, mid);
    const diff = Math.abs(val - targetMetric);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestPos = mid;
    }
    if (val < targetMetric) {
      lo = mid + 1;
    } else if (val > targetMetric) {
      hi = mid - 1;
    } else {
      return mid;
    }
  }

  return bestPos;
}

/**
 * Creates a generalized Klev Engine instance.
 *
 * Accepts either:
 * - A reusable `KlevAdapter` (e.g. `createBinaryKlevAdapter()`, `createListKlevAdapter()`,
 *   `createTextKlevAdapter()`, `createJavaScriptKlevAdapter()`), or
 * - A direct entity-agnostic definition (`{ getLength, cleave, measurers, getCandidatePoints?, cleavePointRules? }`)
 *   so any data type (binary blobs, MP3s, video files, big lists, streams, or custom structures)
 *   can supply its own entity-specific `cleave` function directly.
 */
export function createKlevEngine<
  TEntity,
  TFragment = TEntity,
  TMeta = Record<string, unknown>,
>(
  engineOptions: KlevEngineOptions<TEntity, TFragment, TMeta>,
): KlevEngine<TEntity, TFragment, TMeta> {
  const adapter = normalizeEngineAdapter(engineOptions);

  function resolveMeasurers(
    extra?: Readonly<Record<string, KlevMetricMeasurer<TEntity>>>,
  ): Record<string, KlevMetricMeasurer<TEntity>> {
    return {
      ...adapter.measurers,
      ...(engineOptions.extraMeasurers ?? {}),
      ...(extra ?? {}),
    };
  }

  function resolveAsyncMeasurers(
    extra?: Readonly<Record<string, KlevAsyncMetricMeasurer<TEntity>>>,
  ): Record<string, KlevAsyncMetricMeasurer<TEntity>> {
    return {
      ...adapter.measurers,
      ...(engineOptions.extraMeasurers ?? {}),
      ...(extra ?? {}),
    };
  }

  function resolveRules(
    explicit?: readonly KlevCleavePointRule<TEntity, TMeta>[],
  ): KlevCleavePointRule<TEntity, TMeta>[] {
    const rules =
      explicit ??
      engineOptions.cleavePointRules ??
      adapter.defaultRules ??
      [];
    return sortRulesByPriority(rules);
  }

  function resolveAsyncRules(
    explicit?: readonly KlevAsyncCleavePointRule<TEntity, TMeta>[],
  ): KlevAsyncCleavePointRule<TEntity, TMeta>[] {
    const rules =
      explicit ??
      engineOptions.cleavePointRules ??
      adapter.defaultRules ??
      [];
    return sortRulesByPriority(rules);
  }

  function resolveTransitions(
    explicit?: readonly KlevProceduralTransition<TEntity, TMeta>[],
  ): readonly KlevProceduralTransition<TEntity, TMeta>[] {
    return explicit ?? engineOptions.transitions ?? [];
  }

  function runSymmetric<TOut>(
    entity: TEntity,
    config: Extract<KlevNormalizedConfig, { mode: 'symmetric' }>,
    cleaveFn: KlevCleaveOperation<TEntity, TOut>,
    getCandidatesFn: (entity: TEntity) => readonly KlevCandidatePoint<TMeta>[],
    measurers: Record<string, KlevMetricMeasurer<TEntity>>,
    rules: KlevCleavePointRule<TEntity, TMeta>[],
  ): KlevResult<TOut, TMeta> {
    const totalLength = adapter.getLength(entity);
    const metricName = config.selectorParam;
    const measurer = measurers[metricName];
    if (!measurer) {
      throw new Error(
        `Klev Engine: unknown selector parameter metric "${metricName}" for adapter "${adapter.id}".`,
      );
    }

    if (totalLength <= 0) {
      return {
        mode: 'symmetric',
        adapterId: adapter.id,
        fragments: [],
        totalLength: 0,
        totalMeasurements: { [metricName]: 0 },
        transitionsApplied: [],
      };
    }

    const totalMetric = measurer(entity, 0, totalLength);
    if (config.fragmentCount === 1) {
      return {
        mode: 'symmetric',
        adapterId: adapter.id,
        fragments: [
          {
            index: 0,
            start: 0,
            end: totalLength,
            value: cleaveFn(entity, 0, totalLength),
            measurements: { [metricName]: totalMetric },
            cleaveZoneStart: null,
            cleavePointRuleId: null,
            triggeredParamIds: [],
            activeSubmode: null,
          },
        ],
        totalLength,
        totalMeasurements: { [metricName]: totalMetric },
        transitionsApplied: [],
      };
    }

    const candidates = normalizeCandidates(getCandidatesFn(entity), totalLength);
    const fragments: KlevFragment<TOut, TMeta>[] = [];
    let currentStart = 0;

    for (let fragIndex = 0; fragIndex < config.fragmentCount - 1; fragIndex++) {
      if (currentStart >= totalLength) {
        break;
      }

      const remainingFragments = config.fragmentCount - fragIndex;
      const remainingMetric = measurer(entity, currentStart, totalLength);
      const targetMetric = remainingMetric / remainingFragments;
      const idealPos = findIdealSymmetricPosition(
        entity,
        currentStart,
        totalLength,
        targetMetric,
        measurer,
      );

      const remainingLength = totalLength - currentStart;
      const approxFragLen = remainingLength / remainingFragments;
      const searchWindow = Math.max(
        1,
        Math.ceil(approxFragLen * config.maxBoundarySearchRatio),
      );

      const eligibleCandidates = candidates.filter(
        (c) => c.position > currentStart && c.position < totalLength,
      );
      const inWindowCandidates = eligibleCandidates.filter(
        (c) => Math.abs(c.position - idealPos) <= searchWindow,
      );

      let chosenPos: number | null = null;
      let chosenRuleId: string | null = null;
      let chosenMeta: TMeta | undefined;

      const pickBestCandidateForRules = (
        pool: readonly KlevCandidatePoint<TMeta>[],
      ): {
        candidate: KlevCandidatePoint<TMeta>;
        ruleId: string | null;
      } | null => {
        if (pool.length === 0) {
          return null;
        }
        if (rules.length === 0) {
          let best = pool[0]!;
          let bestScore = Math.abs(measurer(entity, currentStart, best.position) - targetMetric);
          for (const candidate of pool.slice(1)) {
            const score = Math.abs(
              measurer(entity, currentStart, candidate.position) - targetMetric,
            );
            if (
              score < bestScore ||
              (score === bestScore &&
                Math.abs(candidate.position - idealPos) < Math.abs(best.position - idealPos))
            ) {
              best = candidate;
              bestScore = score;
            }
          }
          return { candidate: best, ruleId: null };
        }

        for (const rule of rules) {
          let bestForRule: KlevCandidatePoint<TMeta> | null = null;
          let bestMetricDiff = Number.POSITIVE_INFINITY;

          for (const candidate of pool) {
            const mVal = measurer(entity, currentStart, candidate.position);
            const ctx: KlevCleaveRuleContext<TEntity, TMeta> = {
              entity,
              fragmentStart: currentStart,
              cleaveZoneStart: idealPos,
              candidate,
              entityLength: totalLength,
              fragmentIndex: fragIndex,
              measurements: { [metricName]: mVal },
              activeSubmode: null,
            };
            if (!rule.test(ctx)) {
              continue;
            }
            const metricDiff = Math.abs(mVal - targetMetric);
            if (
              !bestForRule ||
              metricDiff < bestMetricDiff ||
              (metricDiff === bestMetricDiff &&
                Math.abs(candidate.position - idealPos) <
                  Math.abs(bestForRule.position - idealPos))
            ) {
              bestForRule = candidate;
              bestMetricDiff = metricDiff;
            }
          }

          if (bestForRule) {
            return { candidate: bestForRule, ruleId: rule.id };
          }
        }

        return null;
      };

      const windowMatch = pickBestCandidateForRules(inWindowCandidates);
      if (windowMatch) {
        chosenPos = windowMatch.candidate.position;
        chosenRuleId = windowMatch.ruleId;
        chosenMeta = windowMatch.candidate.metadata;
      } else {
        const widerMatch = pickBestCandidateForRules(eligibleCandidates);
        if (widerMatch) {
          chosenPos = widerMatch.candidate.position;
          chosenRuleId = widerMatch.ruleId;
          chosenMeta = widerMatch.candidate.metadata;
        } else if (config.allowRuleFallback && idealPos > currentStart && idealPos < totalLength) {
          chosenPos = idealPos;
          chosenRuleId = null;
        }
      }

      if (chosenPos === null || chosenPos <= currentStart || chosenPos >= totalLength) {
        break;
      }

      const fragMetric = measurer(entity, currentStart, chosenPos);
      fragments.push({
        index: fragments.length,
        start: currentStart,
        end: chosenPos,
        value: cleaveFn(entity, currentStart, chosenPos),
        measurements: { [metricName]: fragMetric },
        cleaveZoneStart: idealPos,
        cleavePointRuleId: chosenRuleId,
        triggeredParamIds: [metricName],
        activeSubmode: null,
        candidateMetadata: chosenMeta,
      });

      currentStart = chosenPos;
    }

    if (currentStart < totalLength) {
      fragments.push({
        index: fragments.length,
        start: currentStart,
        end: totalLength,
        value: cleaveFn(entity, currentStart, totalLength),
        measurements: { [metricName]: measurer(entity, currentStart, totalLength) },
        cleaveZoneStart: null,
        cleavePointRuleId: null,
        triggeredParamIds: [],
        activeSubmode: null,
      });
    }

    return {
      mode: 'symmetric',
      adapterId: adapter.id,
      fragments,
      totalLength,
      totalMeasurements: { [metricName]: totalMetric },
      transitionsApplied: [],
    };
  }

  function runNonSymmetric<TOut>(
    entity: TEntity,
    config: Extract<KlevNormalizedConfig, { mode: 'non_symmetric' }>,
    cleaveFn: KlevCleaveOperation<TEntity, TOut>,
    getCandidatesFn: (entity: TEntity) => readonly KlevCandidatePoint<TMeta>[],
    measurers: Record<string, KlevMetricMeasurer<TEntity>>,
    initialRules: KlevCleavePointRule<TEntity, TMeta>[],
    transitions: readonly KlevProceduralTransition<TEntity, TMeta>[],
  ): KlevResult<TOut, TMeta> {
    const totalLength = adapter.getLength(entity);
    const allMetricNames = Array.from(
      new Set(config.selectorParams.map((p) => p.metric)),
    );

    for (const metric of allMetricNames) {
      if (!measurers[metric]) {
        throw new Error(
          `Klev Engine: unknown selector parameter metric "${metric}" for adapter "${adapter.id}".`,
        );
      }
    }

    if (totalLength <= 0) {
      return {
        mode: 'non_symmetric',
        adapterId: adapter.id,
        fragments: [],
        totalLength: 0,
        totalMeasurements: Object.fromEntries(allMetricNames.map((m) => [m, 0])),
        transitionsApplied: [],
      };
    }

    const totalMeasurements = measureMetrics(
      entity,
      0,
      totalLength,
      allMetricNames,
      measurers,
    );

    const candidates = normalizeCandidates(getCandidatesFn(entity), totalLength);

    const state: KlevProceduralState<TEntity, TMeta> = {
      submode: config.submode,
      selectorParams: config.selectorParams.map((p) => ({ ...p })),
      cleavePointRules: sortRulesByPriority(initialRules),
      metadata: {},
    };

    const firedOnceTransitions = new Set<string>();
    const transitionsApplied: KlevTransitionEvent[] = [];
    const fragments: KlevFragment<TOut, TMeta>[] = [];

    let fragmentStart = 0;

    while (fragmentStart < totalLength) {
      const fragmentIndex = fragments.length;
      const forwardCandidates = candidates.filter((c) => c.position > fragmentStart);

      let cleaveZoneStart: number | null = null;
      let chosenEnd: number | null = null;
      let chosenRuleId: string | null = null;
      let chosenMeta: TMeta | undefined;
      let cutTriggeredParamIds: string[] = [];
      let cutSubmode: KlevMultiParamSubmode = state.submode;

      for (const candidate of forwardCandidates) {
        const activeParams = state.selectorParams.filter((p) => p.enabled);
        const metricNames = Array.from(new Set(activeParams.map((p) => p.metric)));
        const measurements = measureMetrics(
          entity,
          fragmentStart,
          candidate.position,
          metricNames,
          measurers,
        );

        let triggeredParamIds = activeParams
          .filter((p) => meetsThreshold(measurements[p.metric] ?? 0, p))
          .map((p) => p.id);

        for (const transition of transitions) {
          if (transition.once && firedOnceTransitions.has(transition.id)) {
            continue;
          }
          const tCtx = {
            entity,
            position: candidate.position,
            fragmentStart,
            fragmentIndex,
            measurements,
            triggeredParamIds,
            state,
          };
          if (!transition.when(tCtx)) {
            continue;
          }

          const previousSubmode = state.submode;
          const patch = transition.apply(tCtx);
          if (patch) {
            if (patch.submode !== undefined) {
              state.submode = patch.submode;
            }
            if (patch.selectorParams !== undefined) {
              state.selectorParams = patch.selectorParams.map((p) => ({ ...p }));
            }
            if (patch.cleavePointRules !== undefined) {
              state.cleavePointRules = sortRulesByPriority(patch.cleavePointRules);
            }
            if (patch.metadata !== undefined) {
              state.metadata = { ...state.metadata, ...patch.metadata };
            }
          }

          if (transition.once) {
            firedOnceTransitions.add(transition.id);
          }

          transitionsApplied.push({
            transitionId: transition.id,
            fragmentIndex,
            position: candidate.position,
            previousSubmode,
            nextSubmode: state.submode,
          });

          const refreshedActive = state.selectorParams.filter((p) => p.enabled);
          const refreshedMetrics = Array.from(new Set(refreshedActive.map((p) => p.metric)));
          for (const m of refreshedMetrics) {
            if (measurements[m] === undefined) {
              const fn = measurers[m];
              if (!fn) {
                throw new Error(
                  `Klev Engine: unknown selector parameter metric "${m}" introduced by transition "${transition.id}".`,
                );
              }
              measurements[m] = fn(entity, fragmentStart, candidate.position);
            }
          }
          triggeredParamIds = refreshedActive
            .filter((p) => meetsThreshold(measurements[p.metric] ?? 0, p))
            .map((p) => p.id);
        }

        const currentActiveParams = state.selectorParams.filter((p) => p.enabled);
        const zoneTriggered =
          currentActiveParams.length > 0 &&
          (state.submode === 'any'
            ? triggeredParamIds.length > 0
            : triggeredParamIds.length === currentActiveParams.length);

        if (cleaveZoneStart === null && zoneTriggered) {
          cleaveZoneStart = candidate.position;
          cutTriggeredParamIds = [...triggeredParamIds];
          cutSubmode = state.submode;
        }

        if (cleaveZoneStart !== null) {
          if (state.cleavePointRules.length === 0) {
            chosenEnd = candidate.position;
            chosenRuleId = null;
            chosenMeta = candidate.metadata;
            break;
          }

          const ruleContext: KlevCleaveRuleContext<TEntity, TMeta> = {
            entity,
            fragmentStart,
            cleaveZoneStart,
            candidate,
            entityLength: totalLength,
            fragmentIndex,
            measurements,
            activeSubmode: state.submode,
          };

          const matchedRule = findMatchingRule(state.cleavePointRules, ruleContext);
          if (matchedRule) {
            chosenEnd = candidate.position;
            chosenRuleId = matchedRule.id;
            chosenMeta = candidate.metadata;
            break;
          }

          if (config.fallbackPolicy !== 'defer_to_end') {
            const baseSpan = Math.max(1, cleaveZoneStart - fragmentStart);
            const maxOvershoot = Math.max(1, Math.ceil(baseSpan * config.maxZoneOvershootRatio));
            if (candidate.position - cleaveZoneStart >= maxOvershoot) {
              chosenEnd =
                config.fallbackPolicy === 'cut_at_zone_start'
                  ? cleaveZoneStart
                  : candidate.position;
              chosenRuleId = null;
              chosenMeta = candidate.metadata;
              break;
            }
          }
        }
      }

      const endPos = chosenEnd ?? totalLength;
      const finalMetrics = Array.from(
        new Set(state.selectorParams.map((p) => p.metric)),
      );
      const fragMeasurements = measureMetrics(
        entity,
        fragmentStart,
        endPos,
        finalMetrics,
        measurers,
      );

      fragments.push({
        index: fragmentIndex,
        start: fragmentStart,
        end: endPos,
        value: cleaveFn(entity, fragmentStart, endPos),
        measurements: fragMeasurements,
        cleaveZoneStart,
        cleavePointRuleId: chosenRuleId,
        triggeredParamIds: chosenEnd !== null ? cutTriggeredParamIds : [],
        activeSubmode: cutSubmode,
        candidateMetadata: chosenMeta,
      });

      if (endPos <= fragmentStart) {
        break;
      }
      fragmentStart = endPos;
    }

    return {
      mode: 'non_symmetric',
      adapterId: adapter.id,
      fragments,
      totalLength,
      totalMeasurements,
      transitionsApplied,
    };
  }

  return {
    adapter,
    validateConfig: validateKlevConfig,
    cleave<TOut = TFragment>(
      entity: TEntity,
      config: KlevConfig,
      runOptions?: KlevRunOptions<TEntity, TOut, TMeta>,
    ): KlevResult<TOut, TMeta> {
      const normalized = KlevConfigSchema.parse(config);
      const cleaveFn =
        runOptions?.cleave ??
        (adapter.cleave as unknown as KlevCleaveOperation<TEntity, TOut>);
      const getCandidatesFn =
        runOptions?.getCandidatePoints ?? adapter.getCandidatePoints;
      const measurers = resolveMeasurers(runOptions?.extraMeasurers);
      const rules = resolveRules(runOptions?.cleavePointRules);

      if (normalized.mode === 'symmetric') {
        return runSymmetric(
          entity,
          normalized,
          cleaveFn,
          getCandidatesFn,
          measurers,
          rules,
        );
      }

      const transitions = resolveTransitions(runOptions?.transitions);
      return runNonSymmetric(
        entity,
        normalized,
        cleaveFn,
        getCandidatesFn,
        measurers,
        rules,
        transitions,
      );
    },
    async cleaveAsync<TOut = TFragment>(
      entity: TEntity,
      config: KlevConfig,
      runOptions?: KlevAsyncRunOptions<TEntity, TOut, TMeta>,
    ): Promise<KlevResult<TOut, TMeta>> {
      const normalized = KlevConfigSchema.parse(config);
      const totalLength = adapter.getLength(entity);
      const cleaveFn: KlevAsyncCleaveOperation<TEntity, TOut> =
        runOptions?.cleave ??
        (adapter.cleave as unknown as KlevAsyncCleaveOperation<TEntity, TOut>);
      const getCandidatesFn: KlevAsyncCandidatePointsProvider<TEntity, TMeta> =
        runOptions?.getCandidatePoints ?? adapter.getCandidatePoints;
      const measurers = resolveAsyncMeasurers(runOptions?.extraMeasurers);
      const rules = resolveAsyncRules(runOptions?.cleavePointRules);

      if (normalized.mode === 'symmetric') {
        return runSymmetricAsync(
          adapter.id,
          totalLength,
          entity,
          normalized,
          cleaveFn,
          getCandidatesFn,
          measurers,
          rules,
        );
      }

      const transitions = resolveTransitions(runOptions?.transitions);
      return runNonSymmetricAsync(
        adapter.id,
        totalLength,
        entity,
        normalized,
        cleaveFn,
        getCandidatesFn,
        measurers,
        rules,
        transitions,
      );
    },
  };
}
