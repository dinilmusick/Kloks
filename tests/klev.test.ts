import { describe, expect, it } from 'vitest';
import {
  createJavaScriptKlevAdapter,
  createKlevEngine,
  createTextKlevAdapter,
  jsImportGroupBoundaryRule,
  jsStatementBoundaryRule,
  jsTopLevelDeclarationRule,
  textParagraphRule,
  textPeriodRule,
  textSentenceRule,
  validateKlevConfig,
  type KlevAdapter,
  type KlevEstreeProgram,
} from '@kloks/klev';
import * as rootKlev from '@ultrst-armada/kloks/klev';

describe('@kloks/klev — Klev Engine', () => {
  describe('Zod configuration validation', () => {
    it('validates symmetric and non-symmetric configs cleanly', () => {
      expect(
        validateKlevConfig({
          mode: 'symmetric',
          fragmentCount: 3,
          selectorParam: 'wordCount',
        }).valid,
      ).toBe(true);

      expect(
        validateKlevConfig({
          mode: 'non_symmetric',
          submode: 'all',
          selectorParams: [
            { id: 'words', metric: 'wordCount', threshold: 25 },
            { id: 'chars', metric: 'charCount', threshold: 120 },
          ],
        }).valid,
      ).toBe(true);

      const invalidSym = validateKlevConfig({
        mode: 'symmetric',
        fragmentCount: 0,
        selectorParam: 'wordCount',
      });
      expect(invalidSym.valid).toBe(false);
      expect(invalidSym.errors.length).toBeGreaterThan(0);

      const invalidNonSym = validateKlevConfig({
        mode: 'non_symmetric',
        selectorParams: [],
      });
      expect(invalidNonSym.valid).toBe(false);
    });
  });

  describe('Text adapter — symmetric and non-symmetric modes with period cleave rules', () => {
    const sampleText = [
      'Alpha beta gamma delta epsilon zeta.',
      'Eta theta iota kappa lambda mu.',
      'Nu xi omicron pi rho sigma.',
      'Tau upsilon phi chi psi omega.',
      'Final short tail.',
    ].join(' ');

    it('cleaves symmetrically into equal-target fragments snapped to period boundaries', () => {
      const adapter = createTextKlevAdapter();
      const engine = createKlevEngine({
        adapter,
        cleavePointRules: [textPeriodRule],
      });

      const result = engine.cleave(sampleText, {
        mode: 'symmetric',
        fragmentCount: 3,
        selectorParam: 'wordCount',
      });

      expect(result.mode).toBe('symmetric');
      expect(result.fragments.length).toBe(3);

      // Concatenating all fragments reconstructs the original text verbatim
      expect(result.fragments.map((f) => f.value).join('')).toBe(sampleText);

      // Every non-final cut ends cleanly on a period (.) rule
      for (let i = 0; i < result.fragments.length - 1; i++) {
        expect(result.fragments[i]!.cleavePointRuleId).toBe('text:period_boundary');
        expect(result.fragments[i]!.value.trimEnd().endsWith('.')).toBe(true);
      }
    });

    it('opens a cleave zone at wordCount threshold and waits for a period (.) before cleaving', () => {
      const adapter = createTextKlevAdapter();
      const engine = createKlevEngine({
        adapter,
        cleavePointRules: [textPeriodRule],
      });

      // Threshold of 4 words hits mid-sentence, so the cleave zone starts early
      // and waits until the period at the end of the sentence.
      const result = engine.cleave(sampleText, {
        mode: 'non_symmetric',
        submode: 'any',
        selectorParams: [{ id: 'words', metric: 'wordCount', threshold: 4 }],
      });

      expect(result.mode).toBe('non_symmetric');
      expect(result.fragments.length).toBe(5);
      expect(result.fragments.map((f) => f.value).join('')).toBe(sampleText);

      // Every fragment ends on a complete sentence; the last leftover fragment is shorter (3 words)
      expect(result.fragments[0]!.value.trim()).toBe(
        'Alpha beta gamma delta epsilon zeta.',
      );
      expect(result.fragments[0]!.cleavePointRuleId).toBe('text:period_boundary');
      expect(result.fragments[0]!.cleaveZoneStart).not.toBeNull();
      expect(result.fragments[0]!.cleaveZoneStart!).toBeLessThan(
        result.fragments[0]!.end,
      );
      expect(result.fragments[4]!.measurements.wordCount).toBe(3);
    });

    it('supports multi-parameter submodes ("any" vs "all")', () => {
      const adapter = createTextKlevAdapter();
      const engine = createKlevEngine({
        adapter,
        cleavePointRules: [textSentenceRule],
      });

      const params = [
        { id: 'words', metric: 'wordCount', threshold: 5 },
        { id: 'chars', metric: 'charCount', threshold: 80 },
      ];

      const anyResult = engine.cleave(sampleText, {
        mode: 'non_symmetric',
        submode: 'any',
        selectorParams: params,
      });

      const allResult = engine.cleave(sampleText, {
        mode: 'non_symmetric',
        submode: 'all',
        selectorParams: params,
      });

      // `any` triggers as soon as words >= 5 (smaller fragments); `all` waits until BOTH words >= 5 AND chars >= 80
      expect(anyResult.fragments.length).toBeGreaterThan(allResult.fragments.length);
      expect(allResult.fragments[0]!.measurements.wordCount).toBeGreaterThanOrEqual(5);
      expect(allResult.fragments[0]!.measurements.charCount).toBeGreaterThanOrEqual(80);
      expect(allResult.fragments[0]!.triggeredParamIds).toEqual(
        expect.arrayContaining(['words', 'chars']),
      );
    });

    it('supports procedural rule transitions that dynamically switch submode mid-cleave', () => {
      const adapter = createTextKlevAdapter();
      const engine = createKlevEngine({
        adapter,
        cleavePointRules: [textParagraphRule, textPeriodRule],
      });

      const result = engine.cleave(sampleText, {
        mode: 'non_symmetric',
        submode: 'any',
        selectorParams: [
          { id: 'words', metric: 'wordCount', threshold: 5 },
          { id: 'chars', metric: 'charCount', threshold: 70 },
        ],
      }, {
        transitions: [
          {
            id: 'switch-to-all-after-first-fragment',
            once: true,
            when: ({ fragmentIndex, triggeredParamIds }) =>
              fragmentIndex >= 1 && triggeredParamIds.includes('words'),
            apply: () => ({
              submode: 'all',
            }),
          },
        ],
      });

      expect(result.transitionsApplied.length).toBe(1);
      expect(result.transitionsApplied[0]!.transitionId).toBe(
        'switch-to-all-after-first-fragment',
      );
      expect(result.transitionsApplied[0]!.previousSubmode).toBe('any');
      expect(result.transitionsApplied[0]!.nextSubmode).toBe('all');

      // Fragment 0 ran under 'any', subsequent fragments ran under 'all'
      expect(result.fragments[0]!.activeSubmode).toBe('any');
      expect(result.fragments[1]!.activeSubmode).toBe('all');
      expect(result.fragments[1]!.measurements.charCount).toBeGreaterThanOrEqual(70);
    });
  });

  describe('JavaScript/TypeScript AST adapter', () => {
    const sampleCode = [
      `import { a } from './a.js';`,
      `import { b } from './b.js';`,
      ``,
      `export function computeHeavy(items: number[]) {`,
      `  let total = 0;`,
      `  for (const item of items) {`,
      `    if (item > 0) {`,
      `      total += item * 2;`,
      `    }`,
      `  }`,
      `  return total;`,
      `}`,
      ``,
      `export class Processor {`,
      `  run(values: number[]) {`,
      `    try {`,
      `      return values.map((v) => v + 1);`,
      `    } catch (err) {`,
      `      throw err;`,
      `    }`,
      `  }`,
      `}`,
      ``,
      `export function helper(x: number) {`,
      `  return x + 1;`,
      `}`,
    ].join('\n');

    it('cleaves code by astComplexity without ever splitting inside functions, classes, or import groups', () => {
      const adapter = createJavaScriptKlevAdapter();
      const engine = createKlevEngine({
        adapter,
        cleavePointRules: [
          jsTopLevelDeclarationRule,
          jsImportGroupBoundaryRule,
          jsStatementBoundaryRule,
        ],
      });

      const result = engine.cleave(sampleCode, {
        mode: 'non_symmetric',
        submode: 'any',
        selectorParams: [{ id: 'work', metric: 'astComplexity', threshold: 10 }],
      });

      expect(result.fragments.length).toBeGreaterThanOrEqual(2);
      expect(result.fragments.map((f) => f.value).join('')).toBe(sampleCode);

      // Every fragment has balanced braces (never cut mid-function or mid-class)
      for (const frag of result.fragments) {
        const opens = (frag.value.match(/\{/g) ?? []).length;
        const closes = (frag.value.match(/\}/g) ?? []).length;
        expect(opens).toBe(closes);
      }

      // Contiguous imports stay together in the first fragment
      expect(result.fragments[0]!.value).toContain(`import { a }`);
      expect(result.fragments[0]!.value).toContain(`import { b }`);
    });

    it('accepts an Acorn-compatible ESTree parser hook for exact AST boundary and complexity analysis', () => {
      const code = `function one() { return 1; }\nfunction two() { for (let i = 0; i < 3; i++) {} }\nfunction three() { return 3; }`;
      const fn1End = code.indexOf('\n');
      const fn2Start = fn1End + 1;
      const fn2End = code.indexOf('\n', fn2Start);
      const fn3Start = fn2End + 1;

      const mockAcornParser = (_src: string): KlevEstreeProgram => ({
        type: 'Program',
        start: 0,
        end: code.length,
        body: [
          {
            type: 'FunctionDeclaration',
            start: 0,
            end: fn1End,
            body: { type: 'BlockStatement', body: [{ type: 'ReturnStatement' }] },
          },
          {
            type: 'FunctionDeclaration',
            start: fn2Start,
            end: fn2End,
            body: {
              type: 'BlockStatement',
              body: [{ type: 'ForStatement', body: { type: 'BlockStatement', body: [] } }],
            },
          },
          {
            type: 'FunctionDeclaration',
            start: fn3Start,
            end: code.length,
            body: { type: 'BlockStatement', body: [{ type: 'ReturnStatement' }] },
          },
        ],
      });

      const adapter = createJavaScriptKlevAdapter({ parser: mockAcornParser });
      const engine = createKlevEngine({ adapter });

      const result = engine.cleave(code, {
        mode: 'non_symmetric',
        submode: 'any',
        selectorParams: [{ id: 'ast', metric: 'astComplexity', threshold: 5 }],
      });

      expect(result.fragments.length).toBe(3);
      expect(result.fragments[0]!.value.trim()).toBe('function one() { return 1; }');
      expect(result.fragments[0]!.candidateMetadata?.source).toBe('estree_parser');
      expect(result.fragments[1]!.value.trim()).toBe(
        'function two() { for (let i = 0; i < 3; i++) {} }',
      );
      expect(result.fragments[2]!.value.trim()).toBe('function three() { return 3; }');
    });
  });

  describe('Custom entity adapter & root package export parity', () => {
    it('supports arbitrary entity types via custom KlevAdapter', () => {
      interface LogEvent {
        weight: number;
        commitBoundary: boolean;
      }

      const logAdapter: KlevAdapter<LogEvent[], LogEvent[], { commitBoundary: boolean }> = {
        id: 'custom:log-events',
        getLength: (items) => items.length,
        cleave: (items, start, end) => items.slice(start, end),
        getCandidatePoints: (items) =>
          items.slice(0, -1).map((item, idx) => ({
            position: idx + 1,
            tags: item.commitBoundary ? ['commit'] : ['event'],
            metadata: { commitBoundary: item.commitBoundary },
          })),
        measurers: {
          totalWeight: (items, start, end) =>
            items.slice(start, end).reduce((sum, item) => sum + item.weight, 0),
        },
        defaultRules: [
          {
            id: 'log:commit_boundary',
            priority: 100,
            test: ({ candidate }) => candidate.tags.includes('commit'),
          },
        ],
      };

      const events: LogEvent[] = [
        { weight: 5, commitBoundary: false },
        { weight: 5, commitBoundary: true },
        { weight: 4, commitBoundary: false },
        { weight: 6, commitBoundary: true },
        { weight: 2, commitBoundary: false },
      ];

      const engine = createKlevEngine({ adapter: logAdapter });
      const result = engine.cleave(events, {
        mode: 'non_symmetric',
        selectorParams: [{ id: 'w', metric: 'totalWeight', threshold: 6 }],
      });

      expect(result.fragments.length).toBe(3);
      expect(result.fragments[0]!.value.length).toBe(2);
      expect(result.fragments[1]!.value.length).toBe(2);
      expect(result.fragments[2]!.value.length).toBe(1);
    });

    it('re-exports Klev Engine cleanly from @ultrst-armada/kloks/klev', () => {
      expect(rootKlev.createKlevEngine).toBe(createKlevEngine);
      expect(rootKlev.createTextKlevAdapter).toBe(createTextKlevAdapter);
      expect(rootKlev.createJavaScriptKlevAdapter).toBe(createJavaScriptKlevAdapter);
      expect(rootKlev.validateKlevConfig).toBe(validateKlevConfig);
    });
  });
});
