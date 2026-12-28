/**
 * @kloks/klev — Kloks Klev Engine
 *
 * Pure, entity-agnostic cleaving and partitioning engine.
 * The caller provides the entity-specific `getLength`, `cleave` function,
 * selector parameter `measurers`, optional candidate points, and
 * `cleavePointRules`; Klev orchestrates Zod-validated `symmetric`,
 * `non_symmetric` (`any` / `all`), and procedural cutting modes.
 */

export {
  KlevCandidatePointSchema,
  KlevConfigSchema,
  KlevEngineOptionsSchema,
  KlevModeSchema,
  KlevMultiParamSubmodeSchema,
  KlevNonSymmetricConfigSchema,
  KlevSelectorParamSpecSchema,
  KlevSymmetricConfigSchema,
  KlevThresholdOperatorSchema,
  KlevZoneFallbackPolicySchema,
  validateKlevConfig,
  validateKlevEngineOptions,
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
  type KlevMode,
  type KlevMultiParamSubmode,
  type KlevNonSymmetricConfig,
  type KlevNormalizedConfig,
  type KlevProceduralState,
  type KlevProceduralTransition,
  type KlevProceduralTransitionContext,
  type KlevResult,
  type KlevRunOptions,
  type KlevSelectorParamRuntime,
  type KlevSelectorParamSpec,
  type KlevSymmetricConfig,
  type KlevThresholdOperator,
  type KlevTransitionEvent,
  type KlevValidationResult,
  type KlevZoneFallbackPolicy,
} from './schemas.js';

export { createKlevEngine, type KlevEngine } from './engine.js';
