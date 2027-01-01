import { describe, expect, it } from 'vitest';
import {
  calculateBurrowUsage,
  normalizeBrainRecord,
  normalizeIntelligenceRefreshResult,
  normalizeTerraOverview,
} from './terraNeuraContracts.js';

describe('terraNeuraContracts', () => {
  it('calculates burrow usage with unavailable state when no shard reports usagePercent', () => {
    const usage = calculateBurrowUsage([
      { id: 's1', category: 'edge', status: 'active', provider_account_id: 'cf-1' },
      { id: 's2', category: 'worker', status: 'offline', provider_account_id: 'cf-1' },
    ]);
    expect(usage.totalShards).toBe(2);
    expect(usage.activeShards).toBe(1);
    expect(usage.healthyShards).toBe(1);
    expect(usage.connectedAccounts).toBe(1);
    expect(usage.byCategory).toEqual({ edge: 1, hosting: 0, container: 0, worker: 1 });
    expect(usage.usagePercent).toBeNull();
    expect(usage.usageState).toBe('unavailable');
  });

  it('normalizes terra overview so every burrow exposes usage.activeShards and linkedCapabilities', () => {
    const overview = normalizeTerraOverview({
      burrows: [{ id: 'b1', name: 'ATAVERSE', capabilities: [{ id: 'cap-1' }] }],
      shards: [{ id: 's1', burrow_id: 'b1', category: 'hosting', status: 'ready', usagePercent: 42 }],
      links: [{ id: 'cap-1', burrow_id: 'b1' }],
      accounts: [{ id: 'acc-1' }],
      nowIso: '2027-01-01T00:00:00.000Z',
    });
    expect(overview.element).toBe('terra');
    expect(overview.burrows[0].usage.activeShards).toBe(1);
    expect(overview.burrows[0].linkedCapabilities).toHaveLength(1);
    expect(overview.summary.usageState).toBe('measured');
    expect(overview.summary.usagePercent).toBe(42);
    expect(overview.summary.availableAccountCount).toBe(1);
  });

  it('normalizes neura brain records and intelligence refresh telemetry', () => {
    const brain = normalizeBrainRecord({ id: 'b1', name: 'Primary' }, '2027-01-01T00:00:00.000Z');
    expect(brain.scopeKey).toBe('brains:b1');
    expect(brain.tags).toEqual([]);

    const refresh = normalizeIntelligenceRefreshResult({
      models: [{ id: 'm1' }, { id: 'm2' }],
      providersProbed: 3,
    });
    expect(refresh.modelsSeen).toBe(2);
    expect(refresh.providersProbed).toBe(3);
  });
});
