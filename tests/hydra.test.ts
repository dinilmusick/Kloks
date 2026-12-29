import { describe, expect, it } from 'vitest';
import {
  assessFolderDiversification,
  compareHeadVersions,
  computeManifestChecksum,
  DiversificationAdvisor,
  executeSync,
  HYDRIVE_COMPAT_REMOVAL_VERSION,
  HydraDomainError,
  HydraStore,
  HydriveCompatAdapter,
  MemoryHeadStorageAdapter,
  planSync,
  resumeInterruptedSync,
  verifyHeadIntegrity,
  type HydraAsset,
  type HydraShard,
} from '../packages/hydra/src/index.js';

function makeShard(
  shardId: string,
  providerFamily: string,
  accountRef: string,
  namespaceRef: string,
  label: string,
): HydraShard {
  return {
    shardId,
    providerFamily,
    accountRef,
    namespaceRef,
    label,
    storageClass: 'standard',
    verifiedTotalBytes: 1_000_000,
    verifiedUsedBytes: 10_000,
  };
}

function makeAsset(assetId: string, logicalPath: string, sizeBytes: number, contentChecksum: string): HydraAsset {
  return { assetId, logicalPath, sizeBytes, contentChecksum, updatedMs: 100 };
}

describe('@kloks/hydra — Folder -> Head -> Shard architecture (15 acceptance scenarios)', () => {
  it('1. Folder creation, identity, parent-child nesting, and owner isolation without auto-provisioning', () => {
    const store = new HydraStore();
    const root = store.createFolder({
      folderId: 'fld-atax',
      ownerId: 'owner-1',
      name: 'ATAX',
      collectionKind: 'git_repository',
      nowMs: 1000,
    });
    expect(root.folderId).toBe('fld-atax');
    expect(root.mainHeadId).toBeNull();
    expect(root.version).toBe(0);

    const child = store.createFolder({
      folderId: 'fld-photos',
      ownerId: 'owner-1',
      name: 'Photography',
      parentFolderId: 'fld-atax',
      collectionKind: 'photography',
      nowMs: 1001,
    });
    expect(child.parentFolderId).toBe('fld-atax');
    expect(store.listHeads('fld-atax', 'owner-1')).toHaveLength(0);

    expect(() => store.getFolder('fld-atax', 'owner-2')).toThrow(HydraDomainError);
  });

  it('2. Multiple Heads per Folder', () => {
    const store = new HydraStore();
    store.registerShard(makeShard('sh-a', 'provider-alpha', 'ACC_ALPHA_1', 'ns/atax', 'Alpha'));
    store.registerShard(makeShard('sh-b', 'provider-beta', 'ACC_BETA_1', 'bkt/atax', 'Beta'));
    store.registerShard(makeShard('sh-c', 'provider-gamma', 'ACC_GAMMA_1', 'repo/atax', 'Gamma'));
    store.createFolder({ folderId: 'fld-1', ownerId: 'owner-1', name: 'ATAX', collectionKind: 'software_project', nowMs: 1000 });

    const h1 = store.addHead({ folderId: 'fld-1', ownerId: 'owner-1', headId: 'head-a', label: 'Alpha', shardIds: ['sh-a'], makeMain: true, nowMs: 1010 });
    const h2 = store.addHead({ folderId: 'fld-1', ownerId: 'owner-1', headId: 'head-b', label: 'Beta', shardIds: ['sh-b'], makeMain: false, nowMs: 1020 });
    const h3 = store.addHead({ folderId: 'fld-1', ownerId: 'owner-1', headId: 'head-c', label: 'Gamma', shardIds: ['sh-c'], makeMain: false, nowMs: 1030 });

    expect(h1.role).toBe('main');
    expect(h2.role).toBe('secondary');
    expect(h3.role).toBe('secondary');
    expect(store.listHeads('fld-1', 'owner-1')).toHaveLength(3);
  });

  it('3. Main Head uniqueness invariant', () => {
    const store = new HydraStore();
    store.registerShard(makeShard('sh-1', 'prov-one', 'ACC_1', 'ns-1', 'S1'));
    store.registerShard(makeShard('sh-2', 'prov-two', 'ACC_2', 'ns-2', 'S2'));
    store.createFolder({ folderId: 'fld-u', ownerId: 'owner-1', name: 'Docs', collectionKind: 'documents', nowMs: 1000 });

    const first = store.addHead({ folderId: 'fld-u', ownerId: 'owner-1', headId: 'h-1', label: 'H1', shardIds: ['sh-1'], makeMain: false, nowMs: 1001 });
    expect(first.role).toBe('main');

    const second = store.addHead({ folderId: 'fld-u', ownerId: 'owner-1', headId: 'h-2', label: 'H2', shardIds: ['sh-2'], makeMain: true, nowMs: 1002 });
    expect(second.role).toBe('main');

    const mains = store.listHeads('fld-u', 'owner-1').filter((h) => h.role === 'main');
    expect(mains).toHaveLength(1);
    expect(store.getMainHead('fld-u', 'owner-1').headId).toBe('h-2');
  });

  it('4. Main Head selection, explicit reassignment, and stale promotion guard', () => {
    const store = new HydraStore();
    const adapter = new MemoryHeadStorageAdapter('mem');
    store.registerShard(makeShard('sh-1', 'prov-one', 'ACC_1', 'ns-1', 'S1'));
    store.registerShard(makeShard('sh-2', 'prov-two', 'ACC_2', 'ns-2', 'S2'));
    store.createFolder({ folderId: 'fld-r', ownerId: 'owner-1', name: 'Repo', collectionKind: 'git_repository', nowMs: 1000 });

    store.addHead({ folderId: 'fld-r', ownerId: 'owner-1', headId: 'h-main', label: 'Main', shardIds: ['sh-1'], makeMain: true, nowMs: 1001 });
    store.addHead({ folderId: 'fld-r', ownerId: 'owner-1', headId: 'h-sec', label: 'Secondary', shardIds: ['sh-2'], makeMain: false, nowMs: 1002 });

    store.writeAssetToMainHead('fld-r', 'owner-1', makeAsset('a1', '/README.md', 120, 'sha:aaa'), 1010);

    expect(() => store.reassignMainHead('fld-r', 'owner-1', 'h-sec', false, 1020)).toThrow(HydraDomainError);

    const rep = executeSync(store, adapter, 'fld-r', 'owner-1', 'on_demand', 1030);
    expect(rep.allSucceeded).toBe(true);

    const promoted = store.reassignMainHead('fld-r', 'owner-1', 'h-sec', false, 1040);
    expect(promoted.headId).toBe('h-sec');
    expect(promoted.role).toBe('main');
    expect(store.readFromMainHead('fld-r', 'owner-1').mainHeadId).toBe('h-sec');
  });

  it('5. Multiple Shards per Head and non-empty Shard invariant', () => {
    const store = new HydraStore();
    store.registerShard(makeShard('sh-hot', 'prov-obj', 'ACC_OBJ_1', 'bkt/hot', 'Hot'));
    store.registerShard(makeShard('sh-cold', 'prov-obj', 'ACC_OBJ_1', 'bkt/cold', 'Cold'));
    store.createFolder({ folderId: 'fld-m', ownerId: 'owner-1', name: 'Media', collectionKind: 'photography', nowMs: 1000 });

    expect(() =>
      store.addHead({ folderId: 'fld-m', ownerId: 'owner-1', headId: 'h-empty', label: 'Bad', shardIds: [], makeMain: true, nowMs: 1001 }),
    ).toThrow(HydraDomainError);

    const head = store.addHead({
      folderId: 'fld-m',
      ownerId: 'owner-1',
      headId: 'h-multi',
      label: 'Tiered Object Head',
      shardIds: ['sh-hot', 'sh-cold'],
      makeMain: true,
      nowMs: 1002,
    });
    expect(head.shardIds).toEqual(['sh-hot', 'sh-cold']);
  });

  it('6 & 7. Diversification warnings and same-provider-family detection across different accounts', () => {
    const store = new HydraStore();
    store.registerShard(makeShard('sh-a1', 'ObjectCloud', 'ACC_PERSONAL', 'ns-1', 'Personal'));
    store.registerShard(makeShard('sh-a2', 'objectcloud', 'ACC_WORK', 'ns-2', 'Work'));
    store.registerShard(makeShard('sh-b1', 'VaultStore', 'ACC_VAULT', 'ns-3', 'Independent'));
    store.createFolder({ folderId: 'fld-d', ownerId: 'owner-1', name: 'Archive', nowMs: 1000 });

    store.addHead({ folderId: 'fld-d', ownerId: 'owner-1', headId: 'h-1', label: 'H1', shardIds: ['sh-a1'], makeMain: true, nowMs: 1001 });
    const a1 = assessFolderDiversification(store, 'fld-d', 'owner-1');
    expect(a1.isDiversified).toBe(false);
    expect(a1.warnings[0]?.kind).toBe('single_head_no_redundancy');

    store.addHead({ folderId: 'fld-d', ownerId: 'owner-1', headId: 'h-2', label: 'H2', shardIds: ['sh-a2'], makeMain: false, nowMs: 1002 });
    const a2 = assessFolderDiversification(store, 'fld-d', 'owner-1');
    expect(a2.isDiversified).toBe(false);
    expect(a2.distinctProviderFamilies).toEqual(['objectcloud']);
    expect(a2.warnings[0]?.kind).toBe('same_provider_family_different_accounts');

    store.createFolder({ folderId: 'fld-ok', ownerId: 'owner-1', name: 'Diversified', nowMs: 1003 });
    store.addHead({ folderId: 'fld-ok', ownerId: 'owner-1', headId: 'h-ok-1', label: 'A', shardIds: ['sh-a1'], makeMain: true, nowMs: 1004 });
    store.addHead({ folderId: 'fld-ok', ownerId: 'owner-1', headId: 'h-ok-2', label: 'B', shardIds: ['sh-b1'], makeMain: false, nowMs: 1005 });
    const aOk = assessFolderDiversification(store, 'fld-ok', 'owner-1');
    expect(aOk.isDiversified).toBe(true);
    expect(aOk.warnings).toHaveLength(0);
  });

  it('8 & 14. New-provider recommendations require explicit owner approval and never auto-create Heads', () => {
    const store = new HydraStore();
    const advisor = new DiversificationAdvisor();
    store.registerShard(makeShard('sh-1', 'prov-one', 'ACC_1', 'ns-1', 'One'));
    store.createFolder({ folderId: 'fld-1', ownerId: 'owner-1', name: 'Project A', nowMs: 1000 });
    store.createFolder({ folderId: 'fld-2', ownerId: 'owner-1', name: 'Project B', nowMs: 1001 });
    store.addHead({ folderId: 'fld-1', ownerId: 'owner-1', headId: 'h-1', label: 'Main 1', shardIds: ['sh-1'], makeMain: true, nowMs: 1002 });

    store.registerShard(makeShard('sh-new', 'prov-two', 'ACC_2', 'ns-2', 'Two'));
    const recs = advisor.evaluateNewProvider(store, 'owner-1', 'sh-new', 1010);
    expect(recs).toHaveLength(2);
    expect(recs.every((r) => r.status === 'pending')).toBe(true);

    // Zero unauthorized automatic Head creation
    expect(store.listHeads('fld-1', 'owner-1')).toHaveLength(1);
    expect(store.listHeads('fld-2', 'owner-1')).toHaveLength(0);

    const created = advisor.approveRecommendation(store, {
      recommendationId: recs[0]!.recommendationId,
      ownerId: 'owner-1',
      newHeadId: 'h-1-sec',
      newHeadLabel: 'Prov Two Secondary',
      nowMs: 1020,
    });
    expect(created.headId).toBe('h-1-sec');
    expect(store.listHeads('fld-1', 'owner-1')).toHaveLength(2);

    advisor.rejectRecommendation(recs[1]!.recommendationId, 'owner-1', 'not needed yet', 1025);
    expect(store.listHeads('fld-2', 'owner-1')).toHaveLength(0);
  });

  it('9 & 10. Main-to-secondary synchronization (scheduled & on-demand) and stale Head detection', () => {
    const store = new HydraStore();
    const adapter = new MemoryHeadStorageAdapter('mem');
    store.registerShard(makeShard('sh-1', 'prov-git', 'ACC_G', 'org/atax', 'Git'));
    store.registerShard(makeShard('sh-2', 'prov-obj', 'ACC_O', 'bkt/atax', 'Obj'));
    store.createFolder({ folderId: 'fld-sync', ownerId: 'owner-1', name: 'ATAX', nowMs: 1000 });
    store.addHead({ folderId: 'fld-sync', ownerId: 'owner-1', headId: 'h-main', label: 'Main', shardIds: ['sh-1'], makeMain: true, nowMs: 1001 });
    store.addHead({ folderId: 'fld-sync', ownerId: 'owner-1', headId: 'h-sec', label: 'Secondary', shardIds: ['sh-2'], makeMain: false, nowMs: 1002 });

    store.writeAssetToMainHead('fld-sync', 'owner-1', makeAsset('a1', '/src/main.ts', 512, 'sha:111'), 1010);
    const cmp = compareHeadVersions(store, 'fld-sync', 'owner-1');
    expect(cmp.mainVersion).toBe(1);
    expect(store.listStaleOrFailedHeads('fld-sync', 'owner-1')).toHaveLength(1);

    const plan = planSync(store, 'fld-sync', 'owner-1', 'scheduled');
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.sourceHeadId).toBe('h-main');
    expect(plan.steps[0]?.targetHeadId).toBe('h-sec');

    const rep = executeSync(store, adapter, 'fld-sync', 'owner-1', 'scheduled', 1020);
    expect(rep.allSucceeded).toBe(true);
    expect(store.listStaleOrFailedHeads('fld-sync', 'owner-1')).toHaveLength(0);
  });

  it('11 & 12. Failed synchronization isolation and checksum verification', () => {
    const store = new HydraStore();
    const adapter = new MemoryHeadStorageAdapter('mem');
    store.registerShard(makeShard('sh-1', 'prov-a', 'ACC_A', 'ns-a', 'A'));
    store.registerShard(makeShard('sh-2', 'prov-b', 'ACC_B', 'ns-b', 'B'));
    store.registerShard(makeShard('sh-3', 'prov-c', 'ACC_C', 'ns-c', 'C'));
    store.createFolder({ folderId: 'fld-f', ownerId: 'owner-1', name: 'Critical', nowMs: 1000 });
    store.addHead({ folderId: 'fld-f', ownerId: 'owner-1', headId: 'h-main', label: 'Main', shardIds: ['sh-1'], makeMain: true, nowMs: 1001 });
    store.addHead({ folderId: 'fld-f', ownerId: 'owner-1', headId: 'h-sec-ok', label: 'Sec OK', shardIds: ['sh-2'], makeMain: false, nowMs: 1002 });
    store.addHead({ folderId: 'fld-f', ownerId: 'owner-1', headId: 'h-sec-fail', label: 'Sec Fail', shardIds: ['sh-3'], makeMain: false, nowMs: 1003 });

    store.writeAssetToMainHead('fld-f', 'owner-1', makeAsset('doc-1', '/spec.md', 1024, 'sha:spec1'), 1010);
    adapter.injectFailNextSync('h-sec-fail', 'provider timeout');

    const rep = executeSync(store, adapter, 'fld-f', 'owner-1', 'on_demand', 1020);
    expect(rep.allSucceeded).toBe(false);
    const failed = store.listStaleOrFailedHeads('fld-f', 'owner-1');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.headId).toBe('h-sec-fail');
    expect(failed[0]?.syncState).toBe('failed');

    expect(verifyHeadIntegrity(store, adapter, 'fld-f', 'owner-1', 'h-sec-ok', 1030).verified).toBe(true);
    adapter.corruptStoredChecksum('h-sec-ok', 'fnv1a64:0000000000000000');
    expect(verifyHeadIntegrity(store, adapter, 'fld-f', 'owner-1', 'h-sec-ok', 1040).verified).toBe(false);
  });

  it('13. Recovery after interrupted synchronization via durable SyncCheckpoint', () => {
    const store = new HydraStore();
    const adapter = new MemoryHeadStorageAdapter('mem');
    store.registerShard(makeShard('sh-1', 'prov-a', 'ACC_A', 'ns-a', 'A'));
    store.registerShard(makeShard('sh-2', 'prov-b', 'ACC_B', 'ns-b', 'B'));
    store.createFolder({ folderId: 'fld-rec', ownerId: 'owner-1', name: 'Photos', nowMs: 1000 });
    store.addHead({ folderId: 'fld-rec', ownerId: 'owner-1', headId: 'h-main', label: 'Main', shardIds: ['sh-1'], makeMain: true, nowMs: 1001 });
    store.addHead({ folderId: 'fld-rec', ownerId: 'owner-1', headId: 'h-sec', label: 'Secondary', shardIds: ['sh-2'], makeMain: false, nowMs: 1002 });

    store.writeAssetToMainHead('fld-rec', 'owner-1', makeAsset('p1', '/1.raw', 100, 'sha:1'), 1010);
    store.writeAssetToMainHead('fld-rec', 'owner-1', makeAsset('p2', '/2.raw', 200, 'sha:2'), 1011);
    store.writeAssetToMainHead('fld-rec', 'owner-1', makeAsset('p3', '/3.raw', 300, 'sha:3'), 1012);

    adapter.injectInterruptAfter('h-sec', 1);
    const rep1 = executeSync(store, adapter, 'fld-rec', 'owner-1', 'on_demand', 1020);
    expect(rep1.allSucceeded).toBe(false);
    expect(rep1.outcomes[0]?.syncState).toBe('interrupted');
    expect(rep1.outcomes[0]?.transferredAssets).toBe(1);

    const resumePlan = planSync(store, 'fld-rec', 'owner-1', 'on_demand');
    expect(resumePlan.steps[0]?.action).toBe('resume_checkpoint');
    expect(resumePlan.steps[0]?.resumeFromIndex).toBe(1);

    const recovered = resumeInterruptedSync(store, adapter, 'fld-rec', 'owner-1', 'h-sec', 1030);
    expect(recovered.syncState).toBe('synced');
    expect(recovered.resumedFromCheckpoint).toBe(true);
    expect(recovered.transferredAssets).toBe(3);
    expect(verifyHeadIntegrity(store, adapter, 'fld-rec', 'owner-1', 'h-sec', 1040).verified).toBe(true);
  });

  it('15. KloksBLOOD parity: deterministic FNV-1a64 checksum, credential guard, and compatibility shim', () => {
    const assets: HydraAsset[] = [
      makeAsset('a1', '/a.txt', 10, 'sha256:abc'),
      makeAsset('a2', '/b.txt', 20, 'sha256:def'),
    ];
    const cs1 = computeManifestChecksum(assets);
    const cs2 = computeManifestChecksum(assets);
    expect(cs1).toBe(cs2);
    expect(cs1.startsWith('fnv1a64:')).toBe(true);

    const store = new HydraStore();
    expect(() =>
      store.registerShard(makeShard('sh-bad', 'prov-db', 'postgres://user:pass@host/db', 'ns', 'Bad')),
    ).toThrow(HydraDomainError);

    expect(HYDRIVE_COMPAT_REMOVAL_VERSION).toBe('4.0.0');
    const compat = new HydriveCompatAdapter();
    compat.registerShard(makeShard('sh-c1', 'object-store', 'ACC_C1', 'bkt/c', 'Compat'));
    compat.createFolder({ folderId: 'fld-c', ownerId: 'owner-1', name: 'Migrated', nowMs: 100 });
    const head = compat.attachHead({ folderId: 'fld-c', ownerId: 'owner-1', headId: 'h-c', label: 'Main', shardIds: ['sh-c1'], makeMain: true, nowMs: 101 });
    expect(head.role).toBe('main');
  });
});
