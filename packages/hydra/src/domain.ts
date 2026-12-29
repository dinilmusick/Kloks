/**
 * Canonical Hydra storage domain model: Folder -> Head -> Shard.
 *
 * Parity partner: KloksBLOOD (`kloks_blood.hydra`).
 * - Folder: logical collection of assets (repositories, photography, documents, projects, general files).
 * - Head: independently stored, complete representation of a Folder backed by 1+ Shards.
 * - Shard: underlying storage resource, provider account alias, or storage namespace (provider-agnostic).
 * - Main Head: authoritative source for all normal reads and writes; exactly one Main Head whenever
 *   at least one Head is configured on a Folder.
 * - Synchronization flows strictly MAIN HEAD -> SECONDARY HEADS.
 * - Zero ATAX-specific dependencies; zero hardcoded provider names in the domain model.
 */

export type HydraErrorCode =
  | 'EMPTY_ID'
  | 'EMPTY_NAME'
  | 'EMPTY_PROVIDER_FAMILY'
  | 'EMPTY_ACCOUNT_REF'
  | 'FOLDER_NOT_FOUND'
  | 'DUPLICATE_FOLDER'
  | 'PARENT_FOLDER_NOT_FOUND'
  | 'HEAD_NOT_FOUND'
  | 'DUPLICATE_HEAD'
  | 'HEAD_REQUIRES_AT_LEAST_ONE_SHARD'
  | 'DUPLICATE_SHARD_IN_HEAD'
  | 'SHARD_NOT_FOUND'
  | 'DUPLICATE_SHARD'
  | 'NO_MAIN_HEAD_CONFIGURED'
  | 'HEAD_DOES_NOT_BELONG_TO_FOLDER'
  | 'STALE_MAIN_HEAD_PROMOTION_BLOCKED'
  | 'FORBIDDEN_CREDENTIALS'
  | 'OWNER_ACCESS_DENIED'
  | 'ADAPTER_OPERATION_FAILED'
  | 'SYNC_INTERRUPTED'
  | 'CHECKSUM_MISMATCH'
  | 'RECOMMENDATION_NOT_FOUND'
  | 'RECOMMENDATION_ALREADY_RESOLVED'
  | 'NO_CHECKPOINT_TO_RESUME'
  | 'INVALID_VERSION';

export class HydraDomainError extends Error {
  readonly code: HydraErrorCode;

  constructor(code: HydraErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'HydraDomainError';
    this.code = code;
  }
}

export type FolderCollectionKind =
  | 'git_repository'
  | 'photography'
  | 'documents'
  | 'software_project'
  | 'general_files'
  | `custom:${string}`;

export type HeadRole = 'main' | 'secondary';

export type HeadSyncState =
  | 'synced'
  | 'pending'
  | 'syncing'
  | 'stale'
  | 'failed'
  | 'interrupted';

export type SyncTrigger = 'on_demand' | 'scheduled';

export interface HydraShard {
  shardId: string;
  providerFamily: string;
  accountRef: string;
  namespaceRef: string;
  label: string;
  storageClass: string;
  verifiedTotalBytes: number | null;
  verifiedUsedBytes: number | null;
}

export interface HydraAsset {
  assetId: string;
  logicalPath: string;
  sizeBytes: number;
  contentChecksum: string;
  updatedMs: number;
}

export interface SyncCheckpoint {
  folderId: string;
  sourceHeadId: string;
  targetHeadId: string;
  targetVersion: number;
  transferredAssetCount: number;
  totalAssetCount: number;
  lastAssetId: string | null;
  interruptedAtMs: number;
}

export interface HydraHead {
  headId: string;
  folderId: string;
  label: string;
  role: HeadRole;
  shardIds: string[];
  syncState: HeadSyncState;
  version: number;
  checksum: string | null;
  lastSyncedMs: number | null;
  lastVerifiedMs: number | null;
  lastError: string | null;
  checkpoint: SyncCheckpoint | null;
}

export interface AddHeadInput {
  folderId: string;
  ownerId: string;
  headId: string;
  label: string;
  shardIds: string[];
  makeMain?: boolean;
  nowMs?: number;
}

export interface CreateFolderInput {
  folderId: string;
  ownerId: string;
  name: string;
  parentFolderId?: string | null;
  collectionKind?: FolderCollectionKind;
  nowMs?: number;
}

export interface HydraFolder {
  folderId: string;
  ownerId: string;
  name: string;
  parentFolderId: string | null;
  collectionKind: FolderCollectionKind;
  mainHeadId: string | null;
  version: number;
  checksum: string | null;
  createdMs: number;
  updatedMs: number;
}

export interface MainHeadReadView {
  folderId: string;
  mainHeadId: string;
  version: number;
  checksum: string | null;
  assets: HydraAsset[];
}

export interface HeadSyncRecordPatch {
  syncState: HeadSyncState;
  version: number;
  checksum: string | null;
  lastSyncedMs?: number | null;
  lastVerifiedMs?: number | null;
  lastError: string | null;
  checkpoint: SyncCheckpoint | null;
}

export function normalizeProviderFamily(raw: string): string {
  return raw.trim().toLowerCase();
}

const FORBIDDEN_SECRET_SUBSTRINGS = [
  'postgres://',
  'postgresql://',
  'mysql://',
  'mongodb://',
  'password=',
  'secret=',
  'token=',
  'api_key=',
  'ghp_',
  'glpat-',
  'sk_',
] as const;

export function containsForbiddenSecretPattern(raw: string): boolean {
  const lower = normalizeProviderFamily(raw);
  return FORBIDDEN_SECRET_SUBSTRINGS.some((pattern) => lower.includes(pattern));
}

const FNV1A_64_OFFSET = 14695981039346656037n;
const FNV1A_64_PRIME = 1099511628211n;
const MASK_64 = 0xffffffffffffffffn;
const utf8Encoder = new TextEncoder();

function fnv1a64Update(hash: bigint, text: string): bigint {
  let h = hash;
  const bytes = utf8Encoder.encode(text);
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= BigInt(bytes[i]!);
    h = (h * FNV1A_64_PRIME) & MASK_64;
  }
  return h;
}

/**
 * Deterministic 64-bit FNV-1a manifest checksum with byte-for-byte parity
 * against KloksBLOOD `kloks_blood.hydra.compute_manifest_checksum`.
 */
export function computeManifestChecksum(assets: readonly HydraAsset[]): string {
  let h = FNV1A_64_OFFSET;
  for (const a of assets) {
    h = fnv1a64Update(h, a.assetId);
    h = fnv1a64Update(h, '|');
    h = fnv1a64Update(h, a.logicalPath);
    h = fnv1a64Update(h, '|');
    h = fnv1a64Update(h, String(a.sizeBytes));
    h = fnv1a64Update(h, '|');
    h = fnv1a64Update(h, a.contentChecksum);
    h = fnv1a64Update(h, '\n');
  }
  return `fnv1a64:${h.toString(16).padStart(16, '0')}`;
}

export class HydraStore {
  private readonly shards = new Map<string, HydraShard>();
  private readonly folders = new Map<string, HydraFolder>();
  private readonly heads = new Map<string, HydraHead>();
  private readonly folderAssets = new Map<string, HydraAsset[]>();

  registerShard(shard: HydraShard): HydraShard {
    if (!shard.shardId.trim()) throw new HydraDomainError('EMPTY_ID', 'shardId is required');
    if (!shard.label.trim()) throw new HydraDomainError('EMPTY_NAME', 'shard label is required');
    const normFamily = normalizeProviderFamily(shard.providerFamily);
    if (!normFamily) throw new HydraDomainError('EMPTY_PROVIDER_FAMILY', 'providerFamily is required');
    const accountRef = shard.accountRef.trim();
    if (!accountRef) throw new HydraDomainError('EMPTY_ACCOUNT_REF', 'accountRef is required');
    const namespaceRef = shard.namespaceRef.trim();
    if (containsForbiddenSecretPattern(accountRef) || containsForbiddenSecretPattern(namespaceRef)) {
      throw new HydraDomainError('FORBIDDEN_CREDENTIALS', 'Shard references must not contain raw credentials');
    }
    if (this.shards.has(shard.shardId)) {
      throw new HydraDomainError('DUPLICATE_SHARD', `Shard ${shard.shardId} already exists`);
    }
    const stored: HydraShard = {
      ...shard,
      providerFamily: normFamily,
      accountRef,
      namespaceRef,
      label: shard.label.trim(),
    };
    this.shards.set(stored.shardId, stored);
    return { ...stored };
  }

  getShard(shardId: string): HydraShard {
    const found = this.shards.get(shardId);
    if (!found) throw new HydraDomainError('SHARD_NOT_FOUND', `Shard ${shardId} not found`);
    return { ...found };
  }

  listShards(): HydraShard[] {
    return Array.from(this.shards.values(), (s) => ({ ...s }));
  }

  createFolder(input: CreateFolderInput): HydraFolder {
    if (!input.folderId.trim() || !input.ownerId.trim()) {
      throw new HydraDomainError('EMPTY_ID', 'folderId and ownerId are required');
    }
    const trimmedName = input.name.trim();
    if (!trimmedName) throw new HydraDomainError('EMPTY_NAME', 'folder name is required');
    if (this.folders.has(input.folderId)) {
      throw new HydraDomainError('DUPLICATE_FOLDER', `Folder ${input.folderId} already exists`);
    }
    const parentId = input.parentFolderId ?? null;
    if (parentId !== null) {
      const parent = this.folders.get(parentId);
      if (!parent) throw new HydraDomainError('PARENT_FOLDER_NOT_FOUND', `Parent folder ${parentId} not found`);
      if (parent.ownerId !== input.ownerId) {
        throw new HydraDomainError('OWNER_ACCESS_DENIED', 'Cannot nest under a folder owned by another owner');
      }
    }
    const nowMs = input.nowMs ?? Date.now();
    const folder: HydraFolder = {
      folderId: input.folderId,
      ownerId: input.ownerId,
      name: trimmedName,
      parentFolderId: parentId,
      collectionKind: input.collectionKind ?? 'general_files',
      mainHeadId: null,
      version: 0,
      checksum: null,
      createdMs: nowMs,
      updatedMs: nowMs,
    };
    this.folders.set(folder.folderId, folder);
    this.folderAssets.set(folder.folderId, []);
    return { ...folder };
  }

  getFolder(folderId: string, ownerId: string): HydraFolder {
    const folder = this.folders.get(folderId);
    if (!folder) throw new HydraDomainError('FOLDER_NOT_FOUND', `Folder ${folderId} not found`);
    if (folder.ownerId !== ownerId) throw new HydraDomainError('OWNER_ACCESS_DENIED', 'Owner access denied');
    return { ...folder };
  }

  listFolders(ownerId: string): HydraFolder[] {
    const out: HydraFolder[] = [];
    for (const folder of this.folders.values()) {
      if (folder.ownerId === ownerId) out.push({ ...folder });
    }
    return out;
  }

  addHead(input: AddHeadInput): HydraHead {
    if (!input.headId.trim() || !input.folderId.trim() || !input.ownerId.trim()) {
      throw new HydraDomainError('EMPTY_ID', 'headId, folderId, and ownerId are required');
    }
    const trimmedLabel = input.label.trim();
    if (!trimmedLabel) throw new HydraDomainError('EMPTY_NAME', 'head label is required');
    if (input.shardIds.length === 0) {
      throw new HydraDomainError('HEAD_REQUIRES_AT_LEAST_ONE_SHARD', 'A Head must reference at least one Shard');
    }
    if (this.heads.has(input.headId)) {
      throw new HydraDomainError('DUPLICATE_HEAD', `Head ${input.headId} already exists`);
    }
    const folder = this.folders.get(input.folderId);
    if (!folder) throw new HydraDomainError('FOLDER_NOT_FOUND', `Folder ${input.folderId} not found`);
    if (folder.ownerId !== input.ownerId) throw new HydraDomainError('OWNER_ACCESS_DENIED', 'Owner access denied');

    const uniqueShards: string[] = [];
    for (const sid of input.shardIds) {
      if (!this.shards.has(sid)) throw new HydraDomainError('SHARD_NOT_FOUND', `Shard ${sid} not found`);
      if (uniqueShards.includes(sid)) {
        throw new HydraDomainError('DUPLICATE_SHARD_IN_HEAD', `Duplicate shard ${sid} in head ${input.headId}`);
      }
      uniqueShards.push(sid);
    }

    const nowMs = input.nowMs ?? Date.now();
    const hasExistingMain = folder.mainHeadId !== null;
    const assignMain = !hasExistingMain ? true : Boolean(input.makeMain);

    if (assignMain) {
      for (const h of this.heads.values()) {
        if (h.folderId === input.folderId && h.role === 'main') {
          h.role = 'secondary';
        }
      }
      folder.mainHeadId = input.headId;
      folder.updatedMs = nowMs;
    }

    const role: HeadRole = assignMain ? 'main' : 'secondary';
    const initState: HeadSyncState = assignMain
      ? 'synced'
      : folder.version === 0
        ? 'synced'
        : 'pending';

    const head: HydraHead = {
      headId: input.headId,
      folderId: input.folderId,
      label: trimmedLabel,
      role,
      shardIds: uniqueShards,
      syncState: initState,
      version: assignMain ? folder.version : 0,
      checksum: assignMain ? folder.checksum : null,
      lastSyncedMs: initState === 'synced' ? nowMs : null,
      lastVerifiedMs: null,
      lastError: null,
      checkpoint: null,
    };
    this.heads.set(head.headId, head);
    return this.cloneHead(head);
  }

  reassignMainHead(
    folderId: string,
    ownerId: string,
    targetHeadId: string,
    allowStalePromotion = false,
    nowMs = Date.now(),
  ): HydraHead {
    const folder = this.folders.get(folderId);
    if (!folder) throw new HydraDomainError('FOLDER_NOT_FOUND', `Folder ${folderId} not found`);
    if (folder.ownerId !== ownerId) throw new HydraDomainError('OWNER_ACCESS_DENIED', 'Owner access denied');
    const target = this.heads.get(targetHeadId);
    if (!target) throw new HydraDomainError('HEAD_NOT_FOUND', `Head ${targetHeadId} not found`);
    if (target.folderId !== folderId) {
      throw new HydraDomainError('HEAD_DOES_NOT_BELONG_TO_FOLDER', 'Target Head does not belong to this Folder');
    }
    if (target.role === 'main') return this.cloneHead(target);

    const isUpToDate = target.syncState === 'synced' && target.version === folder.version;
    if (!isUpToDate && !allowStalePromotion) {
      throw new HydraDomainError(
        'STALE_MAIN_HEAD_PROMOTION_BLOCKED',
        'Cannot promote a stale or unsynced Head to Main Head without explicit allowStalePromotion',
      );
    }

    for (const h of this.heads.values()) {
      if (h.folderId === folderId && h.role === 'main') {
        h.role = 'secondary';
      }
    }
    target.role = 'main';
    target.syncState = 'synced';
    target.lastError = null;
    target.checkpoint = null;
    folder.mainHeadId = targetHeadId;
    folder.version = target.version;
    folder.checksum = target.checksum;
    folder.updatedMs = nowMs;

    for (const h of this.heads.values()) {
      if (h.folderId === folderId && h.role === 'secondary' && h.version !== folder.version) {
        h.syncState = 'stale';
      }
    }
    return this.cloneHead(target);
  }

  getMainHead(folderId: string, ownerId: string): HydraHead {
    const folder = this.folders.get(folderId);
    if (!folder) throw new HydraDomainError('FOLDER_NOT_FOUND', `Folder ${folderId} not found`);
    if (folder.ownerId !== ownerId) throw new HydraDomainError('OWNER_ACCESS_DENIED', 'Owner access denied');
    if (!folder.mainHeadId) {
      throw new HydraDomainError('NO_MAIN_HEAD_CONFIGURED', `Folder ${folderId} has no Main Head configured`);
    }
    const head = this.heads.get(folder.mainHeadId);
    if (!head) throw new HydraDomainError('HEAD_NOT_FOUND', `Main Head ${folder.mainHeadId} not found`);
    return this.cloneHead(head);
  }

  listHeads(folderId: string, ownerId: string): HydraHead[] {
    const folder = this.folders.get(folderId);
    if (!folder) throw new HydraDomainError('FOLDER_NOT_FOUND', `Folder ${folderId} not found`);
    if (folder.ownerId !== ownerId) throw new HydraDomainError('OWNER_ACCESS_DENIED', 'Owner access denied');
    const out: HydraHead[] = [];
    for (const h of this.heads.values()) {
      if (h.folderId === folderId) out.push(this.cloneHead(h));
    }
    return out;
  }

  listStaleOrFailedHeads(folderId: string, ownerId: string): HydraHead[] {
    return this.listHeads(folderId, ownerId).filter(
      (h) => h.syncState === 'stale' || h.syncState === 'failed' || h.syncState === 'interrupted' || h.syncState === 'pending',
    );
  }

  writeAssetToMainHead(
    folderId: string,
    ownerId: string,
    asset: HydraAsset,
    nowMs = Date.now(),
  ): HydraFolder {
    if (!asset.assetId.trim() || !asset.logicalPath.trim()) {
      throw new HydraDomainError('EMPTY_ID', 'assetId and logicalPath are required');
    }
    const folder = this.folders.get(folderId);
    if (!folder) throw new HydraDomainError('FOLDER_NOT_FOUND', `Folder ${folderId} not found`);
    if (folder.ownerId !== ownerId) throw new HydraDomainError('OWNER_ACCESS_DENIED', 'Owner access denied');
    if (!folder.mainHeadId) {
      throw new HydraDomainError('NO_MAIN_HEAD_CONFIGURED', 'Cannot write without a designated Main Head');
    }
    const assets = this.folderAssets.get(folderId);
    if (!assets) throw new HydraDomainError('FOLDER_NOT_FOUND', `Folder ${folderId} manifest missing`);

    const existingIdx = assets.findIndex((a) => a.assetId === asset.assetId);
    const nextAsset: HydraAsset = { ...asset, updatedMs: nowMs };
    if (existingIdx >= 0) {
      assets[existingIdx] = nextAsset;
    } else {
      assets.push(nextAsset);
    }

    const nextVer = folder.version + 1;
    const nextCs = computeManifestChecksum(assets);
    folder.version = nextVer;
    folder.checksum = nextCs;
    folder.updatedMs = nowMs;

    for (const h of this.heads.values()) {
      if (h.folderId === folderId) {
        if (h.headId === folder.mainHeadId) {
          h.version = nextVer;
          h.checksum = nextCs;
          h.syncState = 'synced';
          h.lastSyncedMs = nowMs;
        } else {
          h.syncState = 'stale';
        }
      }
    }
    return { ...folder };
  }

  readFromMainHead(folderId: string, ownerId: string): MainHeadReadView {
    const folder = this.folders.get(folderId);
    if (!folder) throw new HydraDomainError('FOLDER_NOT_FOUND', `Folder ${folderId} not found`);
    if (folder.ownerId !== ownerId) throw new HydraDomainError('OWNER_ACCESS_DENIED', 'Owner access denied');
    if (!folder.mainHeadId) {
      throw new HydraDomainError('NO_MAIN_HEAD_CONFIGURED', 'No Main Head configured for authoritative read');
    }
    const assets = this.folderAssets.get(folderId) ?? [];
    return {
      folderId,
      mainHeadId: folder.mainHeadId,
      version: folder.version,
      checksum: folder.checksum,
      assets: assets.map((a) => ({ ...a })),
    };
  }

  updateHeadSyncRecord(headId: string, patch: HeadSyncRecordPatch): void {
    const head = this.heads.get(headId);
    if (!head) throw new HydraDomainError('HEAD_NOT_FOUND', `Head ${headId} not found`);
    head.syncState = patch.syncState;
    head.version = patch.version;
    head.checksum = patch.checksum;
    if (patch.lastSyncedMs !== undefined && patch.lastSyncedMs !== null) {
      head.lastSyncedMs = patch.lastSyncedMs;
    }
    if (patch.lastVerifiedMs !== undefined && patch.lastVerifiedMs !== null) {
      head.lastVerifiedMs = patch.lastVerifiedMs;
    }
    head.lastError = patch.lastError;
    head.checkpoint = patch.checkpoint ? { ...patch.checkpoint } : null;
  }

  private cloneHead(head: HydraHead): HydraHead {
    return {
      ...head,
      shardIds: [...head.shardIds],
      checkpoint: head.checkpoint ? { ...head.checkpoint } : null,
    };
  }
}
