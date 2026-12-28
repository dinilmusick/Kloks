import type {
  KlevAdapter,
  KlevCandidatePoint,
  KlevCleavePointRule,
} from '../schemas.js';

/**
 * Minimal ESTree / Acorn-compatible AST node interface.
 * Compatible with `acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' })`.
 */
export interface KlevEstreeNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

export interface KlevEstreeProgram extends KlevEstreeNode {
  type: 'Program';
  body: KlevEstreeNode[];
}

export type KlevEstreeParser = (code: string) => KlevEstreeProgram;

export interface KlevJavaScriptCandidateMetadata {
  boundaryKind:
    | 'top_level_declaration'
    | 'ast_statement_boundary'
    | 'import_group_end'
    | 'block_safe_boundary';
  nodeType?: string;
  braceDepth: number;
  parenDepth: number;
  bracketDepth: number;
  insideImportGroup?: boolean;
  source: 'estree_parser' | 'structural_scanner';
}

export interface KlevJavaScriptAdapterOptions {
  /**
   * Optional Acorn-compatible ESTree parser, e.g.:
   * `(code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' })`
   * When omitted, Klev uses its built-in zero-dependency JS/TS structural analyzer.
   */
  parser?: KlevEstreeParser;
  /**
   * When true, leading/trailing whitespace is trimmed from each cleaved code fragment.
   * Defaults to `false` so concatenating fragments reproduces the original source verbatim.
   */
  trimFragments?: boolean;
  /**
   * Override default cleave point selector rules.
   */
  defaultRules?: readonly KlevCleavePointRule<
    string,
    KlevJavaScriptCandidateMetadata
  >[];
}

const DECLARATION_NODE_TYPES = new Set([
  'FunctionDeclaration',
  'ClassDeclaration',
  'VariableDeclaration',
  'ExportNamedDeclaration',
  'ExportDefaultDeclaration',
  'ExportAllDeclaration',
  'TSTypeAliasDeclaration',
  'TSInterfaceDeclaration',
  'TSEnumDeclaration',
]);

const ESTREE_COMPLEXITY_WEIGHTS: Record<string, number> = {
  ForStatement: 5,
  ForInStatement: 5,
  ForOfStatement: 5,
  WhileStatement: 5,
  DoWhileStatement: 5,
  IfStatement: 3,
  ConditionalExpression: 2,
  SwitchStatement: 3,
  SwitchCase: 2,
  TryStatement: 4,
  CatchClause: 3,
  FunctionDeclaration: 4,
  FunctionExpression: 4,
  ArrowFunctionExpression: 3,
  ClassDeclaration: 5,
  ClassExpression: 4,
  MethodDefinition: 3,
  AwaitExpression: 3,
  YieldExpression: 3,
  LogicalExpression: 2,
  CallExpression: 2,
  NewExpression: 2,
  AssignmentExpression: 1,
  VariableDeclaration: 1,
  ReturnStatement: 1,
  ThrowStatement: 2,
};

function computeEstreeNodeComplexity(node: unknown): number {
  if (!node || typeof node !== 'object') {
    return 0;
  }
  if (Array.isArray(node)) {
    let sum = 0;
    for (const item of node) {
      sum += computeEstreeNodeComplexity(item);
    }
    return sum;
  }

  const record = node as Record<string, unknown>;
  let weight = 0;
  if (typeof record.type === 'string') {
    weight += ESTREE_COMPLEXITY_WEIGHTS[record.type] ?? 0;
  }

  for (const [key, value] of Object.entries(record)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') {
      continue;
    }
    if (value && typeof value === 'object') {
      weight += computeEstreeNodeComplexity(value);
    }
  }
  return weight;
}

interface TopLevelSpan {
  start: number;
  end: number;
  nodeType: string;
  isDeclaration: boolean;
  isImport: boolean;
  complexity: number;
  source: 'estree_parser' | 'structural_scanner';
}

function estimateStructuralComplexity(codeSlice: string): number {
  // Strip comments and string literals before counting control-flow/processing constructs
  const stripped = stripCommentsAndStrings(codeSlice);
  let score = 0;

  const weightedPatterns: Array<[RegExp, number]> = [
    [/\b(?:for|while)\b/g, 5],
    [/\b(?:if|else\s+if|switch|case)\b/g, 3],
    [/\b(?:try|catch)\b/g, 4],
    [/\b(?:function|class)\b/g, 4],
    [/=>/g, 3],
    [/\b(?:await|yield)\b/g, 3],
    [/&&|\|\||\?\?/g, 2],
    [/\b(?:new|throw)\b/g, 2],
    [/[A-Za-z_$][A-Za-z0-9_$]*\s*\(/g, 2],
    [/\b(?:const|let|var|return)\b/g, 1],
  ];

  for (const [pattern, weight] of weightedPatterns) {
    const matches = stripped.match(pattern);
    if (matches) {
      score += matches.length * weight;
    }
  }

  return Math.max(score, stripped.trim().length > 0 ? 1 : 0);
}

function stripCommentsAndStrings(code: string): string {
  const out: string[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i]!;
    const next = i + 1 < len ? code[i + 1] : '';

    // Single-line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && code[i] !== '\n') {
        i++;
      }
      out.push(' ');
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(code[i] === '*' && code[i + 1] === '/')) {
        i++;
      }
      i = Math.min(len, i + 2);
      out.push(' ');
      continue;
    }

    // Single or double quoted string
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      i++;
      while (i < len && code[i] !== quote) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        i++;
      }
      i = Math.min(len, i + 1);
      out.push(' ');
      continue;
    }

    // Template literal
    if (ch === '`') {
      i++;
      while (i < len && code[i] !== '`') {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        i++;
      }
      i = Math.min(len, i + 1);
      out.push(' ');
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

function classifyStructuralSnippet(snippet: string): {
  nodeType: string;
  isDeclaration: boolean;
  isImport: boolean;
} {
  const trimmed = snippet.trimStart();
  if (/^import\b/.test(trimmed)) {
    return { nodeType: 'ImportDeclaration', isDeclaration: false, isImport: true };
  }
  if (/^export\s+default\b/.test(trimmed)) {
    return { nodeType: 'ExportDefaultDeclaration', isDeclaration: true, isImport: false };
  }
  if (/^export\b/.test(trimmed)) {
    return { nodeType: 'ExportNamedDeclaration', isDeclaration: true, isImport: false };
  }
  if (/^(?:async\s+)?function\b/.test(trimmed)) {
    return { nodeType: 'FunctionDeclaration', isDeclaration: true, isImport: false };
  }
  if (/^(?:abstract\s+)?class\b/.test(trimmed)) {
    return { nodeType: 'ClassDeclaration', isDeclaration: true, isImport: false };
  }
  if (/^(?:const|let|var)\b/.test(trimmed)) {
    return { nodeType: 'VariableDeclaration', isDeclaration: true, isImport: false };
  }
  if (/^(?:interface|type|enum)\b/.test(trimmed)) {
    return { nodeType: 'TSTypeDeclaration', isDeclaration: true, isImport: false };
  }
  return { nodeType: 'Statement', isDeclaration: false, isImport: false };
}

/**
 * Built-in zero-dependency structural scanner that discovers top-level JS/TS statement
 * and declaration spans while never splitting inside strings, template literals, comments,
 * or nested `{}` / `()` / `[]` blocks.
 */
function scanStructuralSpans(code: string): TopLevelSpan[] {
  const spans: TopLevelSpan[] = [];
  const len = code.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let spanStart = 0;

  const advanceWhitespace = (idx: number): number => {
    let cur = idx;
    while (cur < len && (code[cur] === ' ' || code[cur] === '\t' || code[cur] === '\r')) {
      cur++;
    }
    if (cur < len && code[cur] === '\n') {
      cur++;
    }
    return cur;
  };

  const pushSpan = (rawEnd: number): void => {
    const end = advanceWhitespace(rawEnd);
    const snippet = code.slice(spanStart, end);
    if (snippet.trim().length > 0) {
      const info = classifyStructuralSnippet(snippet);
      spans.push({
        start: spanStart,
        end,
        nodeType: info.nodeType,
        isDeclaration: info.isDeclaration,
        isImport: info.isImport,
        complexity: estimateStructuralComplexity(snippet),
        source: 'structural_scanner',
      });
    }
    spanStart = end;
  };

  while (i < len) {
    const ch = code[i]!;
    const next = i + 1 < len ? code[i + 1] : '';

    // Single-line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && code[i] !== '\n') {
        i++;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(code[i] === '*' && code[i + 1] === '/')) {
        i++;
      }
      i = Math.min(len, i + 2);
      continue;
    }

    // String literal
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      i++;
      while (i < len && code[i] !== quote) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        i++;
      }
      i = Math.min(len, i + 1);
      continue;
    }

    // Template literal (respects nested `${...}`)
    if (ch === '`') {
      i++;
      let exprDepth = 0;
      while (i < len) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (exprDepth === 0 && code[i] === '`') {
          i++;
          break;
        }
        if (code[i] === '$' && code[i + 1] === '{') {
          exprDepth++;
          i += 2;
          continue;
        }
        if (exprDepth > 0 && code[i] === '{') {
          exprDepth++;
        } else if (exprDepth > 0 && code[i] === '}') {
          exprDepth--;
        }
        i++;
      }
      continue;
    }

    if (ch === '{') {
      braceDepth++;
      i++;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      i++;
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        // Consume optional trailing semicolon after block/class/const object
        if (i < len && code[i] === ';') {
          i++;
        }
        // Only finalize if not followed immediately by `else`, `catch`, `finally`, or `while`
        const rest = code.slice(i).trimStart();
        if (!/^(?:else|catch|finally|while)\b/.test(rest)) {
          pushSpan(i);
          i = spanStart;
        }
      }
      continue;
    }

    if (ch === '(') {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i++;
      continue;
    }
    if (ch === '[') {
      bracketDepth++;
      i++;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i++;
      continue;
    }

    if (ch === ';' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      i++;
      pushSpan(i);
      i = spanStart;
      continue;
    }

    i++;
  }

  if (spanStart < len && code.slice(spanStart).trim().length > 0) {
    const snippet = code.slice(spanStart);
    const info = classifyStructuralSnippet(snippet);
    spans.push({
      start: spanStart,
      end: len,
      nodeType: info.nodeType,
      isDeclaration: info.isDeclaration,
      isImport: info.isImport,
      complexity: estimateStructuralComplexity(snippet),
      source: 'structural_scanner',
    });
  }

  return spans;
}

function analyzeJavaScriptSpans(
  code: string,
  parser?: KlevEstreeParser,
): TopLevelSpan[] {
  if (parser) {
    const program = parser(code);
    if (program && Array.isArray(program.body)) {
      return program.body.map((node) => {
        // Extend end past trailing newline so fragments align cleanly on lines
        let end = node.end;
        while (end < code.length && (code[end] === ' ' || code[end] === '\t' || code[end] === '\r')) {
          end++;
        }
        if (end < code.length && code[end] === '\n') {
          end++;
        }
        return {
          start: node.start,
          end,
          nodeType: node.type,
          isDeclaration: DECLARATION_NODE_TYPES.has(node.type),
          isImport: node.type === 'ImportDeclaration',
          complexity: Math.max(1, computeEstreeNodeComplexity(node)),
          source: 'estree_parser',
        };
      });
    }
  }
  return scanStructuralSpans(code);
}

/**
 * Built-in cleave point selector rule: cleave only at top-level declaration boundaries
 * (`function`, `class`, `export`, top-level `const`/`let`/`var`), preserving module logic.
 */
export const jsTopLevelDeclarationRule: KlevCleavePointRule<
  string,
  KlevJavaScriptCandidateMetadata
> = {
  id: 'js:top_level_declaration',
  description: 'Only cleave at top-level declaration boundaries outside import groups',
  priority: 100,
  test: ({ candidate }) =>
    candidate.tags.includes('top_level_declaration') &&
    candidate.metadata?.insideImportGroup !== true,
};

/**
 * Built-in cleave point selector rule: cleave at any complete top-level AST statement boundary
 * (brace/paren/bracket depth 0), never inside a function, class, or control-flow block.
 */
export const jsStatementBoundaryRule: KlevCleavePointRule<
  string,
  KlevJavaScriptCandidateMetadata
> = {
  id: 'js:statement_boundary',
  description: 'Only cleave at complete top-level statement boundaries (depth 0)',
  priority: 85,
  test: ({ candidate }) =>
    candidate.tags.includes('ast_statement_boundary') &&
    candidate.metadata?.insideImportGroup !== true,
};

/**
 * Built-in cleave point selector rule: prefer cleaving cleanly right after a contiguous block of imports.
 */
export const jsImportGroupBoundaryRule: KlevCleavePointRule<
  string,
  KlevJavaScriptCandidateMetadata
> = {
  id: 'js:import_group_boundary',
  description: 'Allow cleaving immediately after the contiguous import header',
  priority: 90,
  test: ({ candidate }) => candidate.tags.includes('import_group_end'),
};

/**
 * Built-in cleave point selector rule: guarantees depth 0 (never inside blocks, parens, strings, or comments).
 */
export const jsBlockSafeRule: KlevCleavePointRule<
  string,
  KlevJavaScriptCandidateMetadata
> = {
  id: 'js:block_safe_boundary',
  description: 'Only cleave where brace, paren, and bracket nesting depth is zero',
  priority: 60,
  test: ({ candidate }) =>
    candidate.tags.includes('block_safe_boundary') &&
    (candidate.metadata?.braceDepth ?? 0) === 0 &&
    (candidate.metadata?.parenDepth ?? 0) === 0 &&
    (candidate.metadata?.bracketDepth ?? 0) === 0,
};

function countCodeLines(slice: string): number {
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

/**
 * Creates the built-in Klev JavaScript/TypeScript code adapter.
 * Supports an optional Acorn-compatible ESTree `parser` for exact AST-based processing
 * complexity estimation, and falls back to a built-in zero-dependency structural analyzer.
 */
export function createJavaScriptKlevAdapter(
  options: KlevJavaScriptAdapterOptions = {},
): KlevAdapter<string, string, KlevJavaScriptCandidateMetadata> {
  const trimFragments = options.trimFragments ?? false;
  const cache = new Map<string, TopLevelSpan[]>();

  const getSpans = (code: string): TopLevelSpan[] => {
    const cached = cache.get(code);
    if (cached) {
      return cached;
    }
    const spans = analyzeJavaScriptSpans(code, options.parser);
    if (cache.size > 16) {
      cache.clear();
    }
    cache.set(code, spans);
    return spans;
  };

  return {
    id: 'klev:javascript',
    getLength: (code) => code.length,
    cleave: (code, start, end) => {
      const slice = code.slice(start, end);
      return trimFragments ? slice.trim() : slice;
    },
    getCandidatePoints: (code) => {
      const spans = getSpans(code);
      const candidates: KlevCandidatePoint<KlevJavaScriptCandidateMetadata>[] = [];

      for (let i = 0; i < spans.length; i++) {
        const span = spans[i]!;
        const nextSpan = spans[i + 1];
        if (span.end <= 0 || span.end >= code.length) {
          continue;
        }

        const isInsideImportGroup = Boolean(span.isImport && nextSpan?.isImport);
        const isImportGroupEnd = Boolean(span.isImport && !nextSpan?.isImport);

        const tags: string[] = ['ast_statement_boundary', 'block_safe_boundary'];
        if (span.isDeclaration) {
          tags.push('top_level_declaration');
        }
        if (isImportGroupEnd) {
          tags.push('import_group_end');
        }

        candidates.push({
          position: span.end,
          tags,
          label: span.nodeType,
          metadata: {
            boundaryKind: isImportGroupEnd
              ? 'import_group_end'
              : span.isDeclaration
                ? 'top_level_declaration'
                : 'ast_statement_boundary',
            nodeType: span.nodeType,
            braceDepth: 0,
            parenDepth: 0,
            bracketDepth: 0,
            insideImportGroup: isInsideImportGroup,
            source: span.source,
          },
        });
      }

      return candidates;
    },
    measurers: {
      astComplexity: (code, start, end) => {
        const spans = getSpans(code);
        let total = 0;
        let matched = false;
        for (const span of spans) {
          if (span.end <= start || span.start >= end) {
            continue;
          }
          matched = true;
          total += span.complexity;
        }
        return matched ? total : estimateStructuralComplexity(code.slice(start, end));
      },
      statementCount: (code, start, end) => {
        const spans = getSpans(code);
        let count = 0;
        for (const span of spans) {
          if (span.end > start && span.start < end) {
            count++;
          }
        }
        return count;
      },
      declarationCount: (code, start, end) => {
        const spans = getSpans(code);
        let count = 0;
        for (const span of spans) {
          if (span.isDeclaration && span.end > start && span.start < end) {
            count++;
          }
        }
        return count;
      },
      lineCount: (code, start, end) => countCodeLines(code.slice(start, end)),
      charCount: (_code, start, end) => Math.max(0, end - start),
    },
    defaultRules: options.defaultRules ?? [
      jsTopLevelDeclarationRule,
      jsImportGroupBoundaryRule,
      jsStatementBoundaryRule,
    ],
  };
}
