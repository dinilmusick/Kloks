import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createGoogleDriveWorkspaceClient,
  listUserStorageConnections,
  resolveUserStorageConnectionSecret,
  selectGoogleDriveRootFolder,
} from './storageConnectionCore.js';

const FOLDER = 'application/vnd.google-apps.folder';

afterEach(() => { vi.unstubAllGlobals(); });

describe('Google Drive owner connection and independent workspace roots', () => {
  it('supports two Luth owners with multiple connections and isolated folders without rewriting account roots', async () => {
    const users = new Map<string, Record<string, any>>();
    const makeConnections = (owner: string) => [1, 2].map((index) => ({
      id: `conn-${owner}-${index}`,
      provider: 'google_drive',
      label: `Drive ${owner} ${index}`,
      enabled: true,
      googleEmail: `${owner}-${index}@example.test`,
      googleAccountId: `account-${owner}-${index}`,
      googleAccessToken: `access-${owner}-${index}`,
      googleRefreshToken: `refresh-${owner}-${index}`,
      googleRootFolderId: 'legacy-connection-root',
      googleRootFolderName: 'Legacy My Drive',
    }));
    for (const owner of ['owner-a', 'owner-b']) {
      users.set(owner, {
        id: owner, email: `${owner}@example.test`,
        app_profiles: { srkl: { storage_connections: makeConnections(owner) } },
      });
    }
    const query = async (sql: string, params: unknown[] = []) => {
      if (sql.includes('SELECT') && sql.includes('"ultrst-users"')) {
        const user = users.get(String(params[0]));
        return { rows: user ? [structuredClone(user)] : [] };
      }
      if (sql.includes('SELECT') && sql.includes('"srkl_application_profiles"')) {
        return { rows: [] };
      }
      if (sql.startsWith('UPDATE "ultrst-users"')) {
        const id = String(params[1]);
        const user = users.get(id);
        if (!user) throw new Error('Non-owner profile mutation attempted');
        user.app_profiles = JSON.parse(String(params[0]));
        return { rows: [] };
      }
      if (sql.includes('SELECT id, credentials')) {
        return { rows: [{
          id: 'system', credentials: {
            googleDriveOAuth: {
              clientId: 'one-system-client',
              clientSecret: 'one-system-client-secret',
              redirectUri: 'https://broker.example.test/callback',
              stateSecret: 'storage-account-isolation-hmac-state-secret-key',
            },
            storageConnections: {
              encryptionKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              encryptionKeyVersion: 1,
            },
          },
        }] };
      }
      return { rows: [] };
    };

    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const route = new URL(String(url));
      const bearer = new Headers(init?.headers).get('Authorization') || '';
      const match = bearer.match(/^Bearer access-(owner-[ab])-([12])$/);
      if (!match) return new Response('access denied', { status: 403 });
      if (route.pathname.endsWith('/about')) {
        return new Response(JSON.stringify({
          user: { permissionId: `account-${match[1]}-${match[2]}`, emailAddress: `${match[1]}-${match[2]}@example.test` },
        }), { status: 200 });
      }
      if (route.pathname.includes('/files/')) {
        const id = decodeURIComponent(route.pathname.split('/').pop() || '');
        return new Response(JSON.stringify({
          id, name: id, mimeType: FOLDER, parents: ['root'],
        }), { status: 200 });
      }
      if (route.pathname.endsWith('/files')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      throw new Error('Unrecognized mocked Drive endpoint');
    });
    vi.stubGlobal('fetch', fetcher);

    const folderA = await selectGoogleDriveRootFolder('owner-a', 'conn-owner-a-1', 'folder-one', query as any);
    const folderB = await selectGoogleDriveRootFolder('owner-a', 'conn-owner-a-1', 'folder-two', query as any);
    expect([folderA.id, folderB.id]).toEqual(['folder-one', 'folder-two']);

    const firstWorkspace = await createGoogleDriveWorkspaceClient('owner-a', 'conn-owner-a-1', query as any, folderA.id);
    const secondWorkspace = await createGoogleDriveWorkspaceClient('owner-a', 'conn-owner-a-1', query as any, folderB.id);
    const otherConnection = await createGoogleDriveWorkspaceClient('owner-a', 'conn-owner-a-2', query as any, 'folder-three');
    const otherOwner = await createGoogleDriveWorkspaceClient('owner-b', 'conn-owner-b-1', query as any, 'folder-four');

    expect(firstWorkspace.getConnectionMetadata().googleRootFolderId).toBe('folder-one');
    expect(secondWorkspace.getConnectionMetadata().googleRootFolderId).toBe('folder-two');
    expect(otherConnection.getConnectionMetadata().googleRootFolderId).toBe('folder-three');
    expect(otherOwner.getConnectionMetadata().googleRootFolderId).toBe('folder-four');

    expect(users.get('owner-a')?.app_profiles.srkl.storage_connections)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'conn-owner-a-1', googleRootFolderId: 'legacy-connection-root' }),
        expect.objectContaining({ id: 'conn-owner-a-2', googleRootFolderId: 'legacy-connection-root' }),
      ]));
    expect(users.get('owner-b')?.app_profiles.srkl.storage_connections)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'conn-owner-b-1', googleRootFolderId: 'legacy-connection-root' }),
        expect.objectContaining({ id: 'conn-owner-b-2', googleRootFolderId: 'legacy-connection-root' }),
      ]));
    for (const user of users.values()) {
      const stored = JSON.stringify(user.app_profiles);
      expect(stored).not.toContain('access-owner-');
      expect(stored).not.toContain('refresh-owner-');
      expect(stored).toContain('secretCiphertext');
    }

    expect(await resolveUserStorageConnectionSecret('owner-b', 'conn-owner-a-1', query as any, 'google_drive'))
      .toBeNull();
    const connectionsA = await listUserStorageConnections('owner-a', query as any);
    expect(connectionsA).toHaveLength(2);
    expect(JSON.stringify(connectionsA)).not.toContain('secretCiphertext');
  });
});

describe('Google Drive credential resolution failure classification', () => {
  const credentialsQuery = async () => ({
    rows: [{
      id: 'system',
      credentials: {
        googleDriveOAuth: {
          clientId: 'one-system-client',
          clientSecret: 'one-system-client-secret',
          redirectUri: 'https://broker.example.test/callback',
          stateSecret: 'storage-account-isolation-hmac-state-secret-key',
        },
        storageConnections: { encryptionKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', encryptionKeyVersion: 1 },
      },
    }],
  });

  function legacyProfileQuery(connections: Record<string, any>[]) {
    return async (sql: string, params: unknown[] = []) => {
      if (sql.includes('"ultrst-credentials"')) return credentialsQuery();
      if (sql.includes('"srkl_application_profiles"')) return { rows: [] };
      if (sql.includes('"ultrst-users"')) {
        return { rows: [{
          id: 'owner-a', email: 'owner-a@example.test',
          app_profiles: { srkl: { storage_connections: structuredClone(connections) } },
        }] };
      }
      return { rows: [] };
    };
  }

  it('rejects a connection without stored credentials with a reconnect code', async () => {
    const query = legacyProfileQuery([{
      id: 'conn-no-tokens', provider: 'google_drive', label: 'Drive', enabled: true,
      googleEmail: 'artist@example.test', googleAccountId: 'perm-123',
    }]);
    await expect(createGoogleDriveWorkspaceClient('owner-a', 'conn-no-tokens', query as any))
      .rejects.toMatchObject({ code: 'GOOGLE_DRIVE_RECONNECT_REQUIRED' });
  });

  it('rejects an unknown or disabled connection with a not-found code', async () => {
    const query = legacyProfileQuery([]);
    await expect(createGoogleDriveWorkspaceClient('owner-a', 'conn-missing', query as any))
      .rejects.toMatchObject({ code: 'GOOGLE_DRIVE_CONNECTION_NOT_FOUND' });
  });

  it('classifies Google Drive HTTP failures with a code and safe reason', async () => {
    const query = legacyProfileQuery([{
      id: 'conn-http-fail', provider: 'google_drive', label: 'Drive', enabled: true,
      googleEmail: 'artist@example.test', googleAccountId: 'perm-123',
      googleAccessToken: 'access-x', googleRefreshToken: 'refresh-x',
    }]);
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      if (new URL(String(url)).pathname.endsWith('/about')) {
        return new Response(JSON.stringify({ error: { code: 403, message: 'Drive API has not been used', errors: [{ reason: 'accessNotConfigured' }] } }), { status: 403 });
      }
      throw new Error('Unrecognized mocked Drive endpoint');
    });
    vi.stubGlobal('fetch', fetcher);
    await expect(createGoogleDriveWorkspaceClient('owner-a', 'conn-http-fail', query as any))
      .rejects.toMatchObject({ code: 'GOOGLE_DRIVE_HTTP_403', reason: 'accessNotConfigured' });
  });

  it('rejects an identity mismatch against the saved connection', async () => {
    const query = legacyProfileQuery([{
      id: 'conn-mismatch', provider: 'google_drive', label: 'Drive', enabled: true,
      googleEmail: 'artist@example.test', googleAccountId: 'perm-saved',
      googleAccessToken: 'access-x', googleRefreshToken: 'refresh-x',
    }]);
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      if (new URL(String(url)).pathname.endsWith('/about')) {
        return new Response(JSON.stringify({ user: { permissionId: 'perm-other', emailAddress: 'other@example.test' } }), { status: 200 });
      }
      throw new Error('Unrecognized mocked Drive endpoint');
    });
    vi.stubGlobal('fetch', fetcher);
    await expect(createGoogleDriveWorkspaceClient('owner-a', 'conn-mismatch', query as any))
      .rejects.toMatchObject({ code: 'GOOGLE_DRIVE_IDENTITY_MISMATCH' });
  });

  it('verifies identity and lists folders after a successful verification', async () => {
    const query = legacyProfileQuery([{
      id: 'conn-good', provider: 'google_drive', label: 'Drive', enabled: true,
      googleEmail: 'artist@example.test', googleAccountId: 'perm-123',
      googleAccessToken: 'access-x', googleRefreshToken: 'refresh-x',
    }]);
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      const route = new URL(String(url));
      if (route.pathname.endsWith('/about')) {
        return new Response(JSON.stringify({ user: { permissionId: 'perm-123', emailAddress: 'artist@example.test' } }), { status: 200 });
      }
      if (route.pathname.endsWith('/files')) {
        return new Response(JSON.stringify({ files: [{ id: 'folder-nine', name: 'Workspaces', mimeType: FOLDER }] }), { status: 200 });
      }
      throw new Error('Unrecognized mocked Drive endpoint');
    });
    vi.stubGlobal('fetch', fetcher);
    const client = await createGoogleDriveWorkspaceClient('owner-a', 'conn-good', query as any);
    const identity = await client.getAccountIdentity();
    expect(identity.accountId).toBe('perm-123');
    const folders = await client.listFolders();
    expect(folders.some((folder) => folder.id === 'folder-nine')).toBe(true);
  });
});
