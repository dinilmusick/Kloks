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
