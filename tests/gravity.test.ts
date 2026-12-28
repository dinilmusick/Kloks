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
      expect(result.reasons[0]?.code).toBe(EXCLUSION_CODES.EXCLUDED_BY_RULE);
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
});
