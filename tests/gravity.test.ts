import { describe, it, expect } from 'vitest';
import * as gravity from '@kloks/gravity';
import {
  GRAVITY_ENGINE_VERSION,
  createGravityEngine,
  createMagniScorer,
  createYangZRouter,
  computeYangZProbabilities,
  YANGZ_ROUTING_MODES,
  YANGZ_FALLBACK_BEHAVIOURS,
} from '@kloks/gravity';
import * as rootGravity from '@ultrst-armada/kloks/gravity';

describe('@kloks/gravity', () => {
  it('exports the same clean Magni + YangZ Gravity Engine surface via @kloks/gravity and @ultrst-armada/kloks/gravity', () => {
    expect(GRAVITY_ENGINE_VERSION).toBe('1.0.0');
    expect(rootGravity.GRAVITY_ENGINE_VERSION).toBe(GRAVITY_ENGINE_VERSION);
    expect(rootGravity.createGravityEngine).toBe(createGravityEngine);
    expect(rootGravity.createMagniScorer).toBe(createMagniScorer);
    expect(rootGravity.createYangZRouter).toBe(createYangZRouter);
    expect(rootGravity.computeYangZProbabilities).toBe(computeYangZProbabilities);

    // Legacy resource-routing APIs must not exist on the module surface
    const surface = gravity as Record<string, unknown>;
    expect(surface.createResourceDiscoveryRegistry).toBeUndefined();
    expect(surface.createProfileRegistry).toBeUndefined();
    expect(surface.createHealthTracker).toBeUndefined();
    expect(surface.evaluateHardExclusions).toBeUndefined();
    expect(surface.BUILTIN_ROUTING_PROFILES).toBeUndefined();
    expect(surface.GRAVITY_CONTRACT_VERSION).toBeUndefined();
  });

  describe('Magni Scorer Engine', () => {
    const boxDefinition = {
      color: {
        type: 'enum' as const,
        values: { red: 1, blue: 0.5, green: 0 },
        weight: 0.5,
      },
      warmness: {
        type: 'number' as const,
        min: 0,
        max: 1,
        weight: 0.25,
      },
      isCube: {
        type: 'boolean' as const,
        weight: 0.25,
      },
    };

    it('scores enum, number, and boolean attributes using 0-1 weights and Zod validation', () => {
      const scorer = createMagniScorer(boxDefinition);

      // greenBox { green (0 * 0.5), warmness 0 (0 * 0.25), isCube true (1 * 0.25) } => 0.25 / 1.0 = 0.25
      const greenBox = scorer.score({
        id: 'greenBox',
        attributes: { color: 'green', warmness: 0, isCube: true },
        payload: { label: 'Green Box' },
      });
      expect(greenBox.score).toBe(0.25);
      expect(greenBox.fieldScores.color).toEqual({ raw: 0, weight: 0.5, weighted: 0 });
      expect(greenBox.fieldScores.warmness).toEqual({ raw: 0, weight: 0.25, weighted: 0 });
      expect(greenBox.fieldScores.isCube).toEqual({ raw: 1, weight: 0.25, weighted: 0.25 });

      const redCube = scorer.score({
        id: 'redCube',
        attributes: { color: 'red', warmness: 1, isCube: true },
      });
      expect(redCube.score).toBe(1);

      // Zod validation rejects invalid candidate attributes
      const badEnum = scorer.validateCandidate({ color: 'purple', warmness: 0.5, isCube: true });
      expect(badEnum.valid).toBe(false);
      expect(badEnum.errors.length).toBeGreaterThan(0);

      const badRange = scorer.validateCandidate({ color: 'red', warmness: 1.5, isCube: false });
      expect(badRange.valid).toBe(false);

      // Zod validation rejects out-of-range weight in definition
      expect(() =>
        createMagniScorer({
          badField: { type: 'boolean', weight: 1.5 },
        }),
      ).toThrow();
    });

    it('filters scored candidates by above/below cutoff thresholds before YangZ routing', () => {
      const scorer = createMagniScorer(boxDefinition);
      const candidates = [
        { id: 'redCube', attributes: { color: 'red', warmness: 1, isCube: true } }, // 1.0
        { id: 'blueBox', attributes: { color: 'blue', warmness: 0.5, isCube: true } }, // 0.625
        { id: 'greenBox', attributes: { color: 'green', warmness: 0, isCube: true } }, // 0.25
        { id: 'coldGreen', attributes: { color: 'green', warmness: 0, isCube: false } }, // 0.0
      ];

      const above = scorer.scoreMany(candidates, {
        cutoff: { threshold: 0.5, mode: 'above', inclusive: true },
      });
      expect(above.admitted.map((i) => i.id)).toEqual(['redCube', 'blueBox']);
      expect(above.filteredOut.map((i) => i.id)).toEqual(['greenBox', 'coldGreen']);

      const below = scorer.scoreMany(candidates, {
        cutoff: { threshold: 0.25, mode: 'below', inclusive: true },
      });
      expect(below.admitted.map((i) => i.id)).toEqual(['greenBox', 'coldGreen']);
      expect(below.filteredOut.map((i) => i.id)).toEqual(['redCube', 'blueBox']);

      const strictlyBelow = scorer.scoreMany(candidates, {
        cutoff: { threshold: 0.25, mode: 'below', inclusive: false },
      });
      expect(strictlyBelow.admitted.map((i) => i.id)).toEqual(['coldGreen']);
    });
  });

  describe('YangZ Router Engine', () => {
    const scoredItems = [
      { id: 'item-high', score: 0.9 },
      { id: 'item-mid', score: 0.5 },
      { id: 'item-zero', score: 0 },
    ];

    it('supports highest_score, lowest_score, and round_robin modes', () => {
      const router = createYangZRouter();
      expect(
        router.select(scoredItems, { mode: YANGZ_ROUTING_MODES.HIGHEST_SCORE }).selected?.id,
      ).toBe('item-high');
      expect(
        router.select(scoredItems, { mode: YANGZ_ROUTING_MODES.LOWEST_SCORE }).selected?.id,
      ).toBe('item-zero');

      const rrRouter = createYangZRouter({ mode: YANGZ_ROUTING_MODES.ROUND_ROBIN });
      const picks = [
        rrRouter.select(scoredItems).selected?.id,
        rrRouter.select(scoredItems).selected?.id,
        rrRouter.select(scoredItems).selected?.id,
        rrRouter.select(scoredItems).selected?.id,
      ];
      expect(picks).toEqual(['item-high', 'item-mid', 'item-zero', 'item-high']);
    });

    it('computes safe proportional & inverse probabilities with epsilon flooring and softmax', () => {
      // Inverse with epsilon flooring safely handles score === 0 without NaN/Infinity
      const invEps = computeYangZProbabilities(
        scoredItems,
        YANGZ_ROUTING_MODES.PROBABILITY_INVERSE,
        { strategy: 'epsilon', epsilon: 0.01 },
      );
      const epsSum = invEps.reduce((acc, e) => acc + e.probability, 0);
      expect(epsSum).toBeCloseTo(1, 6);
      expect(invEps.find((e) => e.item.id === 'item-zero')!.probability).toBeGreaterThan(
        invEps.find((e) => e.item.id === 'item-high')!.probability,
      );

      // Proportional with softmax favors highest score and sums to 1
      const propSoftmax = computeYangZProbabilities(
        scoredItems,
        YANGZ_ROUTING_MODES.PROBABILITY_PROPORTIONAL,
        { strategy: 'softmax', temperature: 0.5 },
      );
      expect(propSoftmax.reduce((acc, e) => acc + e.probability, 0)).toBeCloseTo(1, 6);
      expect(propSoftmax[0]!.probability).toBeGreaterThan(propSoftmax[2]!.probability);

      // Inverse with softmax favors lowest score and sums to 1
      const invSoftmax = computeYangZProbabilities(
        scoredItems,
        YANGZ_ROUTING_MODES.PROBABILITY_INVERSE,
        { strategy: 'softmax', temperature: 0.5 },
      );
      expect(invSoftmax.reduce((acc, e) => acc + e.probability, 0)).toBeCloseTo(1, 6);
      expect(invSoftmax[2]!.probability).toBeGreaterThan(invSoftmax[0]!.probability);

      // Deterministic sampling via injected random()
      const detRouter = createYangZRouter({
        mode: YANGZ_ROUTING_MODES.PROBABILITY_PROPORTIONAL,
        normalization: { strategy: 'epsilon', epsilon: 1e-6 },
        random: () => 0.01,
      });
      expect(detRouter.select(scoredItems).selected?.id).toBe('item-high');
    });

    it('supports all four fallback behaviours: none, retry_exponential_decay, retry_next_ranked, retry_reroute', async () => {
      // 1. none (fail fast)
      const failFastRouter = createYangZRouter({
        mode: YANGZ_ROUTING_MODES.HIGHEST_SCORE,
        fallback: { behaviour: YANGZ_FALLBACK_BEHAVIOURS.NONE },
      });
      const failFast = await failFastRouter.execute(scoredItems, async () => {
        throw new Error('boom');
      });
      expect(failFast.ok).toBe(false);
      expect(failFast.attempts).toHaveLength(1);

      // 2. retry_exponential_decay
      const recordedDelays: number[] = [];
      const decayRouter = createYangZRouter({
        mode: YANGZ_ROUTING_MODES.HIGHEST_SCORE,
        fallback: {
          behaviour: YANGZ_FALLBACK_BEHAVIOURS.RETRY_EXPONENTIAL_DECAY,
          maxAttempts: 3,
          baseDelayMs: 10,
          decayFactor: 2,
        },
        sleep: async (ms) => {
          recordedDelays.push(ms);
        },
      });
      let decayCalls = 0;
      const decayRes = await decayRouter.execute(scoredItems, async (item) => {
        decayCalls += 1;
        if (decayCalls < 3) throw new Error('transient');
        return `ok:${item.id}`;
      });
      expect(decayRes.ok).toBe(true);
      expect(decayRes.result).toBe('ok:item-high');
      expect(recordedDelays).toEqual([10, 20]);
      expect(decayRes.attempts.map((a) => a.delayBeforeMs)).toEqual([0, 10, 20]);

      // 3. retry_next_ranked (next highest)
      const nextRankedRouter = createYangZRouter({
        mode: YANGZ_ROUTING_MODES.HIGHEST_SCORE,
        fallback: {
          behaviour: YANGZ_FALLBACK_BEHAVIOURS.RETRY_NEXT_RANKED,
          maxAttempts: 3,
        },
      });
      const nextRes = await nextRankedRouter.execute(scoredItems, async (item) => {
        if (item.id === 'item-high') throw new Error('primary failed');
        return `fallback:${item.id}`;
      });
      expect(nextRes.ok).toBe(true);
      expect(nextRes.selected?.id).toBe('item-mid');
      expect(nextRes.attempts.map((a) => a.itemId)).toEqual(['item-high', 'item-mid']);

      // 4. retry_reroute (re-runs full routing with excludeFailedOnReroute)
      const rerouteRouter = createYangZRouter({
        mode: YANGZ_ROUTING_MODES.HIGHEST_SCORE,
        fallback: {
          behaviour: YANGZ_FALLBACK_BEHAVIOURS.RETRY_REROUTE,
          maxAttempts: 3,
          excludeFailedOnReroute: true,
        },
      });
      const rerouteRes = await rerouteRouter.execute(scoredItems, async (item) => {
        if (item.id !== 'item-zero') throw new Error('try again');
        return `rerouted:${item.id}`;
      });
      expect(rerouteRes.ok).toBe(true);
      expect(rerouteRes.selected?.id).toBe('item-zero');
      expect(rerouteRes.attempts.map((a) => a.itemId)).toEqual([
        'item-high',
        'item-mid',
        'item-zero',
      ]);
    });
  });

  describe('Unified Gravity Engine (Magni + YangZ)', () => {
    const definition = {
      color: { type: 'enum' as const, values: { red: 1, blue: 0.6, green: 0 }, weight: 0.6 },
      isCube: { type: 'boolean' as const, weight: 0.4 },
    };

    const candidates = [
      { id: 'redCube', attributes: { color: 'red', isCube: true } }, // 1.0
      { id: 'blueCube', attributes: { color: 'blue', isCube: true } }, // 0.76
      { id: 'greenFlat', attributes: { color: 'green', isCube: false } }, // 0.0
    ];

    it('exposes score, scoreMany, route, and execute with defaultCutoff and per-call overrides', async () => {
      const engine = createGravityEngine({
        magniDefinition: definition,
        defaultCutoff: { threshold: 0.5, mode: 'above' },
        yangzOptions: {
          mode: YANGZ_ROUTING_MODES.ROUND_ROBIN,
          fallback: {
            behaviour: YANGZ_FALLBACK_BEHAVIOURS.RETRY_NEXT_RANKED,
            maxAttempts: 2,
          },
        },
      });

      // Single-candidate score
      expect(engine.score(candidates[0]!).score).toBe(1);

      // Batch scoring applies defaultCutoff unless overridden
      const batchDefault = engine.scoreMany(candidates);
      expect(batchDefault.admitted.map((i) => i.id)).toEqual(['redCube', 'blueCube']);
      expect(batchDefault.filteredOut.map((i) => i.id)).toEqual(['greenFlat']);

      const batchNoCutoff = engine.scoreMany(candidates, { cutoff: null });
      expect(batchNoCutoff.admitted).toHaveLength(3);

      // Round robin cycles strictly across admitted items and never picks greenFlat
      const r1 = engine.route(candidates);
      const r2 = engine.route(candidates);
      const r3 = engine.route(candidates);

      expect(r1.scoring.filteredOut.map((i) => i.id)).toEqual(['greenFlat']);
      expect([r1.selected?.id, r2.selected?.id, r3.selected?.id]).toEqual([
        'redCube',
        'blueCube',
        'redCube',
      ]);

      // execute() combines Magni cutoff + YangZ execution fallback
      const exec = await engine.execute(
        candidates,
        async (item) => {
          if (item.id === 'redCube') throw new Error('red busy');
          return `handled-by:${item.id}`;
        },
        {
          routerOptions: {
            mode: YANGZ_ROUTING_MODES.HIGHEST_SCORE,
            fallback: { behaviour: YANGZ_FALLBACK_BEHAVIOURS.RETRY_NEXT_RANKED, maxAttempts: 2 },
          },
        },
      );
      expect(exec.ok).toBe(true);
      expect(exec.result).toBe('handled-by:blueCube');
      expect(exec.scoring.admitted.map((i) => i.id)).toEqual(['redCube', 'blueCube']);
    });

    it('throws a clear error when scoring or routing without any Magni scorer or definition', () => {
      const engine = createGravityEngine();
      expect(() => engine.route(candidates)).toThrow(/Magni scorer or definition/);
    });
  });
});
