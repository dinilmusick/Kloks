import { describe, it, expect } from 'vitest';
import {
  GRAVITY_CONTRACT_VERSION,
  GRAVITY_DOMAINS,
  HEALTH_STATES,
  ROUTING_STATUS,
  EXCLUSION_CODES,
  BUILTIN_ROUTING_PROFILES,
  validateResourceDescriptor,
  validateRouteRequest,
  normalizeResourceDescriptor,
  createResourceDiscoveryRegistry,
  createHealthTracker,
  createProfileRegistry,
  createGravityEngine,
  evaluateHardExclusions,
  type ResourceDescriptor,
} from '@kloks/gravity';
import * as rootGravity from '@ultrst-armada/kloks/gravity';

function makeResource(overrides: Partial<ResourceDescriptor> = {}): ResourceDescriptor {
  return {
    id: overrides.id ?? 'res-alpha',
    provider: overrides.provider ?? 'daytona',
    domain: overrides.domain ?? GRAVITY_DOMAINS.COMPUTE,
    kind: overrides.kind ?? 'sandbox',
    capabilities: overrides.capabilities ?? ['rust-build', 'linux-x64'],
    region: overrides.region ?? 'us-east-1',
    costTier: overrides.costTier ?? 'standard',
    cost: overrides.cost ?? {
      unit: 'request',
      unitPriceUsd: 0.02,
      estimatedPerRequestUsd: 0.02,
    },
    quota: overrides.quota ?? {
      remaining: 80,
      limit: 100,
      unit: 'requests',
    },
    health: overrides.health ?? {
      state: HEALTH_STATES.HEALTHY,
      consecutiveFailures: 0,
    },
    latencyMs: overrides.latencyMs ?? 120,
    priority: overrides.priority ?? 50,
    tags: overrides.tags ?? ['linux', 'x64'],
    metadata: overrides.metadata ?? { arch: 'x64', memoryGb: 8 },
    ...overrides,
  };
}

describe('@kloks/gravity', () => {
  it('exports the same public surface via @kloks/gravity and @ultrst-armada/kloks/gravity', () => {
    expect(GRAVITY_CONTRACT_VERSION).toBeTypeOf('string');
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
      const leaky = makeResource({
        metadata: {
          apiKey: 'sk-live-secret-1234',
        },
      });
      const validation = validateResourceDescriptor(leaky);
      expect(validation.valid).toBe(false);
      expect(validation.errors.length).toBeGreaterThan(0);
    });

    it('rejects route requests that attempt to bypass hard exclusions', () => {
      const validation = validateRouteRequest({
        domain: GRAVITY_DOMAINS.COMPUTE,
        capability: 'rust-build',
        bypassHardExclusions: true,
      } as unknown as Parameters<typeof validateRouteRequest>[0]);
      expect(validation.valid).toBe(false);
    });
  });

  describe('discovery registry', () => {
    it('merges parallel sources, isolates failing/timed-out sources, quarantines invalid descriptors, and deduplicates deterministically', async () => {
      let nowMs = 1_700_000_000_000;
      const registry = createResourceDiscoveryRegistry({
        defaultTtlMs: 5_000,
        defaultSourceTimeoutMs: 50,
        now: () => nowMs,
      });

      let fastCalls = 0;
      registry.registerSource({
        id: 'source-a',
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
        discover: async () => [
          makeResource({ id: 'res-shared', provider: 'daytona', priority: 80 }),
          makeResource({ id: 'res-only-b', provider: 'modal', priority: 55 }),
        ],
      });

      registry.registerSource({
        id: 'source-failing',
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
      expect(first.quarantined.length).toBeGreaterThanOrEqual(1);
      expect(first.sourceErrors.length).toBeGreaterThanOrEqual(1);
      expect(fastCalls).toBe(1);

      // Cached within TTL
      const cached = await registry.discover({ domain: GRAVITY_DOMAINS.COMPUTE });
      expect(cached.resources.length).toBe(3);
      expect(fastCalls).toBe(1);

      // Expires after TTL
      nowMs += 6_000;
      await registry.discover({ domain: GRAVITY_DOMAINS.COMPUTE });
      expect(fastCalls).toBe(2);
    });
  });

  describe('hard exclusions', () => {
    it('enforces global, profile, and request exclusions including predicates and never bypasses them', async () => {
      const engine = createGravityEngine({
        globalExclusions: {
          excludedProviders: ['restricted-cloud'],
        },
      });

      const resources = [
        makeResource({ id: 'res-restricted', provider: 'restricted-cloud', priority: 100 }),
        makeResource({ id: 'res-tagged', provider: 'e2b', tags: ['deprecated'], priority: 90 }),
        makeResource({ id: 'res-allowed', provider: 'daytona', priority: 50 }),
      ];

      const decision = await engine.route({
        domain: GRAVITY_DOMAINS.COMPUTE,
        capability: 'rust-build',
        resources,
        exclusions: {
          excludedTags: ['deprecated'],
        },
      });

      expect(decision.status).toBe(ROUTING_STATUS.SELECTED);
      expect(decision.selected?.resource.id).toBe('res-allowed');
      const excludedIds = decision.excluded.map((e) => e.resource.id).sort();
      expect(excludedIds).toEqual(['res-restricted', 'res-tagged']);
    });

    it('evaluates custom predicate exclusions directly', () => {
      const resource = makeResource({ id: 'res-small', metadata: { memoryGb: 2 } });
      const result = evaluateHardExclusions(resource, {
        predicates: [
          {
            id: 'min-memory',
            reason: 'Requires at least 8GB RAM',
            test: (r) => Number(r.metadata?.memoryGb ?? 0) < 8,
          },
        ],
      });
      expect(result.excluded).toBe(true);
      expect(result.code).toBe(EXCLUSION_CODES.EXCLUDED_BY_PREDICATE);
    });
  });

  describe('profiles', () => {
    it('provides all 5 canonical domain profiles and supports non-mutating extend()', () => {
      const registry = createProfileRegistry();
      for (const domain of Object.values(GRAVITY_DOMAINS)) {
        const profile = registry.resolve({ domain });
        expect(profile).toBeDefined();
        expect(profile.domain).toBe(domain);
      }

      const custom = registry.extend('compute.default', {
        id: 'compute.rust-heavy',
        exclusions: {
          excludedProviders: ['tiny-edge'],
        },
      });
      expect(custom.id).toBe('compute.rust-heavy');
      expect(custom.domain).toBe(GRAVITY_DOMAINS.COMPUTE);
      expect(registry.get('compute.rust-heavy')?.exclusions?.excludedProviders).toContain('tiny-edge');
      expect(registry.get('compute.default')?.exclusions?.excludedProviders ?? []).not.toContain('tiny-edge');
    });
  });

  describe('health tracker', () => {
    it('tracks 401/403 sticky unhealthy, 429 cooldown, circuit breaker, and recovery', () => {
      let nowMs = 1_700_000_000_000;
      const tracker = createHealthTracker({
        cooldownMs: 10_000,
        failureThreshold: 2,
        now: () => nowMs,
      });

      // 401 -> sticky unhealthy
      tracker.recordFailure('res-auth', { statusCode: 401, message: 'unauthorized' });
      expect(tracker.getState('res-auth').state).toBe(HEALTH_STATES.UNHEALTHY);

      // 429 -> cooldown until expiry
      tracker.recordFailure('res-rl', { statusCode: 429, retryAfterMs: 5_000, message: 'rate limited' });
      expect(tracker.getState('res-rl').state).toBe(HEALTH_STATES.COOLDOWN);

      // After cooldown expiry, allowed to recover on success
      nowMs += 6_000;
      tracker.recordSuccess('res-rl', { latencyMs: 95 });
      expect(tracker.getState('res-rl').state).toBe(HEALTH_STATES.HEALTHY);

      // Consecutive 500s trip circuit breaker
      tracker.recordFailure('res-cb', { statusCode: 500, message: 'err 1' });
      tracker.recordFailure('res-cb', { statusCode: 500, message: 'err 2' });
      expect([HEALTH_STATES.COOLDOWN, HEALTH_STATES.UNHEALTHY]).toContain(
        tracker.getState('res-cb').state,
      );
    });
  });

  describe('quota, cost, soft-constraint relaxation & failover execution', () => {
    it('relaxes soft constraints when no strict match exists while respecting hard exclusions', async () => {
      const engine = createGravityEngine();
      const resources = [
        makeResource({
          id: 'res-excluded-eu',
          provider: 'blocked-provider',
          region: 'eu-west-1',
        }),
        makeResource({
          id: 'res-us-healthy',
          provider: 'daytona',
          region: 'us-east-1',
        }),
      ];

      const decision = await engine.route({
        domain: GRAVITY_DOMAINS.COMPUTE,
        capability: 'rust-build',
        resources,
        constraints: {
          region: 'eu-west-1',
        },
        exclusions: {
          excludedProviders: ['blocked-provider'],
        },
        fallback: {
          strategy: 'relax_soft_constraints',
          relaxOrder: ['region'],
        },
      });

      expect(decision.status).toBe(ROUTING_STATUS.SELECTED);
      expect(decision.selected?.resource.id).toBe('res-us-healthy');
      expect(decision.fallbackApplied).toBe(true);
    });

    it('fails over across ranked candidates on retryable 503 errors and stops on non-retryable 401 errors', async () => {
      const engine = createGravityEngine();
      const resources = [
        makeResource({ id: 'res-1', provider: 'daytona', priority: 90, latencyMs: 50 }),
        makeResource({ id: 'res-2', provider: 'e2b', priority: 70, latencyMs: 100 }),
      ];

      const attempted: string[] = [];
      const result = await engine.executeWithFallback(
        {
          domain: GRAVITY_DOMAINS.COMPUTE,
          capability: 'rust-build',
          resources,
        },
        async (resource) => {
          attempted.push(resource.id);
          if (resource.id === 'res-1') {
            const err = new Error('Service temporarily unavailable') as Error & { statusCode?: number };
            err.statusCode = 503;
            throw err;
          }
          return { builtOn: resource.id };
        },
      );

      expect(result.ok).toBe(true);
      expect(result.result).toEqual({ builtOn: 'res-2' });
      expect(attempted).toEqual(['res-1', 'res-2']);

      // Non-retryable 401 should not fail over endlessly when retryable=false
      const engine2 = createGravityEngine();
      const authAttempts: string[] = [];
      const authResult = await engine2.executeWithFallback(
        {
          domain: GRAVITY_DOMAINS.COMPUTE,
          capability: 'rust-build',
          resources,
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
