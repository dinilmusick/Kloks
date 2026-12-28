import { describe, expect, it } from 'bun:test';
import {
  KlevConfigSchema,
  KlevEngineOptionsSchema,
  createKlevEngine,
  validateKlevConfig,
  validateKlevEngineOptions,
} from '../packages/klev/src/index.js';

describe('@kloks/klev — Pure Entity-Agnostic Klev Engine', () => {
  describe('Zod Schema Validation', () => {
    it('validates symmetric and non_symmetric configs and rejects malformed configs', () => {
      expect(
        validateKlevConfig({
          mode: 'symmetric',
          fragmentCount: 3,
          selectorParam: 'units',
        }),
      ).toEqual({ valid: true, errors: [] });

      expect(
        validateKlevConfig({
          mode: 'non_symmetric',
          submode: 'all',
          selectorParams: [
            { id: 'p1', metric: 'units', threshold: 10 },
            { id: 'p2', metric: 'weight', threshold: 50, operator: 'gt' },
          ],
        }),
      ).toEqual({ valid: true, errors: [] });

      const invalidSym = validateKlevConfig({
        mode: 'symmetric',
        fragmentCount: 0,
        selectorParam: '',
      });
      expect(invalidSym.valid).toBe(false);
      expect(invalidSym.errors.length).toBeGreaterThan(0);

      const invalidNonSym = validateKlevConfig({
        mode: 'non_symmetric',
        selectorParams: [],
      });
      expect(invalidNonSym.valid).toBe(false);

      expect(() => KlevConfigSchema.parse({ mode: 'unknown' })).toThrow();
    });

    it('validates engine options via Zod', () => {
      expect(
        validateKlevEngineOptions({
          getLength: (s: string) => s.length,
          cleave: (s: string, a: number, b: number) => s.slice(a, b),
          measurers: { chars: (_s: string, a: number, b: number) => b - a },
        }).valid,
      ).toBe(true);

      expect(validateKlevEngineOptions({ getLength: 'nope' }).valid).toBe(false);
      expect(() => KlevEngineOptionsSchema.parse({})).toThrow();
    });
  });

  describe('User-Supplied Text Cleaving (No Built-in Adapter)', () => {
    const createTextEngine = () =>
      createKlevEngine<string, string>({
        entityType: 'user:text',
        getLength: (text) => text.length,
        cleave: (text, start, end) => text.slice(start, end),
        getCandidatePoints: (text) => {
          const pts: Array<{ position: number; tags: string[] }> = [];
          for (let i = 0; i < text.length; i++) {
            if (text[i] === '.') {
              pts.push({ position: i + 1, tags: ['period'] });
            } else if (text[i] === ' ') {
              pts.push({ position: i + 1, tags: ['space'] });
            }
          }
          return pts;
        },
        measurers: {
          wordCount: (text, start, end) => {
            const slice = text.slice(start, end).trim();
            return slice.length === 0 ? 0 : slice.split(/\s+/).length;
          },
          charCount: (_text, start, end) => Math.max(0, end - start),
        },
        cleavePointRules: [
          {
            id: 'period-only',
            test: ({ candidate }) => candidate.tags.includes('period'),
          },
        ],
      });

    it('symmetric mode divides text into equal target pieces snapped to periods', () => {
      const text =
        'One two three. Four five six. Seven eight nine. Ten eleven twelve. Thirteen fourteen fifteen. Sixteen seventeen eighteen.';
      const engine = createTextEngine();

      const result = engine.cleave(text, {
        mode: 'symmetric',
        fragmentCount: 3,
        selectorParam: 'wordCount',
      });

      expect(result.entityType).toBe('user:text');
      expect(result.mode).toBe('symmetric');
      expect(result.fragments.length).toBe(3);
      expect(result.fragments.map((f) => f.value).join('')).toBe(text);
      for (let i = 0; i < result.fragments.length - 1; i++) {
        expect(result.fragments[i]!.value.endsWith('.')).toBe(true);
        expect(result.fragments[i]!.cleavePointRuleId).toBe('period-only');
      }
    });

    it('non_symmetric mode opens cleave zone at wordCount threshold and waits for period', () => {
      const text =
        'Alpha beta gamma delta epsilon zeta. Eta theta iota kappa lambda mu. Short tail.';
      const engine = createTextEngine();

      const result = engine.cleave(text, {
        mode: 'non_symmetric',
        selectorParams: [{ id: 'words', metric: 'wordCount', threshold: 4 }],
      });

      expect(result.fragments.length).toBe(3);
      expect(result.fragments[0]!.value).toBe('Alpha beta gamma delta epsilon zeta.');
      expect(result.fragments[0]!.cleaveZoneStart).not.toBeNull();
      expect(result.fragments[0]!.cleavePointRuleId).toBe('period-only');
      expect(result.fragments[2]!.value.trim()).toBe('Short tail.');
      expect(result.fragments.map((f) => f.value).join('')).toBe(text);
    });

    it('supports multi-parameter any/all submodes and procedural submode transitions', () => {
      const text =
        'First sentence has five words. Second sentence has five words. Third sentence has five words. Fourth sentence has five words.';
      const engine = createTextEngine();

      const result = engine.cleave(
        text,
        {
          mode: 'non_symmetric',
          submode: 'any',
          selectorParams: [
            { id: 'words', metric: 'wordCount', threshold: 5 },
            { id: 'chars', metric: 'charCount', threshold: 60 },
          ],
        },
        {
          transitions: [
            {
              id: 'switch-to-all-after-first',
              once: true,
              when: (ctx) => ctx.fragmentIndex === 1 && ctx.state.submode === 'any',
              apply: () => ({ submode: 'all' }),
            },
          ],
        },
      );

      expect(result.transitionsApplied.length).toBe(1);
      expect(result.transitionsApplied[0]!.transitionId).toBe('switch-to-all-after-first');
      expect(result.transitionsApplied[0]!.previousSubmode).toBe('any');
      expect(result.transitionsApplied[0]!.nextSubmode).toBe('all');
      expect(result.fragments[0]!.activeSubmode).toBe('any');
      expect(result.fragments[1]!.activeSubmode).toBe('all');
      expect(result.fragments[1]!.value.length).toBeGreaterThanOrEqual(60);
      expect(result.fragments.map((f) => f.value).join('')).toBe(text);
    });
  });

  describe('User-Supplied Binary Blob Cleaving (e.g. Framed Media Bytes)', () => {
    it('cleaves arbitrary Uint8Array at user-defined frame sync markers with lossless reassembly', () => {
      const frameSize = 16;
      const frameCount = 6;
      const blob = new Uint8Array(frameSize * frameCount);
      for (let f = 0; f < frameCount; f++) {
        blob[f * frameSize] = 0xff;
        blob[f * frameSize + 1] = 0xfb;
        for (let b = 2; b < frameSize; b++) {
          blob[f * frameSize + b] = (f * 31 + b) & 0xff;
        }
      }

      const engine = createKlevEngine<Uint8Array, Uint8Array>({
        entityType: 'user:framed-binary',
        getLength: (buf) => buf.byteLength,
        cleave: (buf, start, end) => buf.subarray(start, end),
        getCandidatePoints: (buf) => {
          const pts: Array<{ position: number; tags: string[] }> = [];
          for (let i = 1; i < buf.byteLength - 1; i++) {
            if (buf[i] === 0xff && buf[i + 1] === 0xfb) {
              pts.push({ position: i, tags: ['frame_sync'] });
            }
          }
          return pts;
        },
        measurers: {
          bytes: (_buf, start, end) => end - start,
        },
        cleavePointRules: [
          {
            id: 'frame-sync-only',
            test: ({ candidate }) => candidate.tags.includes('frame_sync'),
          },
        ],
      });

      const result = engine.cleave(blob, {
        mode: 'non_symmetric',
        selectorParams: [{ id: 'size', metric: 'bytes', threshold: 20 }],
      });

      expect(result.fragments.length).toBe(3);
      for (const frag of result.fragments) {
        expect(frag.value.byteLength).toBe(32);
        expect(frag.value[0]).toBe(0xff);
        expect(frag.value[1]).toBe(0xfb);
      }

      const rebuilt = new Uint8Array(blob.byteLength);
      let offset = 0;
      for (const frag of result.fragments) {
        rebuilt.set(frag.value, offset);
        offset += frag.value.byteLength;
      }
      expect(Array.from(rebuilt)).toEqual(Array.from(blob));
    });
  });

  describe('User-Supplied Big List & Custom Entity Cleaving + Async', () => {
    it('partitions a weighted list without splitting items in the same group', () => {
      interface Job {
        id: number;
        group: string;
        cost: number;
      }

      const jobs: Job[] = [
        { id: 1, group: 'A', cost: 40 },
        { id: 2, group: 'A', cost: 35 },
        { id: 3, group: 'B', cost: 30 },
        { id: 4, group: 'B', cost: 25 },
        { id: 5, group: 'C', cost: 50 },
      ];

      const engine = createKlevEngine<Job[], Job[]>({
        entityType: 'user:job-list',
        getLength: (list) => list.length,
        cleave: (list, start, end) => list.slice(start, end),
        measurers: {
          totalCost: (list, start, end) =>
            list.slice(start, end).reduce((sum, item) => sum + item.cost, 0),
        },
        cleavePointRules: [
          {
            id: 'keep-group-intact',
            test: ({ entity, candidate }) =>
              entity[candidate.position - 1]?.group !== entity[candidate.position]?.group,
          },
        ],
      });

      const result = engine.cleave(jobs, {
        mode: 'non_symmetric',
        selectorParams: [{ id: 'cost', metric: 'totalCost', threshold: 50 }],
      });

      expect(result.fragments.length).toBe(3);
      expect(result.fragments[0]!.value.map((j) => j.group)).toEqual(['A', 'A']);
      expect(result.fragments[1]!.value.map((j) => j.group)).toEqual(['B', 'B']);
      expect(result.fragments[2]!.value.map((j) => j.group)).toEqual(['C']);
    });

    it('supports per-call cleave override and cleaveAsync for custom entities', async () => {
      interface VideoTimeline {
        id: string;
        durationSec: number;
        keyframesSec: number[];
      }

      const timeline: VideoTimeline = {
        id: 'clip-1',
        durationSec: 120,
        keyframesSec: [28, 62, 95],
      };

      const engine = createKlevEngine<
        VideoTimeline,
        { id: string; startSec: number; endSec: number }
      >({
        entityType: 'user:video-timeline',
        getLength: (v) => v.durationSec,
        cleave: (v, startSec, endSec) => ({ id: v.id, startSec, endSec }),
        getCandidatePoints: (v) =>
          v.keyframesSec.map((sec) => ({ position: sec, tags: ['keyframe'] })),
        measurers: {
          durationSec: (_v, start, end) => end - start,
        },
        cleavePointRules: [
          { id: 'keyframe-only', test: ({ candidate }) => candidate.tags.includes('keyframe') },
        ],
      });

      const syncOverride = engine.cleave(
        timeline,
        { mode: 'symmetric', fragmentCount: 2, selectorParam: 'durationSec' },
        { cleave: (v, start, end) => `${v.id}@${start}-${end}` },
      );
      expect(syncOverride.fragments.map((f) => f.value)).toEqual([
        'clip-1@0-62',
        'clip-1@62-120',
      ]);

      const asyncRes = await engine.cleaveAsync(
        timeline,
        {
          mode: 'non_symmetric',
          selectorParams: [{ id: 'dur', metric: 'asyncDur', threshold: 25 }],
        },
        {
          extraMeasurers: {
            asyncDur: async (_v, start, end) => end - start,
          },
          cleavePointRules: [
            {
              id: 'async-keyframe',
              test: async ({ candidate }) => candidate.tags.includes('keyframe'),
            },
          ],
          cleave: async (v, start, end) => ({
            uri: `media://${v.id}?t=${start},${end}`,
            span: end - start,
          }),
        },
      );

      expect(asyncRes.fragments.map((f) => f.value)).toEqual([
        { uri: 'media://clip-1?t=0,28', span: 28 },
        { uri: 'media://clip-1?t=28,62', span: 34 },
        { uri: 'media://clip-1?t=62,95', span: 33 },
        { uri: 'media://clip-1?t=95,120', span: 25 },
      ]);
    });
  });
});
