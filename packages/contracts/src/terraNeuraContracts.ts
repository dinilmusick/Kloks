/**
 * @file terraNeuraContracts.ts
 * @description Canonical TERRA and NEURA overview/refresh contracts and normalizers.
 * Ensures consumers (including ATAVERSE) receive complete burrow usage, linkedCapabilities,
 * valid summary.usageState ('measured' | 'unavailable'), brain records, and intelligence
 * refresh telemetry (modelsSeen, providersProbed) directly from @ultrst-armada/kloks.
 */

export type UsageState = 'measured' | 'unavailable';

export interface TerraShardCategoryCounts {
  edge: number;
  hosting: number;
  container: number;
  worker: number;
}

export interface TerraBurrowUsage {
  totalShards: number;
  activeShards: number;
  connectedAccounts: number;
  healthyShards: number;
  byCategory: TerraShardCategoryCounts;
  usagePercent: number | null;
  usageState: UsageState;
}

export interface TerraShardLike {
  id?: string;
  burrow_id?: string;
  burrowId?: string;
  category?: string;
  status?: string;
  healthStatus?: string;
  health_status?: string;
  provider_account_id?: string;
  providerAccountId?: string;
  usagePercent?: number | null;
  usage_percent?: number | null;
  [key: string]: unknown;
}

export interface TerraBurrowLike {
  id?: string;
  name?: string;
  slug?: string;
  status?: string;
  healthStatus?: string;
  health_status?: string;
  uiEnabled?: boolean;
  ui_enabled?: boolean;
  appUrl?: string;
  app_url?: string;
  coreRepoUrl?: string;
  core_repo_url?: string;
  description?: string;
  shards?: TerraShardLike[];
  linkedCapabilities?: unknown[];
  capabilities?: unknown[];
  usage?: Partial<TerraBurrowUsage>;
  [key: string]: unknown;
}

export interface TerraOverviewSummary extends TerraBurrowUsage {
  burrowCount: number;
  linkedCapabilityCount: number;
  availableAccountCount: number;
}

export interface TerraOverviewPayload {
  element: 'terra';
  unitName: 'Burrow';
  burrows: Array<
    TerraBurrowLike & {
      shards: TerraShardLike[];
      linkedCapabilities: unknown[];
      usage: TerraBurrowUsage;
    }
  >;
  accounts: unknown[];
  summary: TerraOverviewSummary;
  fetchedAt: string;
}

function isActiveShard(shard: TerraShardLike): boolean {
  const s = String(shard.status || '').toLowerCase();
  return s === 'active' || s === 'healthy' || s === 'ready' || s === 'online';
}

function isHealthyShard(shard: TerraShardLike): boolean {
  const h = String(shard.healthStatus || shard.health_status || shard.status || '').toLowerCase();
  return h === 'healthy' || h === 'ok' || h === 'ready' || h === 'active' || h === 'online';
}

function normalizeShardCategory(raw?: string): keyof TerraShardCategoryCounts | null {
  const c = String(raw || '').toLowerCase();
  if (c === 'edge' || c === 'hosting' || c === 'container' || c === 'worker') {
    return c;
  }
  return null;
}

export function calculateBurrowUsage(shards: TerraShardLike[] = []): TerraBurrowUsage {
  const list = Array.isArray(shards) ? shards.filter(Boolean) : [];
  const byCategory: TerraShardCategoryCounts = {
    edge: 0,
    hosting: 0,
    container: 0,
    worker: 0,
  };
  const accountSet = new Set<string>();
  let activeShards = 0;
  let healthyShards = 0;
  const measuredPercents: number[] = [];

  for (const shard of list) {
    if (isActiveShard(shard)) activeShards += 1;
    if (isHealthyShard(shard)) healthyShards += 1;
    const cat = normalizeShardCategory(shard.category);
    if (cat) byCategory[cat] += 1;
    const acct = shard.providerAccountId || shard.provider_account_id;
    if (typeof acct === 'string' && acct.trim()) accountSet.add(acct.trim());
    const pct =
      typeof shard.usagePercent === 'number'
        ? shard.usagePercent
        : typeof shard.usage_percent === 'number'
          ? shard.usage_percent
          : null;
    if (pct !== null && Number.isFinite(pct)) {
      measuredPercents.push(Math.max(0, Math.min(100, pct)));
    }
  }

  const usagePercent =
    measuredPercents.length > 0
      ? Math.round((measuredPercents.reduce((a, b) => a + b, 0) / measuredPercents.length) * 10) / 10
      : null;

  return {
    totalShards: list.length,
    activeShards,
    connectedAccounts: accountSet.size,
    healthyShards,
    byCategory,
    usagePercent,
    usageState: usagePercent !== null ? 'measured' : 'unavailable',
  };
}

export function normalizeTerraOverview(input: {
  burrows?: TerraBurrowLike[];
  shards?: TerraShardLike[];
  links?: Array<Record<string, unknown>>;
  accounts?: unknown[];
  nowIso?: string;
}): TerraOverviewPayload {
  const rawBurrows = Array.isArray(input.burrows) ? input.burrows : [];
  const rawShards = Array.isArray(input.shards) ? input.shards : [];
  const rawLinks = Array.isArray(input.links) ? input.links : [];
  const accounts = Array.isArray(input.accounts) ? input.accounts : [];
  const fetchedAt = input.nowIso || new Date().toISOString();

  const shardsByBurrow = new Map<string, TerraShardLike[]>();
  for (const s of rawShards) {
    const bid = (s && (s.burrowId || s.burrow_id)) as string | undefined;
    if (!bid) continue;
    if (!shardsByBurrow.has(bid)) shardsByBurrow.set(bid, []);
    shardsByBurrow.get(bid)!.push(s);
  }

  const capsByBurrow = new Map<string, unknown[]>();
  for (const l of rawLinks) {
    const bid = (l && (l.burrowId || l.burrow_id)) as string | undefined;
    if (!bid) continue;
    if (!capsByBurrow.has(bid)) capsByBurrow.set(bid, []);
    capsByBurrow.get(bid)!.push(l);
  }

  const burrows = rawBurrows.map((b) => {
    const id = typeof b.id === 'string' ? b.id : '';
    const shards = Array.isArray(b.shards) ? b.shards : id ? shardsByBurrow.get(id) || [] : [];
    const linkedCapabilities = Array.isArray(b.linkedCapabilities)
      ? b.linkedCapabilities
      : Array.isArray(b.capabilities)
        ? b.capabilities
        : id
          ? capsByBurrow.get(id) || []
          : [];
    return {
      ...b,
      shards,
      linkedCapabilities,
      usage: calculateBurrowUsage(shards),
    };
  });

  const overallUsage = calculateBurrowUsage(rawShards);
  return {
    element: 'terra',
    unitName: 'Burrow',
    burrows,
    accounts,
    summary: {
      burrowCount: burrows.length,
      linkedCapabilityCount: rawLinks.length,
      ...overallUsage,
      availableAccountCount: accounts.length,
    },
    fetchedAt,
  };
}

export interface NeuraBrainRecord {
  id: string;
  name: string;
  description: string;
  scopeKey: string;
  color: string;
  tags: string[];
  isDefault: boolean;
  isGuardrail: boolean;
  createdAt: string;
  updatedAt: string;
}

export function normalizeBrainRecord(raw: Record<string, unknown> = {}, nowIso = new Date().toISOString()): NeuraBrainRecord {
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `brain_${Date.now()}`;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
  return {
    id,
    name,
    description: typeof raw.description === 'string' ? raw.description : '',
    scopeKey:
      typeof raw.scopeKey === 'string' && raw.scopeKey.trim()
        ? raw.scopeKey.trim()
        : typeof raw.scope_key === 'string' && raw.scope_key.trim()
          ? raw.scope_key.trim()
          : `brains:${id}`,
    color: typeof raw.color === 'string' && raw.color.trim() ? raw.color.trim() : '#38BDF8',
    tags: Array.isArray(raw.tags) ? raw.tags.map((t) => String(t)) : [],
    isDefault: Boolean(raw.isDefault ?? raw.is_default ?? false),
    isGuardrail: Boolean(raw.isGuardrail ?? raw.is_guardrail ?? false),
    createdAt: String(raw.createdAt ?? raw.created_at ?? nowIso),
    updatedAt: String(raw.updatedAt ?? raw.updated_at ?? nowIso),
  };
}

export interface IntelligenceRefreshResult {
  ok: true;
  models: unknown[];
  modelsSeen: number;
  providersProbed: number;
  notWorkingAccounts: unknown[];
}

export function normalizeIntelligenceRefreshResult(input: {
  models?: unknown[];
  notWorkingAccounts?: unknown[];
  providersProbed?: number;
}): IntelligenceRefreshResult {
  const models = Array.isArray(input.models) ? input.models : [];
  const notWorkingAccounts = Array.isArray(input.notWorkingAccounts) ? input.notWorkingAccounts : [];
  const providersProbed =
    typeof input.providersProbed === 'number' && Number.isFinite(input.providersProbed)
      ? Math.max(0, Math.floor(input.providersProbed))
      : 0;
  return {
    ok: true,
    models,
    modelsSeen: models.length,
    providersProbed,
    notWorkingAccounts,
  };
}
