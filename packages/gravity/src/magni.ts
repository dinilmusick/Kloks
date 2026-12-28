/**
 * Kloks Gravity Engine — Magni Scorer Engine
 *
 * Schema-driven, Zod-validated object scoring engine with normalized [0, 1]
 * attribute evaluation, 0–1 weights, and cutoff-threshold admission filtering
 * before items are handed to the YangZ Router Engine.
 */

import { z } from 'zod';

export const MAGNI_FIELD_TYPES = Object.freeze({
  ENUM: 'enum',
  NUMBER: 'number',
  BOOLEAN: 'boolean',
} as const);

export const MAGNI_CUTOFF_MODES = Object.freeze({
  ABOVE: 'above',
  BELOW: 'below',
} as const);

export const MagniWeightSchema = z
  .number()
  .finite('weight must be a finite number')
  .min(0, 'weight must be >= 0')
  .max(1, 'weight must be <= 1');

const NormalizedScoreSchema = z
  .number()
  .finite('score must be a finite number')
  .min(0, 'score must be >= 0')
  .max(1, 'score must be <= 1');

export const MagniEnumFieldSchema = z.object({
  type: z.literal('enum'),
  values: z
    .record(z.string().min(1), NormalizedScoreSchema)
    .refine((map) => Object.keys(map).length > 0, {
      message: 'enum field values map must contain at least one entry',
    }),
  weight: MagniWeightSchema,
  defaultScore: NormalizedScoreSchema.optional(),
});

export const MagniNumberFieldSchema = z.object({
  type: z.literal('number'),
  min: z.number().finite().default(0),
  max: z.number().finite().default(1),
  weight: MagniWeightSchema,
  clamp: z.boolean().default(false),
  defaultScore: NormalizedScoreSchema.optional(),
});

export const MagniBooleanFieldSchema = z.object({
  type: z.literal('boolean'),
  trueScore: NormalizedScoreSchema.default(1),
  falseScore: NormalizedScoreSchema.default(0),
  weight: MagniWeightSchema,
  defaultScore: NormalizedScoreSchema.optional(),
});

export const MagniFieldSchema = z
  .discriminatedUnion('type', [
    MagniEnumFieldSchema,
    MagniNumberFieldSchema,
    MagniBooleanFieldSchema,
  ])
  .refine((field) => field.type !== 'number' || field.max > field.min, {
    message: 'number field max must be strictly greater than min',
    path: ['max'],
  });

export const MagniDefinitionSchema = z
  .record(z.string().min(1), MagniFieldSchema)
  .refine((def) => Object.keys(def).length > 0, {
    message: 'Magni definition must contain at least one field',
  });

export const MagniCutoffModeSchema = z.enum(['above', 'below']);

export const MagniCutoffSchema = z.object({
  threshold: NormalizedScoreSchema,
  mode: MagniCutoffModeSchema.default('above'),
  inclusive: z.boolean().default(true),
});

export type MagniEnumField = z.infer<typeof MagniEnumFieldSchema>;
export type MagniNumberField = z.infer<typeof MagniNumberFieldSchema>;
export type MagniBooleanField = z.infer<typeof MagniBooleanFieldSchema>;
export type MagniFieldDefinition = z.infer<typeof MagniFieldSchema>;
export type MagniFieldInput = z.input<typeof MagniFieldSchema>;
export type MagniDefinition = z.infer<typeof MagniDefinitionSchema>;
export type MagniDefinitionInput = z.input<typeof MagniDefinitionSchema>;
export type MagniCutoffMode = z.infer<typeof MagniCutoffModeSchema>;
export type MagniCutoffConfig = z.input<typeof MagniCutoffSchema>;
export type NormalizedMagniCutoffConfig = z.infer<typeof MagniCutoffSchema>;

export interface MagniFieldScore {
  raw: number;
  weight: number;
  weighted: number;
}

export interface MagniCandidateInput<TPayload = Record<string, unknown>> {
  id: string;
  attributes: Record<string, unknown>;
  payload?: TPayload;
}

export interface MagniScoredItem<TPayload = Record<string, unknown>> {
  id: string;
  score: number;
  fieldScores: Record<string, MagniFieldScore>;
  attributes: Record<string, unknown>;
  payload?: TPayload;
}

export interface MagniScoreBatchResult<TPayload = Record<string, unknown>> {
  scored: Array<MagniScoredItem<TPayload>>;
  admitted: Array<MagniScoredItem<TPayload>>;
  filteredOut: Array<MagniScoredItem<TPayload>>;
  cutoff: NormalizedMagniCutoffConfig | null;
}

export interface MagniValidationResult<T = Record<string, unknown>> {
  valid: boolean;
  data?: T;
  errors: string[];
}

export interface MagniScorer {
  readonly definition: Readonly<MagniDefinition>;
  readonly candidateSchema: z.ZodObject<Record<string, z.ZodTypeAny>>;
  validateCandidate(attributes: unknown): MagniValidationResult<Record<string, unknown>>;
  score<TPayload = Record<string, unknown>>(
    candidate: MagniCandidateInput<TPayload>,
  ): MagniScoredItem<TPayload>;
  scoreMany<TPayload = Record<string, unknown>>(
    candidates: ReadonlyArray<MagniCandidateInput<TPayload>>,
    options?: { cutoff?: MagniCutoffConfig | null },
  ): MagniScoreBatchResult<TPayload>;
  filterByCutoff<T extends { score: number }>(
    items: ReadonlyArray<T>,
    cutoff?: MagniCutoffConfig | null,
  ): {
    admitted: T[];
    filteredOut: T[];
    cutoff: NormalizedMagniCutoffConfig | null;
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function formatZodErrors(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    return `${path}${issue.message}`;
  });
}

/**
 * Dynamically build a strict Zod schema for candidate attribute objects
 * conforming to a parsed Magni definition.
 */
export function buildMagniCandidateSchema(
  definition: MagniDefinition,
): z.ZodObject<Record<string, z.ZodTypeAny>> {
  const shape: Record<string, z.ZodTypeAny> = {};

  for (const [fieldName, fieldDef] of Object.entries(definition)) {
    let fieldSchema: z.ZodTypeAny;

    if (fieldDef.type === 'enum') {
      const allowedKeys = Object.keys(fieldDef.values);
      fieldSchema = z
        .string()
        .refine((val) => Object.prototype.hasOwnProperty.call(fieldDef.values, val), {
          message: `Expected one of [${allowedKeys.join(', ')}]`,
        });
    } else if (fieldDef.type === 'number') {
      let numSchema = z.number().finite();
      if (!fieldDef.clamp) {
        numSchema = numSchema.min(fieldDef.min).max(fieldDef.max);
      }
      fieldSchema = numSchema;
    } else {
      fieldSchema = z.boolean();
    }

    shape[fieldName] =
      fieldDef.defaultScore !== undefined ? fieldSchema.optional() : fieldSchema;
  }

  return z.object(shape);
}

/**
 * Filter already-scored items against a Magni cutoff threshold.
 * Items that pass the cutoff are admitted into the YangZ Router Engine.
 */
export function filterMagniScoredItems<T extends { score: number }>(
  items: ReadonlyArray<T>,
  cutoff?: MagniCutoffConfig | null,
): {
  admitted: T[];
  filteredOut: T[];
  cutoff: NormalizedMagniCutoffConfig | null;
} {
  if (!cutoff) {
    return {
      admitted: [...items],
      filteredOut: [],
      cutoff: null,
    };
  }

  const parsedCutoff = MagniCutoffSchema.parse(cutoff);
  const admitted: T[] = [];
  const filteredOut: T[] = [];

  for (const item of items) {
    const passes =
      parsedCutoff.mode === 'above'
        ? parsedCutoff.inclusive
          ? item.score >= parsedCutoff.threshold
          : item.score > parsedCutoff.threshold
        : parsedCutoff.inclusive
          ? item.score <= parsedCutoff.threshold
          : item.score < parsedCutoff.threshold;

    if (passes) {
      admitted.push(item);
    } else {
      filteredOut.push(item);
    }
  }

  return {
    admitted,
    filteredOut,
    cutoff: parsedCutoff,
  };
}

/**
 * Create a Zod-validated Magni Scorer Engine instance from a declarative field definition.
 */
export function createMagniScorer(rawDefinition: MagniDefinitionInput): MagniScorer {
  const definition = Object.freeze(MagniDefinitionSchema.parse(rawDefinition));
  const candidateSchema = buildMagniCandidateSchema(definition);

  function validateCandidate(attributes: unknown): MagniValidationResult<Record<string, unknown>> {
    const parsed = candidateSchema.safeParse(attributes);
    if (!parsed.success) {
      return {
        valid: false,
        errors: formatZodErrors(parsed.error),
      };
    }
    return {
      valid: true,
      data: parsed.data,
      errors: [],
    };
  }

  function score<TPayload = Record<string, unknown>>(
    candidate: MagniCandidateInput<TPayload>,
  ): MagniScoredItem<TPayload> {
    if (!candidate || typeof candidate.id !== 'string' || candidate.id.trim().length === 0) {
      throw new Error('Magni candidate requires a non-empty string id.');
    }

    const parsedAttrs = candidateSchema.parse(candidate.attributes);
    const fieldScores: Record<string, MagniFieldScore> = {};
    let weightedSum = 0;
    let totalWeight = 0;

    for (const [fieldName, fieldDef] of Object.entries(definition)) {
      const value = parsedAttrs[fieldName];
      let raw: number;

      if (value === undefined) {
        raw = fieldDef.defaultScore ?? 0;
      } else if (fieldDef.type === 'enum') {
        raw = fieldDef.values[value as string] ?? fieldDef.defaultScore ?? 0;
      } else if (fieldDef.type === 'number') {
        const numeric = value as number;
        const normalized = (numeric - fieldDef.min) / (fieldDef.max - fieldDef.min);
        raw = clamp01(normalized);
      } else {
        raw = (value as boolean) ? fieldDef.trueScore : fieldDef.falseScore;
      }

      raw = Number(clamp01(raw).toFixed(6));
      const weighted = Number((raw * fieldDef.weight).toFixed(6));
      fieldScores[fieldName] = {
        raw,
        weight: fieldDef.weight,
        weighted,
      };
      weightedSum += raw * fieldDef.weight;
      totalWeight += fieldDef.weight;
    }

    const composite = totalWeight > 0 ? clamp01(weightedSum / totalWeight) : 0;

    return {
      id: candidate.id,
      score: Number(composite.toFixed(6)),
      fieldScores,
      attributes: parsedAttrs,
      payload: candidate.payload,
    };
  }

  function scoreMany<TPayload = Record<string, unknown>>(
    candidates: ReadonlyArray<MagniCandidateInput<TPayload>>,
    options?: { cutoff?: MagniCutoffConfig | null },
  ): MagniScoreBatchResult<TPayload> {
    const scored = candidates.map((candidate) => score(candidate));
    const filtered = filterMagniScoredItems(scored, options?.cutoff ?? null);
    return {
      scored,
      admitted: filtered.admitted,
      filteredOut: filtered.filteredOut,
      cutoff: filtered.cutoff,
    };
  }

  return {
    definition,
    candidateSchema,
    validateCandidate,
    score,
    scoreMany,
    filterByCutoff: filterMagniScoredItems,
  };
}
