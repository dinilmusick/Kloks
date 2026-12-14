import type {
  MonacoDiagnostic,
  MonacoValidationResult,
} from '@kloks/contracts';

export interface JavaScriptLintOptions {
  /** Host-injected global identifiers available to the code block (e.g. emitMidi, context, state). */
  allowedGlobals?: string[];
  /** Whether to treat the snippet as a function body (allowing top-level `return`). Default: true. */
  allowTopLevelReturn?: boolean;
  /** Disable specific lint rule codes if needed (e.g. ['js/no-var']). */
  disabledRules?: string[];
}

function stripCommentsAndStringsPreservingLayout(source: string): string {
  const chars = Array.from(source);
  const out: string[] = new Array(chars.length);
  let i = 0;

  while (i < chars.length) {
    const ch = chars[i];
    const next = chars[i + 1];

    // Single-line comment
    if (ch === '/' && next === '/') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < chars.length && chars[i] !== '\n') {
        out[i] = ' ';
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < chars.length) {
        if (chars[i] === '*' && chars[i + 1] === '/') {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
          break;
        }
        out[i] = chars[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    // Quoted strings and template literals
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out[i] = ' ';
      i += 1;
      while (i < chars.length) {
        const current = chars[i];
        if (current === '\\' && i + 1 < chars.length) {
          out[i] = ' ';
          out[i + 1] = chars[i + 1] === '\n' ? '\n' : ' ';
          i += 2;
          continue;
        }
        if (current === quote) {
          out[i] = ' ';
          i += 1;
          break;
        }
        out[i] = current === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    out[i] = ch;
    i += 1;
  }

  return out.join('');
}

function findUnbalancedDelimiter(source: string): MonacoDiagnostic | null {
  const stack: Array<{ ch: string; line: number; col: number }> = [];
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const closing: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

  const masked = stripCommentsAndStringsPreservingLayout(source);
  let line = 1;
  let col = 1;

  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '\n') {
      line += 1;
      col = 1;
      continue;
    }
    if (pairs[ch]) {
      stack.push({ ch, line, col });
    } else if (closing[ch]) {
      const top = stack[stack.length - 1];
      if (!top || top.ch !== closing[ch]) {
        return {
          code: 'js/syntax-error',
          severity: 'error',
          message: `Unexpected closing '${ch}' with no matching '${closing[ch]}'.`,
          startLineNumber: line,
          startColumn: col,
          endLineNumber: line,
          endColumn: col + 1,
        };
      }
      stack.pop();
    }
    col += 1;
  }

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1];
    return {
      code: 'js/syntax-error',
      severity: 'error',
      message: `Unclosed '${unclosed.ch}' (expected '${pairs[unclosed.ch]}').`,
      startLineNumber: unclosed.line,
      startColumn: unclosed.col,
      endLineNumber: unclosed.line,
      endColumn: unclosed.col + 1,
    };
  }

  return null;
}

function checkJavaScriptSyntax(source: string, options: JavaScriptLintOptions): MonacoDiagnostic | null {
  const allowTopLevelReturn = options.allowTopLevelReturn !== false;
  const safeGlobals = (options.allowedGlobals ?? []).filter((name) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name));

  try {
    if (allowTopLevelReturn) {
      // Parse only — never executes the compiled function.
      // eslint-disable-next-line no-new-func
      new Function(...safeGlobals, `'use strict';\n${source}`);
    } else {
      // eslint-disable-next-line no-new-func
      new Function(...safeGlobals, `'use strict';\n(() => {\n${source}\n});`);
    }
    return null;
  } catch (cause) {
    const delimiterIssue = findUnbalancedDelimiter(source);
    if (delimiterIssue) {
      return delimiterIssue;
    }

    const message = cause instanceof Error ? cause.message : String(cause);
    const lines = source.split('\n');
    let lineNumber = Math.max(1, lines.length);
    let columnNumber = 1;

    // Try extracting line/column if the engine provides it in stack or message
    const lineMatch = /line\s+(\d+)/i.exec(message);
    if (lineMatch) {
      const parsed = Number(lineMatch[1]);
      if (Number.isFinite(parsed) && parsed >= 1) {
        lineNumber = Math.min(lines.length, Math.max(1, parsed));
      }
    } else {
      // Binary-search prefix lines to approximate the offending line when possible
      for (let idx = lines.length - 1; idx >= 0; idx -= 1) {
        if (lines[idx].trim().length > 0) {
          lineNumber = idx + 1;
          columnNumber = Math.max(1, lines[idx].search(/\S/) + 1);
          break;
        }
      }
    }

    const targetLine = lines[lineNumber - 1] ?? '';
    return {
      code: 'js/syntax-error',
      severity: 'error',
      message: `JavaScript syntax error: ${message}`,
      startLineNumber: lineNumber,
      startColumn: columnNumber,
      endLineNumber: lineNumber,
      endColumn: Math.max(columnNumber + 1, targetLine.length + 1),
    };
  }
}

function indexToLineCol(source: string, index: number): { line: number; col: number } {
  const prefix = source.slice(0, index);
  const lines = prefix.split('\n');
  return {
    line: lines.length,
    col: (lines[lines.length - 1]?.length ?? 0) + 1,
  };
}

/**
 * Reusable Kloks JavaScript linter and syntax checker.
 * Produces canonical MonacoDiagnostic[] markers for Floks MonacoEditor and downstream apps.
 */
export function lintJavaScriptCode(
  source: string,
  options: JavaScriptLintOptions = {}
): MonacoValidationResult {
  const diagnostics: MonacoDiagnostic[] = [];
  const disabled = new Set(options.disabledRules ?? []);

  const syntaxDiagnostic = checkJavaScriptSyntax(source, options);
  if (syntaxDiagnostic) {
    diagnostics.push(syntaxDiagnostic);
  }

  const masked = stripCommentsAndStringsPreservingLayout(source);

  const pushRegexRule = (
    code: string,
    severity: MonacoDiagnostic['severity'],
    regex: RegExp,
    message: string
  ) => {
    if (disabled.has(code)) return;
    for (const match of masked.matchAll(regex)) {
      if (match.index === undefined) continue;
      const start = indexToLineCol(masked, match.index);
      const end = indexToLineCol(masked, match.index + match[0].length);
      diagnostics.push({
        code,
        severity,
        message,
        startLineNumber: start.line,
        startColumn: start.col,
        endLineNumber: end.line,
        endColumn: Math.max(start.col + 1, end.col),
      });
    }
  };

  pushRegexRule(
    'js/no-eval',
    'error',
    /\beval\s*\(/g,
    'Avoid eval(); dynamic code execution is disallowed in code blocks.'
  );
  pushRegexRule(
    'js/no-new-func',
    'error',
    /\bnew\s+Function\s*\(/g,
    'Avoid new Function(); dynamic code compilation is disallowed in code blocks.'
  );
  pushRegexRule(
    'js/no-debugger',
    'warning',
    /\bdebugger\b/g,
    'Remove debugger statement before running in production.'
  );
  pushRegexRule(
    'js/no-var',
    'warning',
    /\bvar\s+[A-Za-z_$]/g,
    'Prefer const or let instead of var.'
  );
  pushRegexRule(
    'js/eqeqeq',
    'warning',
    /(?<![=!<>])(?:==|!=)(?!=)/g,
    'Use strict equality (=== or !==) instead of loose equality.'
  );
  pushRegexRule(
    'js/no-alert',
    'warning',
    /\b(?:alert|confirm|prompt)\s*\(/g,
    'Avoid blocking browser dialogs (alert/confirm/prompt) inside code blocks.'
  );
  pushRegexRule(
    'js/no-empty-block',
    'info',
    /(?:if|else|for|while|try|catch|finally)\b[^{;]*\{\s*\}/g,
    'Empty block statement detected.'
  );

  // Unreachable statement check within lines of a block
  if (!disabled.has('js/no-unreachable')) {
    const maskedLines = masked.split('\n');
    for (let i = 0; i < maskedLines.length - 1; i += 1) {
      const currentLine = maskedLines[i].trim();
      const nextLine = maskedLines[i + 1].trim();
      if (
        /^(?:return|throw)\b[^;]*;\s*$/.test(currentLine) &&
        nextLine.length > 0 &&
        !nextLine.startsWith('}') &&
        !nextLine.startsWith('case ') &&
        !nextLine.startsWith('default:') &&
        !nextLine.startsWith('function ')
      ) {
        const startCol = Math.max(1, maskedLines[i + 1].search(/\S/) + 1);
        diagnostics.push({
          code: 'js/no-unreachable',
          severity: 'warning',
          message: 'Unreachable statement detected after return/throw.',
          startLineNumber: i + 2,
          startColumn: startCol,
          endLineNumber: i + 2,
          endColumn: maskedLines[i + 1].length + 1,
        });
      }
    }
  }

  diagnostics.sort((a, b) =>
    a.startLineNumber - b.startLineNumber || a.startColumn - b.startColumn
  );

  return {
    valid: !diagnostics.some((d) => d.severity === 'error'),
    diagnostics,
    checkedAt: Date.now(),
  };
}
