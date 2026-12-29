import { computeManifestChecksum, type HydraAsset } from './domain.js';

export type AdapterFaultCode =
  | 'TRANSIENT_FAILURE'
  | 'INTERRUPTED_TRANSFER'
  | 'INTEGRITY_CORRUPTION'
  | 'NOT_FOUND'
  | 'UNAUTHORIZED';

export class AdapterFaultError extends Error {
  readonly code: AdapterFaultCode;

  constructor(code: AdapterFaultCode, message?: string) {
    super(message ?? code);
    this.name = 'AdapterFaultError';
    this.code = code;
  }
}

export interface HeadSnapshot {
  headId: string;
  version: number;
  checksum: string;
  assets: HydraAsset[];
}

export interface TransferBatchResult {
  transferredCount: number;
  totalCount: number;
  completed: boolean;
  lastAssetId: string | null;
  writtenChecksum: string | null;
  errorMessage: string | null;
}

/**
 * Provider-agnostic Storage Adapter interface for Hydra Heads & Shards.
 * Concrete provider implementations live behind this boundary.
 */
export interface HeadStorageAdapter {
  readonly adapterName: string;
  writeHeadSnapshot(headId: string, shardIds: readonly string[], snapshot: HeadSnapshot): void;
  readHeadSnapshot(headId: string): HeadSnapshot;
  syncHeadFromSnapshot(
    targetHeadId: string,
    targetShardIds: readonly string[],
    sourceSnapshot: HeadSnapshot,
    resumeFromIndex: number,
  ): TransferBatchResult;
  readHeadChecksum(headId: string): string | null;
}

interface StoredHeadReplica {
  headId: string;
  shardIds: string[];
  version: number;
  checksum: string;
  assets: HydraAsset[];
}

export class MemoryHeadStorageAdapter implements HeadStorageAdapter {
  readonly adapterName: string;
  private readonly replicas = new Map<string, StoredHeadReplica>();
  private readonly failOnceRules: Array<{ headId: string; reason: string; consumed: boolean }> = [];
  private readonly interruptRules: Array<{ headId: string; stopAfterCount: number; consumed: boolean }> = [];

  constructor(name = 'memory') {
    this.adapterName = name;
  }

  injectFailNextSync(headId: string, reason: string): void {
    this.failOnceRules.push({ headId, reason, consumed: false });
  }

  injectInterruptAfter(headId: string, stopAfterCount: number): void {
    this.interruptRules.push({ headId, stopAfterCount, consumed: false });
  }

  corruptStoredChecksum(headId: string, corruptedChecksum: string): boolean {
    const replica = this.replicas.get(headId);
    if (!replica) return false;
    replica.checksum = corruptedChecksum;
    return true;
  }

  writeHeadSnapshot(headId: string, shardIds: readonly string[], snapshot: HeadSnapshot): void {
    if (shardIds.length === 0) {
      throw new AdapterFaultError('TRANSIENT_FAILURE', 'Head requires at least one shard');
    }
    this.replicas.set(headId, {
      headId,
      shardIds: [...shardIds],
      version: snapshot.version,
      checksum: snapshot.checksum,
      assets: snapshot.assets.map((a) => ({ ...a })),
    });
  }

  readHeadSnapshot(headId: string): HeadSnapshot {
    const replica = this.replicas.get(headId);
    if (!replica) throw new AdapterFaultError('NOT_FOUND', `Head snapshot ${headId} not found`);
    return {
      headId: replica.headId,
      version: replica.version,
      checksum: replica.checksum,
      assets: replica.assets.map((a) => ({ ...a })),
    };
  }

  syncHeadFromSnapshot(
    targetHeadId: string,
    targetShardIds: readonly string[],
    sourceSnapshot: HeadSnapshot,
    resumeFromIndex: number,
  ): TransferBatchResult {
    if (targetShardIds.length === 0) {
      throw new AdapterFaultError('TRANSIENT_FAILURE', 'Target head has no shards');
    }

    for (const rule of this.failOnceRules) {
      if (!rule.consumed && rule.headId === targetHeadId) {
        rule.consumed = true;
        throw new AdapterFaultError('TRANSIENT_FAILURE', rule.reason);
      }
    }

    const total = sourceSnapshot.assets.length;
    const start = Math.min(Math.max(0, resumeFromIndex), total);

    let interruptAt: number | null = null;
    for (const ir of this.interruptRules) {
      if (!ir.consumed && ir.headId === targetHeadId) {
        ir.consumed = true;
        interruptAt = ir.stopAfterCount;
        break;
      }
    }

    const copied: HydraAsset[] = [];
    if (start > 0) {
      const existing = this.replicas.get(targetHeadId);
      if (existing) {
        const keep = Math.min(start, existing.assets.length);
        for (let i = 0; i < keep; i += 1) copied.push({ ...existing.assets[i]! });
      } else {
        for (let i = 0; i < start; i += 1) copied.push({ ...sourceSnapshot.assets[i]! });
      }
    }

    let lastAssetId: string | null = copied.length > 0 ? copied[copied.length - 1]!.assetId : null;
    let transferredThisBatch = 0;

    for (let i = start; i < total; i += 1) {
      if (interruptAt !== null && transferredThisBatch >= interruptAt) {
        const partialCs = computeManifestChecksum(copied);
        this.replicas.set(targetHeadId, {
          headId: targetHeadId,
          shardIds: [...targetShardIds],
          version: 0,
          checksum: partialCs,
          assets: copied.map((a) => ({ ...a })),
        });
        return {
          transferredCount: copied.length,
          totalCount: total,
          completed: false,
          lastAssetId,
          writtenChecksum: null,
          errorMessage: 'transfer interrupted mid-sync',
        };
      }
      const asset = { ...sourceSnapshot.assets[i]! };
      lastAssetId = asset.assetId;
      copied.push(asset);
      transferredThisBatch += 1;
    }

    const finalCs = computeManifestChecksum(copied);
    this.replicas.set(targetHeadId, {
      headId: targetHeadId,
      shardIds: [...targetShardIds],
      version: sourceSnapshot.version,
      checksum: finalCs,
      assets: copied.map((a) => ({ ...a })),
    });

    return {
      transferredCount: copied.length,
      totalCount: total,
      completed: true,
      lastAssetId,
      writtenChecksum: finalCs,
      errorMessage: null,
    };
  }

  readHeadChecksum(headId: string): string | null {
    return this.replicas.get(headId)?.checksum ?? null;
  }
}
