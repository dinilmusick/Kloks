import { describe, expect, it } from 'vitest';
import {
  binaryAlignedRule,
  binaryBoxBoundaryRule,
  binaryFrameBoundaryRule,
  binaryKeyframeRule,
  createBinaryKlevAdapter,
  createJavaScriptKlevAdapter,
  createKlevEngine,
  createListKlevAdapter,
  createTextKlevAdapter,
  findIsoBmffBoxBoundaries,
  findMp3FrameBoundaries,
  jsImportGroupBoundaryRule,
  jsStatementBoundaryRule,
  jsTopLevelDeclarationRule,
  listBatchMultipleRule,
  listGroupBoundaryRule,
  textParagraphRule,
  textPeriodRule,
  textSentenceRule,
  validateKlevConfig,
  type KlevAdapter,
  type KlevEstreeProgram,
} from '@kloks/klev';
import * as rootKlev from '@ultrst-armada/kloks/klev';

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function makeIsoBox(type: string, payloadBytes: number): Uint8Array {
  const size = 8 + payloadBytes;
  const buf = new Uint8Array(size);
  buf[0] = (size >>> 24) & 0xff;
  buf[1] = (size >>> 16) & 0xff;
  buf[2] = (size >>> 8) & 0xff;
  buf[3] = size & 0xff;
  for (let i = 0; i < 4; i++) {
    buf[4 + i] = type.charCodeAt(i);
  }
  for (let i = 8; i < size; i++) {
    buf[i] = (i * 7) & 0xff;
  }
  return buf;
}

function makeSyntheticMp3(frameCount: number, frameSize: number): Uint8Array {
  const id3PayloadSize = 16;
  const id3 = new Uint8Array(10 + id3PayloadSize);
  id3[0] = 0x49; // 'I'
  id3[1] = 0x44; // 'D'
  id3[2] = 0x33; // '3'
  id3[3] = 0x03; // v2.3
  id3[9] = id3PayloadSize;

  const frames: Uint8Array[] = [id3];
  for (let f = 0; f < frameCount; f++) {
    const frame = new Uint8Array(frameSize);
    frame[0] = 0xff;
    frame[1] = 0xfb;
    frame[2] = 0x90;
    frame[3] = 0x00;
    for (let i = 4; i < frameSize; i++) {
      frame[i] = (f + i) & 0x7f;
    }
    frames.push(frame);
  }
  return concatUint8Arrays(frames);
}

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

  describe('Direct user-defined cleave functions, per-call overrides, and cleaveAsync', () => {
    it('accepts a direct entity-specific cleave function without adapter boilerplate', () => {
      interface MediaTimeline {
        id: string;
        durationSec: number;
        keyframesSec: number[];
      }
      interface ClipDescriptor {
        sourceId: string;
        fromSec: number;
        toSec: number;
      }

      const timeline: MediaTimeline = {
        id: 'vid_01',
        durationSec: 120,
        keyframesSec: [20, 45, 70, 95],
      };

      const engine = createKlevEngine<MediaTimeline, ClipDescriptor>({
        entityType: 'video:timeline',
        getLength: (t) => t.durationSec,
        cleave: (t, start, end) => ({
          sourceId: t.id,
          fromSec: start,
          toSec: end,
        }),
        getCandidatePoints: (t) =>
          t.keyframesSec.map((sec) => ({
            position: sec,
            tags: ['keyframe'],
          })),
        measurers: {
          durationSec: (_t, start, end) => end - start,
        },
        cleavePointRules: [
          {
            id: 'video:keyframe_only',
            test: ({ candidate }) => candidate.tags.includes('keyframe'),
          },
        ],
      });

      const result = engine.cleave(timeline, {
        mode: 'non_symmetric',
        selectorParams: [{ id: 'dur', metric: 'durationSec', threshold: 35 }],
      });

      expect(result.adapterId).toBe('video:timeline');
      expect(result.fragments.map((f) => f.value)).toEqual([
        { sourceId: 'vid_01', fromSec: 0, toSec: 45 },
        { sourceId: 'vid_01', fromSec: 45, toSec: 95 },
        { sourceId: 'vid_01', fromSec: 95, toSec: 120 },
      ]);
      expect(result.fragments[0]!.cleavePointRuleId).toBe('video:keyframe_only');
    });

    it('allows overriding the cleave function per call', () => {
      const listEngine = createKlevEngine({
        adapter: createListKlevAdapter<number>(),
      });

      const result = listEngine.cleave(
        [10, 20, 30, 40, 50, 60],
        {
          mode: 'symmetric',
          fragmentCount: 3,
          selectorParam: 'itemCount',
        },
        {
          cleave: (items, start, end) => ({
            range: `${start}:${end}`,
            sum: items.slice(start, end).reduce((a, b) => a + b, 0),
          }),
        },
      );

      expect(result.fragments.map((f) => f.value)).toEqual([
        { range: '0:2', sum: 30 },
        { range: '2:4', sum: 70 },
        { range: '4:6', sum: 110 },
      ]);
    });

    it('supports async cleave operations, async measurers, and async rules via cleaveAsync', async () => {
      const rawBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      const engine = createKlevEngine({
        adapter: createBinaryKlevAdapter({ format: 'raw', alignmentBytes: 4 }),
      });

      const result = await engine.cleaveAsync(
        rawBytes,
        {
          mode: 'non_symmetric',
          selectorParams: [{ id: 'cost', metric: 'asyncBytes', threshold: 4 }],
        },
        {
          extraMeasurers: {
            asyncBytes: async (_buf, start, end) => Promise.resolve(end - start),
          },
          cleavePointRules: [
            {
              id: 'async:aligned4',
              test: async ({ candidate }) => Promise.resolve(candidate.position % 4 === 0),
            },
          ],
          cleave: async (buf, start, end) =>
            Promise.resolve({
              offset: start,
              length: end - start,
              checksum: Array.from(buf.subarray(start, end)).reduce((a, b) => a + b, 0),
            }),
        },
      );

      expect(result.fragments.length).toBe(3);
      expect(result.fragments.map((f) => f.value)).toEqual([
        { offset: 0, length: 4, checksum: 10 },
        { offset: 4, length: 4, checksum: 26 },
        { offset: 8, length: 4, checksum: 42 },
      ]);
      expect(result.fragments[0]!.cleavePointRuleId).toBe('async:aligned4');
    });
  });

  describe('Binary & Media adapter — MP3 frames, MP4 boxes, NAL keyframes, and byte alignment', () => {
    it('cleaves an MP3 binary buffer strictly at MPEG frame sync boundaries (never mid-ID3v2 or mid-frame)', () => {
      const mp3 = makeSyntheticMp3(6, 64);
      const detected = findMp3FrameBoundaries(mp3);
      expect(detected.length).toBe(6);

      const adapter = createBinaryKlevAdapter({ format: 'mp3' });
      const engine = createKlevEngine({
        adapter,
        cleavePointRules: [binaryFrameBoundaryRule],
      });

      const result = engine.cleave(mp3, {
        mode: 'non_symmetric',
        selectorParams: [{ id: 'bytes', metric: 'byteLength', threshold: 140 }],
      });

      expect(result.fragments.length).toBeGreaterThanOrEqual(2);
      expect(concatUint8Arrays(result.fragments.map((f) => f.value))).toEqual(mp3);

      for (let i = 0; i < result.fragments.length - 1; i++) {
        const frag = result.fragments[i]!;
        expect(frag.cleavePointRuleId).toBe('binary:frame_boundary');
        const nextFrag = result.fragments[i + 1]!;
        expect(nextFrag.value[0]).toBe(0xff);
        expect(nextFrag.value[1]).toBe(0xfb);
      }
    });

    it('cleaves an ISO BMFF / MP4 video container strictly on top-level box boundaries', () => {
      const mp4 = concatUint8Arrays([
        makeIsoBox('ftyp', 16),
        makeIsoBox('moov', 40),
        makeIsoBox('moof', 32),
        makeIsoBox('mdat', 80),
        makeIsoBox('moof', 32),
        makeIsoBox('mdat', 80),
      ]);

      const boxes = findIsoBmffBoxBoundaries(mp4);
      expect(boxes.map((b) => b.position)).toEqual([24, 72, 112, 200, 240]);

      const adapter = createBinaryKlevAdapter({ format: 'auto' });
      const engine = createKlevEngine({
        adapter,
        cleavePointRules: [binaryBoxBoundaryRule],
      });

      const result = engine.cleave(mp4, {
        mode: 'symmetric',
        fragmentCount: 3,
        selectorParam: 'byteLength',
      });

      expect(result.fragments.length).toBe(3);
      expect(concatUint8Arrays(result.fragments.map((f) => f.value))).toEqual(mp4);
      for (let i = 0; i < result.fragments.length - 1; i++) {
        expect(result.fragments[i]!.cleavePointRuleId).toBe('binary:box_boundary');
      }
    });

    it('cleaves raw video Annex-B streams at keyframe NAL markers and PCM audio at 4-byte alignment', () => {
      const nalStart = [0x00, 0x00, 0x00, 0x01, 0x65];
      const stream = concatUint8Arrays([
        Uint8Array.from([...nalStart, 1, 2, 3, 4, 5]),
        Uint8Array.from([...nalStart, 6, 7, 8, 9, 10]),
        Uint8Array.from([...nalStart, 11, 12, 13, 14, 15]),
      ]);

      const nalEngine = createKlevEngine({
        adapter: createBinaryKlevAdapter({
          format: 'raw',
          markers: [{ sequence: nalStart, tag: 'keyframe', label: 'h264_idr' }],
        }),
        cleavePointRules: [binaryKeyframeRule],
      });

      const nalRes = nalEngine.cleave(stream, {
        mode: 'non_symmetric',
        selectorParams: [{ id: 'size', metric: 'byteLength', threshold: 8 }],
      });

      expect(nalRes.fragments.length).toBe(3);
      expect(nalRes.fragments.map((f) => f.value.byteLength)).toEqual([10, 10, 10]);
      expect(nalRes.fragments[0]!.cleavePointRuleId).toBe('binary:keyframe');

      const pcm = new Uint8Array(32);
      const pcmEngine = createKlevEngine({
        adapter: createBinaryKlevAdapter({ format: 'raw', alignmentBytes: 4 }),
        cleavePointRules: [binaryAlignedRule(4)],
      });
      const pcmRes = pcmEngine.cleave(pcm, {
        mode: 'symmetric',
        fragmentCount: 3,
        selectorParam: 'byteLength',
      });
      for (const frag of pcmRes.fragments) {
        expect(frag.value.byteLength % 4).toBe(0);
      }
    });
  });

  describe('List & Collection adapter — weighted partitioning, group preservation, and batch multiples', () => {
    it('partitions a weighted list while keeping grouped records intact', () => {
      interface OrderLine {
        orderId: string;
        sku: string;
        cost: number;
      }

      const lines: OrderLine[] = [
        { orderId: 'ord-1', sku: 'A', cost: 40 },
        { orderId: 'ord-1', sku: 'B', cost: 35 },
        { orderId: 'ord-2', sku: 'C', cost: 20 },
        { orderId: 'ord-2', sku: 'D', cost: 50 },
        { orderId: 'ord-3', sku: 'E', cost: 30 },
      ];

      const adapter = createListKlevAdapter<OrderLine>({
        itemWeight: (line) => line.cost,
        getGroupKey: (line) => line.orderId,
      });

      const engine = createKlevEngine({
        adapter,
        cleavePointRules: [listGroupBoundaryRule((l) => l.orderId)],
      });

      const result = engine.cleave(lines, {
        mode: 'non_symmetric',
        selectorParams: [{ id: 'cost', metric: 'totalWeight', threshold: 30 }],
      });

      expect(result.fragments.length).toBe(3);
      expect(result.fragments[0]!.value.map((x) => x.orderId)).toEqual(['ord-1', 'ord-1']);
      expect(result.fragments[1]!.value.map((x) => x.orderId)).toEqual(['ord-2', 'ord-2']);
      expect(result.fragments[2]!.value.map((x) => x.orderId)).toEqual(['ord-3']);
      expect(result.fragments[0]!.cleavePointRuleId).toBe('list:group_boundary');
    });

    it('enforces fixed batch multiples via listBatchMultipleRule', () => {
      const items = Array.from({ length: 18 }, (_, i) => i + 1);
      const engine = createKlevEngine({
        adapter: createListKlevAdapter<number>(),
        cleavePointRules: [listBatchMultipleRule<number>(4)],
      });

      const result = engine.cleave(items, {
        mode: 'non_symmetric',
        selectorParams: [{ id: 'n', metric: 'itemCount', threshold: 5 }],
      });

      expect(result.fragments.map((f) => f.value.length)).toEqual([8, 8, 2]);
      expect(result.fragments[0]!.cleavePointRuleId).toBe('list:batch_multiple:4');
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
      expect(result.fragments.map((f) => f.value).join('')).toBe(sampleText);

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

      const result = engine.cleave(sampleText, {
        mode: 'non_symmetric',
        submode: 'any',
        selectorParams: [{ id: 'words', metric: 'wordCount', threshold: 4 }],
      });

      expect(result.mode).toBe('non_symmetric');
      expect(result.fragments.length).toBe(5);
      expect(result.fragments.map((f) => f.value).join('')).toBe(sampleText);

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

      for (const frag of result.fragments) {
        const opens = (frag.value.match(/\{/g) ?? []).length;
        const closes = (frag.value.match(/\}/g) ?? []).length;
        expect(opens).toBe(closes);
      }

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

    it('re-exports universal Klev Engine and all adapters cleanly from @ultrst-armada/kloks/klev', () => {
      expect(rootKlev.createKlevEngine).toBe(createKlevEngine);
      expect(rootKlev.createBinaryKlevAdapter).toBe(createBinaryKlevAdapter);
      expect(rootKlev.createListKlevAdapter).toBe(createListKlevAdapter);
      expect(rootKlev.createTextKlevAdapter).toBe(createTextKlevAdapter);
      expect(rootKlev.createJavaScriptKlevAdapter).toBe(createJavaScriptKlevAdapter);
      expect(rootKlev.validateKlevConfig).toBe(validateKlevConfig);
    });
  });
});
