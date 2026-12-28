import { describe, it, expect } from 'vitest';
import {
  GRAVITY_CONTRACT_VERSION,
  GRAVITY_DOMAINS,
  HEALTH_STATES,
  ROUTING_STATUS,
  EXCLUSION_CODES,
  FALLBACK_STRATEGIES,
  BUILTIN_ROUTING_PROFILES,
  validateResourceDescriptor,
  validateRouteRequest,
  normalizeResourceDescriptor,
  createResourceDiscoveryRegistry,
  createHealthTracker,
  evaluateHealth,
  createProfileRegistry,
  createGravityEngine,
  evaluateHardExclusions,
  createMagniScorer,
  createYangZRouter,
  computeYangZProbabilities,
  YANGZ_ROUTING_MODES,
  YANGZ_FALLBACK_BEHAVIOURS,
  type ResourceDescriptor,
  type RouteRequest,
} from '@kloks/gravity';
import * as rootGravity from '@ultrst-armada/kloks/gravity';

function makeResource(overrides: Partial<ResourceDescriptor> = {}): ResourceDescriptor {
  return {
    id: overrides.id ?? 'res-alpha',
    provider: overrides.provider ?? 'daytona',
    domain: overrides.domain ?? GRAVITY_DOMAINS.COMPUTE,
    capabilities: overrides.capabilities ?? ['rust-build', 'linux-x64'],
    region: overrides.region ?? 'us-east-1',
    tier: overrides.tier ?? 'standard',
    cost: overrides.cost ?? {
      tier: 'standard',
      currency: 'USD',
      fixedPerCall: 0.02,
    },
    quotas: overrides.quotas ?? {
      metrics: {
        requests: {
          limit: 100,
          used: 20,
          remaining: 80,
        },
      },
    },
    health: overrides.health ?? {
      state: HEALTH_STATES.HEALTHY,
      latencyMs: 120,
      consecutiveFailures: 0,
    },
    specs: overrides.specs ?? {
      platform: 'linux',
      arch: 'x64',
      cpuCores: 4,
      memoryGb: 8,
    },
    priority: overrides.priority ?? 50,
    tags: overrides.tags ?? ['linux', 'x64'],
    metadata: overrides.metadata ?? { env: 'prod' },
    ...overrides,
  };
}

describe('@kloks/gravity', () => {
  it('exports the same public surface via @kloks/gravity and @ultrst-armada/kloks/gravity', () => {
    expect(GRAVITY_CONTRACT_VERSION).toBe('gravity.v1');
    expect(rootGravity.createGravityEngine).toBe(createGravityEngine);
    expect(rootGravity.BUILTIN_ROUTING_PROFILES).toBe(BUILTIN_ROUTING_PROFILES);
    expect(rootGravity.createMagniScorer).toBe(createMagniScorer);
    expect(rootGravity.createYangZRouter).toBe(createYangZRouter);
  });

  describe('contract validation & secret hygiene', () => {
    it('accepts a valid normalized resource descriptor', () => {
      const resource = normalizeResourceDescriptor(makeResource());
      const validation = validateResourceDescriptor(resource);
      expect(validation.valid).toBe(true);
      expect(validation.errors).toHaveLength(0);
    });

    it('rejects descriptors containing secret-like credential fields', () => {
      const leaky = {
        ...makeResource(),
        apiKey: 'sk-live-secret-1234',
      } as unknown as ResourceDescriptor;
      const validation = validateResourceDescriptor(leaky);
      expect(validation.valid).toBe(false);
      expect(validation.errors.length).toBeGreaterThan(0);
    });

    it('rejects route requests whose fallback attempts to bypass hard exclusions', () => {
      const validation = validateRouteRequest({
        domain: GRAVITY_DOMAINS.COMPUTE,
        fallback: {
          strategy: FALLBACK_STRATEGIES.ORDERED_RANKED,
          bypassHardExclusions: true,
        },
      } as unknown as RouteRequest);
      expect(validation.valid).toBe(false);
      expect(validation.errors.length).toBeGreaterThan(0);
    });
  });

  describe('discovery registry', () => {
    it('merges parallel sources, isolates failing sources, quarantines invalid descriptors, and caches within TTL', async () => {
      let nowMs = 1_700_000_000_000;
      const registry = createResourceDiscoveryRegistry({
        cacheTtlMs: 5_000,
        defaultTimeoutMs: 50,
        clock: () => nowMs,
      });

      let fastCalls = 0;
      registry.registerSource({
        id: 'source-a',
        domains: [GRAVITY_DOMAINS.COMPUTE],
        priority: 10,
        discover: async () => {
          fastCalls += 1;
          return [
            makeResource({ id: 'res-shared', provider: 'daytona', priority: 40 }),
            makeResource({ id: 'res-only-a', provider: 'e2b', priority: 60 }),
            { id: '', provider: '' } as unknown as ResourceDescriptor,
          ];
        },
      });

      registry.registerSource({
        id: 'source-b',
        domains: [GRAVITY_DOMAINS.COMPUTE],
        priority: 20,
        discover: async () => [
          makeResource({ id: 'res-shared', provider: 'daytona', priority: 80 }),
          makeResource({ id: 'res-only-b', provider: 'modal', priority: 55 }),
        ],
      });

      registry.registerSource({
        id: 'source-failing',
        domains: [GRAVITY_DOMAINS.COMPUTE],
        discover: async () => {
          throw new Error('upstream unavailable');
        },
      });

      const first = await registry.discover({ domain: GRAVITY_DOMAINS.COMPUTE });
      expect(first.resources.map((r) => r.id).sort()).toEqual([
        'res-only-a',
        'res-only-b',
        'res-shared',
      ]);
      expect(first.invalidResources.length).toBeGreaterThanOrEqual(1);
      expect(first.sourceErrors.length).toBeGreaterThanOrEqual(1);
      expect(first.cacheHit).toBe(false);
      expect(fastCalls).toBe(1);

      // Discovery does not cache errored snapshots; unregister failing source to verify TTL caching
      registry.unregisterSource('source-failing');
      const healthy = await registry.discover({ domain: GRAVITY_DOMAINS.COMPUTE });
      expect(healthy.cacheHit).toBe(false);
      expect(healthy.sourceErrors).toHaveLength(0);
      expect(fastCalls).toBe(2);

      // Cached within TTL
      const cached = await registry.discover({ domain: GRAVITY_DOMAINS.COMPUTE });
      expect(cached.cacheHit).toBe(true);
      expect(cached.resources.length).toBe(3);
      expect(fastCalls).toBe(2);

      // Expires after TTL
      nowMs += 6_000;
      const refreshed = await registry.discover({ domain: GRAVITY_DOMAINS.COMPUTE });
      expect(refreshed.cacheHit).toBe(false);
      expect(fastCalls).toBe(3);
    });
  });

  describe('hard exclusions', () => {
    it('enforces global and request hard exclusions and never bypasses them', async () => {
      const engine = createGravityEngine({
        globalHardExclusions: {
          excludedProviders: ['restricted-cloud'],
        },
      });

      const candidates = [
        makeResource({ id: 'res-restricted', provider: 'restricted-cloud', priority: 100 }),
        makeResource({ id: 'res-tagged', provider: 'e2b', tags: ['deprecated'], priority: 90 }),
        makeResource({ id: 'res-allowed', provider: 'daytona', priority: 50 }),
      ];

      const decision = await engine.route({
        domain: GRAVITY_DOMAINS.COMPUTE,
        candidates,
        requirements: { capabilities: ['rust-build'] },
        exclusions: {
          excludedTags: ['deprecated'],
        },
      });

      expect(decision.status).toBe(ROUTING_STATUS.ROUTED);
      expect(decision.selected?.resource.id).toBe('res-allowed');
      const excludedIds = decision.excludedCandidates.map((e) => e.resource.id).sort();
      expect(excludedIds).toEqual(['res-restricted', 'res-tagged']);
    });

    it('evaluates custom predicate exclusion rules directly', () => {
      const resource = normalizeResourceDescriptor(
        makeResource({ id: 'res-small', specs: { memoryGb: 2 } }),
      );
      const result = evaluateHardExclusions(
        resource,
        { domain: GRAVITY_DOMAINS.COMPUTE },
        [
          {
            source: 'request',
            policy: {
              rules: [
                {
                  id: 'min-memory',
                  reason: 'Requires at least 8GB RAM',
                  predicate: (r) => Number(r.specs?.memoryGb ?? 0) < 8,
                },
              ],
            },
          },
        ],
      );
      expect(result.excluded).toBe(true);
      expect(result.reasons[0]?.code).toBe(EXCLUSION_CODES.HARD_EXCLUSION_RULE);
    });
  });

  describe('profiles', () => {
    it('provides all 5 canonical domain profiles and supports non-mutating extend()', () => {
      const registry = createProfileRegistry();
      for (const domain of Object.values(GRAVITY_DOMAINS)) {
        const profile = registry.getDefaultForDomain(domain);
        expect(profile).not.toBeNull();
        expect(profile?.domain).toBe(domain);
      }

      const custom = registry.extend('compute.default', {
        id: 'compute.rust-heavy',
        hardExclusions: {
          excludedProviders: ['tiny-edge'],
        },
      });
      expect(custom.id).toBe('compute.rust-heavy');
      expect(custom.domain).toBe(GRAVITY_DOMAINS.COMPUTE);
      expect(registry.get('compute.rust-heavy')?.hardExclusions?.excludedProviders).toContain(
        'tiny-edge',
      );
      expect(
        registry.get('compute.default')?.hardExclusions?.excludedProviders ?? [],
      ).not.toContain('tiny-edge');
    });
  });

  describe('health tracker', () => {
    it('tracks 401/403 sticky unhealthy, 429 rate-limit cooldown, circuit breaker, and half-open recovery', () => {
      let nowMs = 1_700_000_000_000;
      const tracker = createHealthTracker({
        baseCooldownMs: 5_000,
        circuitFailureThreshold: 2,
        clock: () => nowMs,
      });

      // 401 -> sticky unhealthy
      tracker.recordFailure('res-auth', { statusCode: 401, message: 'unauthorized' });
      expect(tracker.getState('res-auth')?.state).toBe(HEALTH_STATES.UNHEALTHY);

      // 429 -> rate_limited until cooldown expiry
      tracker.recordFailure('res-rl', {
        statusCode: 429,
        retryAfterSeconds: 5,
        message: 'rate limited',
      });
      expect(tracker.getState('res-rl')?.state).toBe(HEALTH_STATES.RATE_LIMITED);

      // After cooldown expiry, evaluateHealth transitions to degraded (half-open probe)
      nowMs += 6_000;
      const halfOpen = evaluateHealth(
        normalizeResourceDescriptor(makeResource({ id: 'res-rl' })),
        { allowDegraded: true },
        { now: nowMs, healthTracker: tracker },
      );
      expect(halfOpen.effectiveState).toBe(HEALTH_STATES.DEGRADED);
      expect(halfOpen.eligible).toBe(true);

      // Success restores healthy
      tracker.recordSuccess('res-rl', { latencyMs: 95 });
      expect(tracker.getState('res-rl')?.state).toBe(HEALTH_STATES.HEALTHY);

      // Consecutive 500s trip circuit breaker
      tracker.recordFailure('res-cb', { statusCode: 500, message: 'err 1' });
      tracker.recordFailure('res-cb', { statusCode: 500, message: 'err 2' });
      expect(tracker.getState('res-cb')?.state).toBe(HEALTH_STATES.CIRCUIT_OPEN);
    });
  });

  describe('budget, soft-constraint relaxation & failover execution', () => {
    it('enforces cost budget caps and relaxes soft latency constraints while respecting hard exclusions', async () => {
      const engine = createGravityEngine();
      const candidates = [
        makeResource({
          id: 'res-excluded-fast',
          provider: 'blocked-provider',
          health: { state: HEALTH_STATES.HEALTHY, latencyMs: 20 },
        }),
        makeResource({
          id: 'res-over-budget',
          provider: 'expensive-cloud',
          cost: { tier: 'premium', currency: 'USD', fixedPerCall: 5.0 },
          health: { state: HEALTH_STATES.HEALTHY, latencyMs: 30 },
        }),
        makeResource({
          id: 'res-affordable-slower',
          provider: 'daytona',
          cost: { tier: 'standard', currency: 'USD', fixedPerCall: 0.05 },
          health: { state: HEALTH_STATES.HEALTHY, latencyMs: 400 },
        }),
      ];

      const decision = await engine.route({
        domain: GRAVITY_DOMAINS.COMPUTE,
        candidates,
        requirements: {
          capabilities: ['rust-build'],
          maxLatencyMs: 100,
        },
        budget: {
          maxEstimatedCost: 0.5,
        },
        exclusions: {
          excludedProviders: ['blocked-provider'],
        },
        fallback: {
          strategies: [FALLBACK_STRATEGIES.RELAX_SOFT_CONSTRAINTS],
        },
      });

      expect(decision.status).toBe(ROUTING_STATUS.FALLBACK_ROUTED);
      expect(decision.selected?.resource.id).toBe('res-affordable-slower');
      expect(decision.fallback.applied).toBe(true);
      expect(decision.fallback.relaxedConstraints).toContain('max_latency_ms');
    });

    it('fails over across ranked candidates on retryable 503 errors and stops on non-retryable 401 errors', async () => {
      const engine = createGravityEngine();
      const candidates = [
        makeResource({
          id: 'res-1',
          provider: 'daytona',
          priority: 90,
          health: { state: HEALTH_STATES.HEALTHY, latencyMs: 50 },
        }),
        makeResource({
          id: 'res-2',
          provider: 'e2b',
          priority: 70,
          health: { state: HEALTH_STATES.HEALTHY, latencyMs: 100 },
        }),
      ];

      const attempted: string[] = [];
      const result = await engine.executeWithFallback(
        {
          domain: GRAVITY_DOMAINS.COMPUTE,
          candidates,
          requirements: { capabilities: ['rust-build'] },
        },
        async (resource) => {
          attempted.push(resource.id);
          if (resource.id === 'res-1') {
            const err = new Error('Service temporarily unavailable') as Error & {
              statusCode?: number;
            };
            err.statusCode = 503;
            throw err;
          }
          return { builtOn: resource.id };
        },
      );

      expect(result.ok).toBe(true);
      expect(result.result).toEqual({ builtOn: 'res-2' });
      expect(attempted).toEqual(['res-1', 'res-2']);

      // Non-retryable 401 should stop failover immediately when retryable=false
      const engine2 = createGravityEngine();
      const authAttempts: string[] = [];
      const authResult = await engine2.executeWithFallback(
        {
          domain: GRAVITY_DOMAINS.COMPUTE,
          candidates,
          requirements: { capabilities: ['rust-build'] },
        },
        async (resource) => {
          authAttempts.push(resource.id);
          const err = new Error('Invalid credentials') as Error & {
            statusCode?: number;
            retryable?: boolean;
          };
          err.statusCode = 401;
          err.retryable = false;
          throw err;
        },
      );

      expect(authResult.ok).toBe(false);
      expect(authAttempts).toEqual(['res-1']);
    });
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

  describe('Gravity Engine integrated Magni + YangZ pipeline', () => {
    it('runs Magni scoring, cutoff admission, and YangZ round-robin strictly over admitted items', async () => {
      const engine = createGravityEngine({
        magniDefinition: {
          color: { type: 'enum', values: { red: 1, blue: 0.6, green: 0 }, weight: 0.6 },
          isCube: { type: 'boolean', weight: 0.4 },
        },
        yangzOptions: {
          mode: YANGZ_ROUTING_MODES.ROUND_ROBIN,
          fallback: {
            behaviour: YANGZ_FALLBACK_BEHAVIOURS.RETRY_NEXT_RANKED,
            maxAttempts: 2,
          },
        },
      });

      const candidates = [
        { id: 'redCube', attributes: { color: 'red', isCube: true } }, // 1.0
        { id: 'blueCube', attributes: { color: 'blue', isCube: true } }, // 0.76
        { id: 'greenFlat', attributes: { color: 'green', isCube: false } }, // 0.0 (filtered out!)
      ];
      const cutoff = { threshold: 0.5, mode: 'above' as const };

      // Round robin cycles strictly across admitted items (redCube, blueCube) and never picks greenFlat
      const r1 = engine.scoreAndRoute(candidates, { cutoff });
      const r2 = engine.scoreAndRoute(candidates, { cutoff });
      const r3 = engine.scoreAndRoute(candidates, { cutoff });

      expect(r1.scoring.filteredOut.map((i) => i.id)).toEqual(['greenFlat']);
      expect([r1.selected?.id, r2.selected?.id, r3.selected?.id]).toEqual([
        'redCube',
        'blueCube',
        'redCube',
      ]);

      // scoreAndExecute combines Magni cutoff + YangZ execution fallback
      const exec = await engine.scoreAndExecute(
        candidates,
        async (item) => {
          if (item.id === 'redCube') throw new Error('red busy');
          return `handled-by:${item.id}`;
        },
        {
          cutoff,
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
  });
});
