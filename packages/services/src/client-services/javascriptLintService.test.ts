import { describe, expect, it } from 'vitest';
import { lintJavaScriptCode } from './javascriptLintService.js';
import { MonacoIdeServiceFacade } from './monacoIdeService.js';

describe('Kloks JavaScript linter and MonacoIdeService validation', () => {
  it('accepts clean JavaScript code blocks with host globals and top-level return', () => {
    const result = lintJavaScriptCode(
      `// Route MIDI note\nconst note = 60;\nemitMidi('synth-1', [0x90, note, 100]);\nreturn 1;\n`,
      { allowedGlobals: ['emitMidi'] }
    );
    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  it('flags syntax errors including unbalanced brackets', () => {
    const result = lintJavaScriptCode('const x = (1 + 2;\nreturn x;\n');
    expect(result.valid).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'js/syntax-error' && d.severity === 'error')).toBe(true);
  });

  it('flags lint issues (eval, var, ==, debugger, unreachable) without false positives in strings/comments', () => {
    const code = [
      '// var ignored = 1 == 2; eval("x"); debugger;',
      'const msg = "var x = 1 == 2; eval(1)";',
      'var count = 0;',
      'if (count == 0) {',
      '  debugger;',
      '  eval("1+1");',
      '}',
      'return count;',
      'const dead = 1;',
    ].join('\n');

    const result = lintJavaScriptCode(code);
    expect(result.valid).toBe(false);
    const codes = result.diagnostics.map((d) => d.code);
    expect(codes).toContain('js/no-var');
    expect(codes).toContain('js/eqeqeq');
    expect(codes).toContain('js/no-debugger');
    expect(codes).toContain('js/no-eval');
    expect(codes).toContain('js/no-unreachable');
    // Line 1 (comment) and line 2 (string) must not produce diagnostics
    expect(result.diagnostics.every((d) => d.startLineNumber >= 3)).toBe(true);
  });

  it('exposes lintJavaScript and validateDocument on MonacoIdeServiceFacade', async () => {
    const direct = await MonacoIdeServiceFacade.execute<
      { code: string },
      { valid: boolean; diagnostics: Array<{ code?: string }> }
    >('lintJavaScript', { code: 'var a = 1; return a;' });
    expect(direct.valid).toBe(true);
    expect(direct.diagnostics.some((d) => d.code === 'js/no-var')).toBe(true);

    const sessionId = `lint-session-${Date.now()}`;
    await MonacoIdeServiceFacade.execute('createSession', {
      sessionId,
      uri: 'inmemory://kone/block.js',
      language: 'javascript',
      value: 'eval("bad");',
    });
    const validated = await MonacoIdeServiceFacade.execute<
      { sessionId: string },
      { valid: boolean; diagnostics: Array<{ code?: string }> }
    >('validateDocument', { sessionId });
    expect(validated.valid).toBe(false);
    expect(validated.diagnostics.some((d) => d.code === 'js/no-eval')).toBe(true);
    await MonacoIdeServiceFacade.execute('disposeSession', { sessionId });
  });
});
