import type {
  KlevAdapter,
  KlevCandidatePoint,
  KlevCleavePointRule,
} from '../schemas.js';

export interface KlevTextCandidateMetadata {
  boundaryKind:
    | 'paragraph'
    | 'sentence'
    | 'period'
    | 'line'
    | 'clause'
    | 'word';
  delimiter?: string;
}

export interface KlevTextAdapterOptions {
  /**
   * When true, leading/trailing whitespace is trimmed from each cleaved text fragment.
   * Defaults to `false` so concatenating fragments reproduces the original string verbatim.
   */
  trimFragments?: boolean;
  /**
   * Average characters per token used by the `estimatedTokens` measurer (default: 4).
   */
  charsPerToken?: number;
  /**
   * Override the default cleave point selector rules for this adapter.
   */
  defaultRules?: readonly KlevCleavePointRule<string, KlevTextCandidateMetadata>[];
}

function countWords(slice: string): number {
  const matches = slice.match(/\S+/g);
  return matches ? matches.length : 0;
}

function countLines(slice: string): number {
  if (slice.length === 0) {
    return 0;
  }
  let lines = 1;
  for (let i = 0; i < slice.length; i++) {
    if (slice.charCodeAt(i) === 10) {
      lines++;
    }
  }
  return lines;
}

function countSentences(slice: string): number {
  const matches = slice.match(/[.!?]+(?:["')\]”’]+)?(?=\s|$)/g);
  return matches ? matches.length : 0;
}

function isDigit(ch: string | undefined): boolean {
  if (!ch) {
    return false;
  }
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch);
}

/**
 * Discovers semantic candidate cleave points across a text string:
 * paragraph breaks, sentence terminators (`.`, `!`, `?`), periods (`.`),
 * line breaks, clause delimiters, and word boundaries.
 */
export function discoverTextCandidatePoints(
  text: string,
): KlevCandidatePoint<KlevTextCandidateMetadata>[] {
  const points: KlevCandidatePoint<KlevTextCandidateMetadata>[] = [];
  const len = text.length;

  for (let i = 0; i < len; i++) {
    const ch = text[i]!;
    const prev = i > 0 ? text[i - 1] : undefined;
    const next = i + 1 < len ? text[i + 1] : undefined;

    // Sentence / period terminators (skip decimal numbers like 3.14)
    if (ch === '.' || ch === '!' || ch === '?') {
      if (ch === '.' && isDigit(prev) && isDigit(next)) {
        continue;
      }

      // Consume any immediate closing quote or bracket after the terminator
      let endIdx = i + 1;
      while (endIdx < len && /["')\]”’]/.test(text[endIdx]!)) {
        endIdx++;
      }

      if (endIdx < len && isWhitespace(text[endIdx])) {
        const tags: string[] = ['sentence_boundary'];
        if (ch === '.') {
          tags.push('period_boundary');
        }
        points.push({
          position: endIdx,
          tags,
          label: ch === '.' ? 'period' : 'sentence',
          metadata: {
            boundaryKind: ch === '.' ? 'period' : 'sentence',
            delimiter: ch,
          },
        });
      }
      continue;
    }

    // Clause delimiters followed by whitespace
    if ((ch === ',' || ch === ';' || ch === ':') && isWhitespace(next)) {
      points.push({
        position: i + 1,
        tags: ['clause_boundary'],
        label: 'clause',
        metadata: {
          boundaryKind: 'clause',
          delimiter: ch,
        },
      });
      continue;
    }

    // Line and paragraph boundaries
    if (ch === '\n') {
      if (next === '\n' || (next === '\r' && text[i + 2] === '\n')) {
        let paraEnd = i + 1;
        while (paraEnd < len && (text[paraEnd] === '\n' || text[paraEnd] === '\r')) {
          paraEnd++;
        }
        if (paraEnd < len) {
          points.push({
            position: paraEnd,
            tags: ['paragraph_boundary', 'line_boundary'],
            label: 'paragraph',
            metadata: {
              boundaryKind: 'paragraph',
              delimiter: '\n\n',
            },
          });
        }
      } else if (i + 1 < len) {
        points.push({
          position: i + 1,
          tags: ['line_boundary'],
          label: 'line',
          metadata: {
            boundaryKind: 'line',
            delimiter: '\n',
          },
        });
      }
      continue;
    }

    // Word boundary: transition from non-whitespace to whitespace
    if (!isWhitespace(ch) && isWhitespace(next)) {
      points.push({
        position: i + 1,
        tags: ['word_boundary'],
        label: 'word',
        metadata: {
          boundaryKind: 'word',
          delimiter: next,
        },
      });
    }
  }

  return points;
}

/**
 * Built-in cleave point selector rule: require a period (`.`) boundary so sentences are never severed mid-thought.
 */
export const textPeriodRule: KlevCleavePointRule<
  string,
  KlevTextCandidateMetadata
> = {
  id: 'text:period_boundary',
  description: 'Only cleave at period (.) boundaries',
  priority: 100,
  test: ({ candidate }) => candidate.tags.includes('period_boundary'),
};

/**
 * Built-in cleave point selector rule: require a sentence boundary (`.`, `!`, or `?`).
 */
export const textSentenceRule: KlevCleavePointRule<
  string,
  KlevTextCandidateMetadata
> = {
  id: 'text:sentence_boundary',
  description: 'Only cleave at sentence terminators (., !, ?)',
  priority: 95,
  test: ({ candidate }) => candidate.tags.includes('sentence_boundary'),
};

/**
 * Built-in cleave point selector rule: require a paragraph break (`\n\n`).
 */
export const textParagraphRule: KlevCleavePointRule<
  string,
  KlevTextCandidateMetadata
> = {
  id: 'text:paragraph_boundary',
  description: 'Only cleave at paragraph breaks',
  priority: 110,
  test: ({ candidate }) => candidate.tags.includes('paragraph_boundary'),
};

/**
 * Built-in cleave point selector rule: allow cleaving at newline boundaries.
 */
export const textLineRule: KlevCleavePointRule<
  string,
  KlevTextCandidateMetadata
> = {
  id: 'text:line_boundary',
  description: 'Only cleave at line breaks',
  priority: 50,
  test: ({ candidate }) => candidate.tags.includes('line_boundary'),
};

/**
 * Built-in cleave point selector rule: allow cleaving at word boundaries (never mid-word).
 */
export const textWordRule: KlevCleavePointRule<
  string,
  KlevTextCandidateMetadata
> = {
  id: 'text:word_boundary',
  description: 'Only cleave at word boundaries',
  priority: 10,
  test: ({ candidate }) => candidate.tags.includes('word_boundary'),
};

/**
 * Creates a custom cleave point rule matching a regex against the text immediately preceding the candidate position.
 */
export function createTextRegexCleaveRule(
  id: string,
  precedingPattern: RegExp,
  priority = 80,
): KlevCleavePointRule<string, KlevTextCandidateMetadata> {
  return {
    id,
    priority,
    description: `Cleave when preceding text matches ${precedingPattern.toString()}`,
    test: ({ entity, fragmentStart, candidate }) => {
      const slice = entity.slice(fragmentStart, candidate.position);
      return precedingPattern.test(slice);
    },
  };
}

/**
 * Creates the built-in Klev text adapter with word, char, line, sentence, and token measurers,
 * plus sentence-preserving default cleave point rules.
 */
export function createTextKlevAdapter(
  options: KlevTextAdapterOptions = {},
): KlevAdapter<string, string, KlevTextCandidateMetadata> {
  const trimFragments = options.trimFragments ?? false;
  const charsPerToken = Math.max(1, options.charsPerToken ?? 4);

  return {
    id: 'klev:text',
    getLength: (text) => text.length,
    cleave: (text, start, end) => {
      const slice = text.slice(start, end);
      return trimFragments ? slice.trim() : slice;
    },
    getCandidatePoints: (text) => discoverTextCandidatePoints(text),
    measurers: {
      wordCount: (text, start, end) => countWords(text.slice(start, end)),
      charCount: (_text, start, end) => Math.max(0, end - start),
      lineCount: (text, start, end) => countLines(text.slice(start, end)),
      sentenceCount: (text, start, end) => countSentences(text.slice(start, end)),
      estimatedTokens: (_text, start, end) =>
        Math.ceil(Math.max(0, end - start) / charsPerToken),
    },
    defaultRules: options.defaultRules ?? [textSentenceRule],
  };
}
