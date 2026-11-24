import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatCanonicalWorkspaceFolderName } from '../workspace/WorkspaceCanonical.js';
import { resolveWorkspaceConnection } from './workspaceBucketSyncCore.js';
import { getWorkspaceFolderPrefix, normalizeWorkspaceStoragePath } from './workspaceFileCore.js';

const workspaceMocks = vi.hoisted(() => ({
  queryUnifiedDb: vi.fn(),
  resolveUserStorageConnectionSecret: vi.fn(),
  resolveUserWorkspaceStorageAssociation: vi.fn(),
  listUserStorageConnections: vi.fn(),
  testBackblazeCredentials: vi.fn(),
  createGoogleDriveWorkspaceClient: vi.fn(),
  syncWorkspaceCreateToBucket: vi.fn(),
  syncWorkspaceDeleteToBucket: vi.fn(),
}));

vi.mock('./unifiedDb.js', () => ({
  queryUnifiedDb: workspaceMocks.queryUnifiedDb,
}));
vi.mock('./storageConnectionCore.js', () => ({
  resolveUserStorageConnectionSecret: workspaceMocks.resolveUserStorageConnectionSecret,
  resolveUserWorkspaceStorageAssociation: workspaceMocks.resolveUserWorkspaceStorageAssociation,
  listUserStorageConnections: workspaceMocks.listUserStorageConnections,
  testBackblazeCredentials: workspaceMocks.testBackblazeCredentials,
  createGoogleDriveWorkspaceClient: workspaceMocks.createGoogleDriveWorkspaceClient,
}));
vi.mock('./workspaceBucketSyncCore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./workspaceBucketSyncCore.js')>();
  return {
    ...actual,
    syncWorkspaceCreateToBucket: workspaceMocks.syncWorkspaceCreateToBucket,
    syncWorkspaceDeleteToBucket: workspaceMocks.syncWorkspaceDeleteToBucket,
  };
});

import { createWorkspace, updateWorkspace, deleteWorkspace, findUserWorkspace, getWorkspaces } from './workspaceCore.js';


describe('workspace application scoping', () => {
  it('uses an application namespace for canonical workspace folders', () => {
    expect(formatCanonicalWorkspaceFolderName('aiko', 'User One', 'Main')).toBe('ultrst_aiko_user_one_main');
    expect(formatCanonicalWorkspaceFolderName('depm', 'User One', 'Main')).toBe('ultrst_depm_user_one_main');
  });
});

describe('owner-bound storage connection resolution', () => {
  const profiles = {
    aiko: {
      storage_connections: [{ id: 'aiko-drive', provider: 'google_drive' }],
    },
    srkl: {
      storage_connections: [{ id: 'srkl-b2', provider: 'backblaze_b2' }],
    },
  };

  it('requires the exact connection ID saved on the workspace', () => {
    expect(resolveWorkspaceConnection(profiles, {
      storageProvider: 'google_drive',
      storageConnectionId: 'aiko-drive',
    })).toEqual({ id: 'aiko-drive', provider: 'google_drive' });
    expect(resolveWorkspaceConnection(profiles, {
      storageProvider: 'google_drive',
      storageConnectionId: 'missing-id',
    })).toBeNull();
    expect(resolveWorkspaceConnection(profiles, {
      storageProvider: 'backblaze_b2',
      storageConnectionId: 'aiko-drive',
    })).toBeNull();
  });

  it('does not fall back to primary or first connection for legacy cloud workspaces without an ID', () => {
    expect(resolveWorkspaceConnection(profiles, {
      storageProvider: 'google_drive',
    })).toBeNull();
  });
});

describe('workspace storage path containment', () => {
  it('normalizes only safe relative paths', () => {
    expect(normalizeWorkspaceStoragePath('projects/archive/file.db')).toBe('projects/archive/file.db');
    expect(getWorkspaceFolderPrefix({ workspacePath: './ultrst_aiko_user_main' })).toBe('ultrst_aiko_user_main');
    for (const unsafe of ['../secret', 'a/../../secret', '/absolute/path', 'C:/private/file', 'a//b', 'a/./b', '']) {
      expect(() => normalizeWorkspaceStoragePath(unsafe)).toThrow(/relative path|directory segments/i);
    }
  });

  it('permits only the empty list prefix, not empty file names', () => {
    expect(normalizeWorkspaceStoragePath('', true)).toBe('');
    expect(() => normalizeWorkspaceStoragePath('')).toThrow(/relative path/i);
  });
});

describe('verified owner workspace lookup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    workspaceMocks.queryUnifiedDb.mockResolvedValue({
      rows: [{
        id: 'owner-1',
        email: 'owner@example.test',
        username: 'owner',
        app_profiles: {
          depm: {
            workspaces: [{
              id: 'workspace-1',
              storageProvider: 'backblaze_b2',
              storageConnectionId: 'connection-1',
            }],
          },
        },
      }],
    });
    workspaceMocks.resolveUserStorageConnectionSecret.mockResolvedValue({
      id: 'connection-1',
      provider: 'backblaze_b2',
      enabled: true,
      b2BucketName: 'production-bucket',
    });
  });

  it('returns migrated legacy workspaces on the first canonical workspace read', async () => {
    let migrated = false;
    workspaceMocks.listUserStorageConnections.mockImplementation(async () => {
      migrated = true;
      return [];
    });
    workspaceMocks.queryUnifiedDb.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM "ultrst-users"')) {
        return {
          rows: [{
            id: 'owner-1',
            app_profiles: {
              depm: {
                workspaces: migrated ? [{ id: 'legacy-workspace', name: 'Migrated' }] : [],
                activeWorkspaceId: 'legacy-workspace',
              },
            },
          }],
        };
      }
      return { rows: [] };
    });

    await expect(getWorkspaces('owner-1')).resolves.toMatchObject({
      workspaces: [{ id: 'legacy-workspace', name: 'Migrated' }],
      activeWorkspaceId: 'legacy-workspace',
    });
  });

  it('keeps the workspace profile when remote cloud deletion fails', async () => {
    workspaceMocks.syncWorkspaceDeleteToBucket.mockRejectedValue(new Error('provider delete failed'));

    await expect(deleteWorkspace('owner-1', 'workspace-1'))
      .rejects.toThrow(/provider delete failed/i);

    expect(workspaceMocks.syncWorkspaceDeleteToBucket).toHaveBeenCalled();
    expect(workspaceMocks.queryUnifiedDb.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE "ultrst-users"')))
      .toBe(false);
  });

  it('does not resolve workspace IDs without a verified owner identity', async () => {
    await expect(findUserWorkspace('workspace-1')).resolves.toEqual({
      user: null,
      workspace: null,
      connection: null,
    });
    expect(workspaceMocks.queryUnifiedDb).not.toHaveBeenCalled();
  });

  it('supports legacy-only workspace profiles without scanning other owners', async () => {
    workspaceMocks.queryUnifiedDb.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM "ultrst-users"')) return { rows: [] };
      if (sql.includes('FROM "srkl_application_profiles"')) {
        expect(params).toEqual(['owner-1']);
        return {
          rows: [{
            id: 'owner-1',
            email: 'owner@example.test',
            username: 'owner',
            app_profiles: {
              depm: {
                workspaces: [{
                  id: 'legacy-workspace',
                  storageProvider: 'backblaze_b2',
                  storageConnectionId: 'connection-1',
                }],
              },
            },
          }],
        };
      }
      return { rows: [] };
    });

    await expect(findUserWorkspace('legacy-workspace', undefined, 'owner-1')).resolves.toMatchObject({
      user: { id: 'owner-1' },
      workspace: { id: 'legacy-workspace' },
      connection: { id: 'connection-1', __ownerUserId: 'owner-1' },
    });
  });

  it('queries only the authenticated owner and returns an owner-bound connection', async () => {
    await expect(findUserWorkspace('workspace-1', undefined, 'owner-1')).resolves.toMatchObject({
      user: { id: 'owner-1' },
      workspace: { id: 'workspace-1', storageConnectionId: 'connection-1' },
      connection: {
        id: 'connection-1',
        provider: 'backblaze_b2',
        __ownerUserId: 'owner-1',
      },
    });

    expect(workspaceMocks.queryUnifiedDb).toHaveBeenCalledWith(
      expect.stringContaining('WHERE id = $1 OR email = $1'),
      ['owner-1'],
      undefined,
    );
    expect(workspaceMocks.resolveUserStorageConnectionSecret).toHaveBeenCalledWith(
      'owner-1',
      'connection-1',
      expect.any(Function),
      'backblaze_b2',
    );
  });
});


describe('Luth-owned Google Drive workspace profile fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    workspaceMocks.listUserStorageConnections.mockResolvedValue([]);
    workspaceMocks.syncWorkspaceCreateToBucket.mockResolvedValue(undefined);
    workspaceMocks.syncWorkspaceDeleteToBucket.mockResolvedValue(undefined);
  });

  it('creates, updates and deletes using the SRKL profile when ultrst-users is absent', async () => {
    let profiles: Record<string, any> = { unrelated: { preserved: true } };
    const writes: string[] = [];
    workspaceMocks.queryUnifiedDb.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('"ultrst-users"')) {
        throw Object.assign(new Error('relation "ultrst-users" does not exist'), { code: '42P01' });
      }
      if (sql.startsWith('SELECT') && sql.includes('"srkl_application_profiles"')) {
        return { rows: params[0] === 'owner-1' ? [
          { id: 'owner-1', username: 'owner', app_profiles: profiles },
        ] : [] };
      }
      if (sql.startsWith('UPDATE "srkl_application_profiles"')) {
        expect(params[1]).toBe('owner-1');
        writes.push(sql);
        profiles = JSON.parse(String(params[0]));
        return { rows: [{ id: 'owner-1' }] };
      }
      return { rows: [] };
    });

    const created = await createWorkspace('owner-1', {
      name: 'Studio',
      storageProvider: 'local_fs',
    }, { WORKSPACE_APP_ID: 'aiko' });
    expect(created.workspace).toMatchObject({ name: 'Studio', storageProvider: 'local_fs' });
    expect(profiles.unrelated).toEqual({ preserved: true });
    const id = created.workspace.id;
    await updateWorkspace('owner-1', {
      action: 'update', workspaceId: id, updates: { description: 'Mixes' },
    }, { WORKSPACE_APP_ID: 'aiko' });
    expect(profiles.aiko.workspaces[0].description).toBe('Mixes');

    await deleteWorkspace('owner-1', id, { WORKSPACE_APP_ID: 'aiko' });
    expect(profiles.aiko.workspaces).toEqual([]);
    expect(profiles.unrelated).toEqual({ preserved: true });
    expect(writes.length).toBe(3);
    expect(workspaceMocks.queryUnifiedDb.mock.calls
      .some(([sql]) => String(sql).startsWith('UPDATE "ultrst-users"'))).toBe(false);
  });

  it('creates two independently rooted Google Drive workspaces on the same Luth-owned connection', async () => {
    let profiles: Record<string, any> = {};
    const connection = { id: 'drive-1', provider: 'google_drive', enabled: true, label: 'Drive' };
    const rootIds: string[] = [];
    workspaceMocks.listUserStorageConnections.mockResolvedValue([connection]);
    workspaceMocks.resolveUserStorageConnectionSecret.mockResolvedValue(connection);
    workspaceMocks.createGoogleDriveWorkspaceClient.mockImplementation(
      async (ownerId: string, connectionId: string, _query: unknown, rootId: string) => {
        expect(ownerId).toBe('owner-1');
        expect(connectionId).toBe('drive-1');
        rootIds.push(rootId);
        return {
          getAccountIdentity: async () => ({ accountId: 'google-account' }),
          selectRootFolder: async () => ({ id: rootId, name: 'Folder ' + rootId }),
        };
      },
    );
    workspaceMocks.queryUnifiedDb.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('"ultrst-users"')) {
        throw Object.assign(new Error('relation "ultrst-users" does not exist'), { code: '42P01' });
      }
      if (sql.startsWith('SELECT') && sql.includes('"srkl_application_profiles"')) {
        return { rows: params[0] === 'owner-1' ? [
          { id: 'owner-1', username: 'owner', app_profiles: profiles },
        ] : [] };
      }
      if (sql.startsWith('UPDATE "srkl_application_profiles"')) {
        profiles = JSON.parse(String(params[0]));
        return { rows: [{ id: 'owner-1' }] };
      }
      return { rows: [] };
    });

    for (const rootId of ['root-a', 'root-b']) {
      const created = await createWorkspace('owner-1', {
        name: 'Studio ' + rootId, storageProvider: 'google_drive',
        storageConnectionId: 'drive-1', googleRootFolderId: rootId,
      }, { WORKSPACE_APP_ID: 'aiko' });
      expect(created.workspace).toMatchObject({
        storageProvider: 'google_drive',
        storageConnectionId: 'drive-1',
        googleRootFolderId: rootId,
      });
    }
    expect(rootIds).toEqual(['root-a', 'root-b']);
    expect(profiles.aiko.workspaces).toHaveLength(2);
    expect(profiles.aiko.workspaces.map((w: any) => w.googleRootFolderId))
      .toEqual(['root-a', 'root-b']);
    expect(connection).not.toHaveProperty('googleRootFolderId');
    expect(workspaceMocks.syncWorkspaceCreateToBucket).toHaveBeenCalledTimes(2);
  });

  it('never provisions or mutates another identity without an existing Luth profile', async () => {
    workspaceMocks.queryUnifiedDb.mockImplementation(async (sql: string) => {
      if (sql.includes('"ultrst-users"')) {
        throw Object.assign(new Error('relation "ultrst-users" does not exist'), { code: '42P01' });
      }
      return { rows: [] };
    });
    await expect(createWorkspace('foreign-user', { name: 'Foreign' }, { WORKSPACE_APP_ID: 'aiko' }))
      .rejects.toThrow(/verified Luth user has no canonical workspace profile/i);
    expect(workspaceMocks.syncWorkspaceCreateToBucket).not.toHaveBeenCalled();
  });
});
