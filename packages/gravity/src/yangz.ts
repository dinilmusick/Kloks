/**
 * Kloks Gravity Engine — YangZ Router Engine
 *
 * Consumes scored items admitted by the Magni Scorer Engine (after cutoff
 * filtering) and performs selection + fallback execution across:
 *   - Routing modes: highest_score, lowest_score, probability_proportional,
 *     probability_inverse, round_robin (strictly over the admitted pool)
 *   - Flooring / normalization: epsilon flooring or temperature-scaled softmax
 *   - Fallback behaviours: none, retry_exponential_decay, retry_next_ranked,
 *     retry_reroute
 */

import { z } from 'zod';

export const YANGZ_ROUTING_MODES = Object.freeze({
  HIGHEST_SCORE: 'highest_score',
  LOWEST_SCORE: 'lowest_score',
  PROBABILITY_PROPORTIONAL: 'probability_proportional',
  PROBABILITY_INVERSE: 'probability_inverse',
  ROUND_ROBIN: 'round_robin',
} as const);

export const YANGZ_NORMALIZATION_STRATEGIES = Object.freeze({
  EPSILON: 'epsilon',
  SOFTMAX: 'softmax',
} as const);

export const YANGZ_FALLBACK_BEHAVIOURS = Object.freeze({
  NONE: 'none',
  RETRY_EXPONENTIAL_DECAY: 'retry_exponential_decay',
  RETRY_NEXT_RANKED: 'retry_next_ranked',
  RETRY_REROUTE: 'retry_reroute',
} as const);

export const YangZRoutingModeSchema = z.enum([
  'highest_score',
  'lowest_score',
  'probability_proportional',
  'probability_inverse',
  'round_robin',
]);

export const YangZNormalizationSchema = z.object({
  strategy: z.enum(['epsilon', 'softmax']).default('epsilon'),
  epsilon: z.number().finite().positive().default(1e-6),
  temperature: z.number().finite().positive().default(1),
});

export const YangZFallbackBehaviourSchema = z.enum([
  'none',
  'retry_exponential_decay',
  'retry_next_ranked',
  'retry_reroute',
]);

export const YangZFallbackConfigSchema = z.object({
  behaviour: YangZFallbackBehaviourSchema.default('none'),
  maxAttempts: z.number().int().min(1).max(100).default(3),
  baseDelayMs: z.number().finite().min(0).default(50),
  maxDelayMs: z.number().finite().min(0).default(5_000),
  decayFactor: z.number().finite().min(1).default(2),
  excludeFailedOnReroute: z.boolean().default(false),
});

export const YangZRouterConfigSchema = z.object({
  mode: YangZRoutingModeSchema.default('highest_score'),
  normalization: YangZNormalizationSchema.default({}),
  fallback: YangZFallbackConfigSchema.default({}),
});

export type YangZRoutingMode = z.infer<typeof YangZRoutingModeSchema>;
export type YangZNormalizationConfig = z.input<typeof YangZNormalizationSchema>;
export type NormalizedYangZNormalizationConfig = z.infer<typeof YangZNormalizationSchema>;
export type YangZFallbackBehaviour = z.infer<typeof YangZFallbackBehaviourSchema>;
export type YangZFallbackConfig = z.input<typeof YangZFallbackConfigSchema>;
export type NormalizedYangZFallbackConfig = z.infer<typeof YangZFallbackConfigSchema>;
export type YangZRouterConfigInput = z.input<typeof YangZRouterConfigSchema>;
export type NormalizedYangZRouterConfig = z.infer<typeof YangZRouterConfigSchema>;

export interface YangZScoredItem<TPayload = unknown> {
  id: string;
  score: number;
  payload?: TPayload;
  [key: string]: unknown;
}

export interface YangZProbabilityEntry<TItem extends YangZScoredItem = YangZScoredItem> {
  item: TItem;
  weight: number;
  probability: number;
}

export interface YangZSelectionResult<TItem extends YangZScoredItem = YangZScoredItem> {
  mode: YangZRoutingMode;
  selected: TItem | null;
  pool: TItem[];
  probabilities: Array<YangZProbabilityEntry<TItem>> | null;
  roundRobinIndex: number | null;
}

export interface YangZExecutionAttempt {
  attempt: number;
  itemId: string;
  score: number;
  ok: boolean;
  delayBeforeMs: number;
  error?: string;
}

export interface YangZExecutionContext<TItem extends YangZScoredItem = YangZScoredItem> {
  attempt: number;
  maxAttempts: number;
  mode: YangZRoutingMode;
  behaviour: YangZFallbackBehaviour;
  item: TItem;
}

export type YangZExecutor<TItem extends YangZScoredItem = YangZScoredItem, TResult = unknown> = (
  item: TItem,
  context: YangZExecutionContext<TItem>,
) => TResult | Promise<TResult>;

export interface YangZExecuteResult<
  TItem extends YangZScoredItem = YangZScoredItem,
  TResult = unknown,
> {
  ok: boolean;
  mode: YangZRoutingMode;
  behaviour: YangZFallbackBehaviour;
  selected: TItem | null;
  result: TResult | null;
  attempts: YangZExecutionAttempt[];
  error: string | null;
}

export interface YangZRouterOptions extends YangZRouterConfigInput {
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface YangZExecuteOverrides<TItem extends YangZScoredItem = YangZScoredItem>
  extends YangZRouterConfigInput {
  refreshPool?: (attempt: number) => ReadonlyArray<TItem> | Promise<ReadonlyArray<TItem>>;
}

export interface YangZRouter {
  readonly config: Readonly<NormalizedYangZRouterConfig>;
  computeProbabilities<TItem extends YangZScoredItem>(
    items: ReadonlyArray<TItem>,
    overrides?: {
      mode?: 'probability_proportional' | 'probability_inverse';
      normalization?: YangZNormalizationConfig;
    },
  ): Array<YangZProbabilityEntry<TItem>>;
  select<TItem extends YangZScoredItem>(
    items: ReadonlyArray<TItem>,
    overrides?: YangZRouterConfigInput,
  ): YangZSelectionResult<TItem>;
  execute<TItem extends YangZScoredItem, TResult = unknown>(
    items: ReadonlyArray<TItem>,
    executor: YangZExecutor<TItem, TResult>,
    overrides?: YangZExecuteOverrides<TItem>,
  ): Promise<YangZExecuteResult<TItem, TResult>>;
  resetRoundRobin(): void;
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sortByScore<TItem extends YangZScoredItem>(
  items: ReadonlyArray<TItem>,
  direction: 'desc' | 'asc',
): TItem[] {
  return [...items].sort((a, b) => {
    if (a.score !== b.score) {
      return direction === 'desc' ? b.score - a.score : a.score - b.score;
    }
    return a.id.localeCompare(b.id);
  });
}

/**
 * Compute normalized selection probabilities for scored items using either
 * epsilon flooring or numerically stable temperature-scaled softmax.
 * Safely handles zero scores under both proportional and inverse modes.
 */
export function computeYangZProbabilities<TItem extends YangZScoredItem>(
  items: ReadonlyArray<TItem>,
  mode: 'probability_proportional' | 'probability_inverse' = 'probability_proportional',
  rawNormalization?: YangZNormalizationConfig,
): Array<YangZProbabilityEntry<TItem>> {
  if (items.length === 0) return [];

  const norm = YangZNormalizationSchema.parse(rawNormalization ?? {});
  let weights: number[];

  if (norm.strategy === 'softmax') {
    const logits = items.map((item) => {
      const safeScore = Number.isFinite(item.score) ? item.score : 0;
      const signed = mode === 'probability_inverse' ? -safeScore : safeScore;
      return signed / norm.temperature;
    });
    const maxLogit = Math.max(...logits);
    weights = logits.map((logit) => Math.exp(logit - maxLogit));
  } else {
    weights = items.map((item) => {
      const safeScore = Number.isFinite(item.score) ? Math.max(0, item.score) : 0;
      if (mode === 'probability_inverse') {
        return 1 / (safeScore + norm.epsilon);
      }
      return Math.max(safeScore, norm.epsilon);
    });
  }

  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  if (!Number.isFinite(totalWeight) || totalWeight <= 0) {
    const uniform = 1 / items.length;
    return items.map((item) => ({
      item,
      weight: uniform,
      probability: uniform,
    }));
  }

  return items.map((item, idx) => ({
    item,
    weight: weights[idx]!,
    probability: weights[idx]! / totalWeight,
  }));
}

function sampleFromProbabilities<TItem extends YangZScoredItem>(
  entries: ReadonlyArray<YangZProbabilityEntry<TItem>>,
  randomFn: () => number,
): TItem {
  const r = Math.min(0.999999999999, Math.max(0, randomFn()));
  let cumulative = 0;
  for (const entry of entries) {
    cumulative += entry.probability;
    if (r < cumulative) {
      return entry.item;
    }
  }
  return entries[entries.length - 1]!.item;
}

/**
 * Create a Zod-validated YangZ Router Engine instance.
 */
export function createYangZRouter(options: YangZRouterOptions = {}): YangZRouter {
  const { random, sleep, ...rawConfig } = options;
  const baseConfig = Object.freeze(YangZRouterConfigSchema.parse(rawConfig));
  const randomFn = typeof random === 'function' ? random : () => Math.random();
  const sleepFn = typeof sleep === 'function' ? sleep : defaultSleep;

  let roundRobinCursor = 0;

  function resolveConfig(overrides?: YangZRouterConfigInput): NormalizedYangZRouterConfig {
    if (!overrides) return baseConfig;
    return YangZRouterConfigSchema.parse({
      mode: overrides.mode ?? baseConfig.mode,
      normalization: {
        ...baseConfig.normalization,
        ...(overrides.normalization ?? {}),
      },
      fallback: {
        ...baseConfig.fallback,
        ...(overrides.fallback ?? {}),
      },
    });
  }

  function select<TItem extends YangZScoredItem>(
    items: ReadonlyArray<TItem>,
    overrides?: YangZRouterConfigInput,
  ): YangZSelectionResult<TItem> {
    const cfg = resolveConfig(overrides);
    const pool = [...items];

    if (pool.length === 0) {
      return {
        mode: cfg.mode,
        selected: null,
        pool: [],
        probabilities: null,
        roundRobinIndex: null,
      };
    }

    if (cfg.mode === 'highest_score') {
      const ranked = sortByScore(pool, 'desc');
      return {
        mode: cfg.mode,
        selected: ranked[0]!,
        pool: ranked,
        probabilities: null,
        roundRobinIndex: null,
      };
    }

    if (cfg.mode === 'lowest_score') {
      const ranked = sortByScore(pool, 'asc');
      return {
        mode: cfg.mode,
        selected: ranked[0]!,
        pool: ranked,
        probabilities: null,
        roundRobinIndex: null,
      };
    }

    if (cfg.mode === 'round_robin') {
      const idx = roundRobinCursor % pool.length;
      roundRobinCursor = (idx + 1) % pool.length;
      return {
        mode: cfg.mode,
        selected: pool[idx]!,
        pool,
        probabilities: null,
        roundRobinIndex: idx,
      };
    }

    // Probability proportional or inverse proportional
    const probabilities = computeYangZProbabilities(pool, cfg.mode, cfg.normalization);
    const selected = sampleFromProbabilities(probabilities, randomFn);
    return {
      mode: cfg.mode,
      selected,
      pool,
      probabilities,
      roundRobinIndex: null,
    };
  }

  async function execute<TItem extends YangZScoredItem, TResult = unknown>(
    items: ReadonlyArray<TItem>,
    executor: YangZExecutor<TItem, TResult>,
    overrides?: YangZExecuteOverrides<TItem>,
  ): Promise<YangZExecuteResult<TItem, TResult>> {
    if (typeof executor !== 'function') {
      throw new TypeError('YangZ execute requires an executor(item, context) function.');
    }

    const { refreshPool, ...configOverrides } = overrides ?? {};
    const cfg = resolveConfig(configOverrides);
    const { behaviour, maxAttempts, baseDelayMs, maxDelayMs, decayFactor, excludeFailedOnReroute } =
      cfg.fallback;

    const initialSelection = select(items, configOverrides);
    if (!initialSelection.selected) {
      return {
        ok: false,
        mode: cfg.mode,
        behaviour,
        selected: null,
        result: null,
        attempts: [],
        error: 'No scored items available in YangZ router pool.',
      };
    }

    const attempts: YangZExecutionAttempt[] = [];
    let lastError: unknown = null;

    // 1. No fallback — single attempt, fail fast
    if (behaviour === 'none') {
      const chosen = initialSelection.selected;
      try {
        const result = await executor(chosen, {
          attempt: 1,
          maxAttempts: 1,
          mode: cfg.mode,
          behaviour,
          item: chosen,
        });
        attempts.push({
          attempt: 1,
          itemId: chosen.id,
          score: chosen.score,
          ok: true,
          delayBeforeMs: 0,
        });
        return {
          ok: true,
          mode: cfg.mode,
          behaviour,
          selected: chosen,
          result,
          attempts,
          error: null,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        attempts.push({
          attempt: 1,
          itemId: chosen.id,
          score: chosen.score,
          ok: false,
          delayBeforeMs: 0,
          error: msg,
        });
        return {
          ok: false,
          mode: cfg.mode,
          behaviour,
          selected: null,
          result: null,
          attempts,
          error: msg,
        };
      }
    }

    // 2. Retry same selected item with exponential decay/backoff
    if (behaviour === 'retry_exponential_decay') {
      const chosen = initialSelection.selected;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const delayBeforeMs =
          attempt === 1
            ? 0
            : Math.min(maxDelayMs, Math.round(baseDelayMs * Math.pow(decayFactor, attempt - 2)));
        if (delayBeforeMs > 0) {
          await sleepFn(delayBeforeMs);
        }
        try {
          const result = await executor(chosen, {
            attempt,
            maxAttempts,
            mode: cfg.mode,
            behaviour,
            item: chosen,
          });
          attempts.push({
            attempt,
            itemId: chosen.id,
            score: chosen.score,
            ok: true,
            delayBeforeMs,
          });
          return {
            ok: true,
            mode: cfg.mode,
            behaviour,
            selected: chosen,
            result,
            attempts,
            error: null,
          };
        } catch (err) {
          lastError = err;
          attempts.push({
            attempt,
            itemId: chosen.id,
            score: chosen.score,
            ok: false,
            delayBeforeMs,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return {
        ok: false,
        mode: cfg.mode,
        behaviour,
        selected: null,
        result: null,
        attempts,
        error: lastError instanceof Error ? lastError.message : String(lastError),
      };
    }

    // 3. Retry to next highest / next lowest ranked item
    if (behaviour === 'retry_next_ranked') {
      const direction =
        cfg.mode === 'lowest_score' || cfg.mode === 'probability_inverse' ? 'asc' : 'desc';
      const sorted = sortByScore(items, direction);
      const ordered = [
        initialSelection.selected,
        ...sorted.filter((item) => item.id !== initialSelection.selected!.id),
      ];
      const totalAttempts = Math.min(maxAttempts, ordered.length);

      for (let i = 0; i < totalAttempts; i += 1) {
        const candidate = ordered[i]!;
        try {
          const result = await executor(candidate, {
            attempt: i + 1,
            maxAttempts: totalAttempts,
            mode: cfg.mode,
            behaviour,
            item: candidate,
          });
          attempts.push({
            attempt: i + 1,
            itemId: candidate.id,
            score: candidate.score,
            ok: true,
            delayBeforeMs: 0,
          });
          return {
            ok: true,
            mode: cfg.mode,
            behaviour,
            selected: candidate,
            result,
            attempts,
            error: null,
          };
        } catch (err) {
          lastError = err;
          attempts.push({
            attempt: i + 1,
            itemId: candidate.id,
            score: candidate.score,
            ok: false,
            delayBeforeMs: 0,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return {
        ok: false,
        mode: cfg.mode,
        behaviour,
        selected: null,
        result: null,
        attempts,
        error: lastError instanceof Error ? lastError.message : String(lastError),
      };
    }

    // 4. Retry by running the whole routing again
    const failedIds = new Set<string>();
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let currentPool: ReadonlyArray<TItem>;
      if (attempt === 1) {
        currentPool = items;
      } else if (typeof refreshPool === 'function') {
        currentPool = await refreshPool(attempt);
      } else {
        currentPool = items;
      }

      if (excludeFailedOnReroute && failedIds.size > 0) {
        currentPool = currentPool.filter((item) => !failedIds.has(item.id));
      }

      const selection =
        attempt === 1 ? initialSelection : select(currentPool, configOverrides);

      if (!selection.selected) {
        break;
      }

      const candidate = selection.selected;
      try {
        const result = await executor(candidate, {
          attempt,
          maxAttempts,
          mode: cfg.mode,
          behaviour,
          item: candidate,
        });
        attempts.push({
          attempt,
          itemId: candidate.id,
          score: candidate.score,
          ok: true,
          delayBeforeMs: 0,
        });
        return {
          ok: true,
          mode: cfg.mode,
          behaviour,
          selected: candidate,
          result,
          attempts,
          error: null,
        };
      } catch (err) {
        lastError = err;
        failedIds.add(candidate.id);
        attempts.push({
          attempt,
          itemId: candidate.id,
          score: candidate.score,
          ok: false,
          delayBeforeMs: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      ok: false,
      mode: cfg.mode,
      behaviour,
      selected: null,
      result: null,
      attempts,
      error:
        lastError instanceof Error
          ? lastError.message
          : String(lastError ?? 'All YangZ reroute attempts exhausted.'),
    };
  }

  return {
    config: baseConfig,
    computeProbabilities(items, overrides) {
      const mode =
        overrides?.mode ??
        (baseConfig.mode === 'probability_inverse'
          ? 'probability_inverse'
          : 'probability_proportional');
      return computeYangZProbabilities(items, mode, {
        ...baseConfig.normalization,
        ...(overrides?.normalization ?? {}),
      });
    },
    select,
    execute,
    resetRoundRobin() {
      roundRobinCursor = 0;
    },
  };
}
