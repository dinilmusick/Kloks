/**
 * @kloks/gravity — Kloks Gravity Engine
 *
 * Unified scoring and routing engine composed of two clean modules:
 *   - Magni Scorer Engine: Zod-validated schema-driven object scoring with 0–1
 *     weights and above/below cutoff-threshold admission.
 *   - YangZ Router Engine: Multi-mode selection (highest/lowest score,
 *     proportional/inverse probability with epsilon/softmax normalization, and
 *     round robin over the admitted pool) plus configurable fallback execution.
 */

export { GRAVITY_ENGINE_VERSION, createGravityEngine } from './engine.js';

export type {
  GravityEngineOptions,
  GravityScoreOptions,
  GravityScoreManyOptions,
  GravityRouteOptions,
  GravityRouteResult,
  GravityExecuteOptions,
  GravityExecuteResult,
  GravityEngine,
} from './engine.js';

export {
  MAGNI_FIELD_TYPES,
  MAGNI_CUTOFF_MODES,
  MagniWeightSchema,
  MagniEnumFieldSchema,
  MagniNumberFieldSchema,
  MagniBooleanFieldSchema,
  MagniFieldSchema,
  MagniDefinitionSchema,
  MagniCutoffModeSchema,
  MagniCutoffSchema,
  buildMagniCandidateSchema,
  filterMagniScoredItems,
  createMagniScorer,
} from './magni.js';

export type {
  MagniEnumField,
  MagniNumberField,
  MagniBooleanField,
  MagniFieldDefinition,
  MagniFieldInput,
  MagniDefinition,
  MagniDefinitionInput,
  MagniCutoffMode,
  MagniCutoffConfig,
  NormalizedMagniCutoffConfig,
  MagniFieldScore,
  MagniCandidateInput,
  MagniScoredItem,
  MagniScoreBatchResult,
  MagniValidationResult,
  MagniScorer,
} from './magni.js';

export {
  YANGZ_ROUTING_MODES,
  YANGZ_NORMALIZATION_STRATEGIES,
  YANGZ_FALLBACK_BEHAVIOURS,
  YangZRoutingModeSchema,
  YangZNormalizationSchema,
  YangZFallbackBehaviourSchema,
  YangZFallbackConfigSchema,
  YangZRouterConfigSchema,
  computeYangZProbabilities,
  createYangZRouter,
} from './yangz.js';

export type {
  YangZRoutingMode,
  YangZNormalizationConfig,
  NormalizedYangZNormalizationConfig,
  YangZFallbackBehaviour,
  YangZFallbackConfig,
  NormalizedYangZFallbackConfig,
  YangZRouterConfigInput,
  NormalizedYangZRouterConfig,
  YangZScoredItem,
  YangZProbabilityEntry,
  YangZSelectionResult,
  YangZExecutionAttempt,
  YangZExecutionContext,
  YangZExecutor,
  YangZExecuteResult,
  YangZRouterOptions,
  YangZExecuteOverrides,
  YangZRouter,
} from './yangz.js';
