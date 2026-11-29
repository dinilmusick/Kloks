import { describe, expect, it } from 'vitest';
import {
  deleteCanonicalStorageConnection,
  listCanonicalStorageConnections,
  listCanonicalStorageConnectionsWithSecrets,
  resolveCanonicalStorageConnectionSecret,
  upsertCanonicalStorageConnection,
} from './canonicalStorageRegistry.js';

describe('canonical storage registry', () => {
  it('scopes connection listing by authenticated owner', async () => {
    const calls: Array<{sql:string;params?:unknown[]}> = [];
    const query = async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [{ id:'11111111-1111-1111-1111-111111111111', owner_user_id:'user-a', provider_id:'backblaze_b2', provider_account_id:'acct-a', display_name:'B2', metadata:{role:'primary',enabled:true}, created_at:new Date().toISOString(), updated_at:new Date().toISOString(), credential_envelope:{version:1,algorithm:'AES-GCM-256',iv:'AAAA',ciphertext:'AAAA'} }] };
    };
    const result = await listCanonicalStorageConnections('user-a', query);
    expect(result[0].id).toBe('11111111-1111-1111-1111-111111111111');
    expect(calls[0].params?.[0]).toBe('user-a');
    expect(calls[0].sql).toContain('a.owner_user_id=$1');
  });

  it('refuses deletion when a workspace owns the provider connection', async () => {
    const query = async (_sql: string) => ({
      rows: [{ id:'11111111-1111-1111-1111-111111111111', workspace_id:'workspace-a' }],
    });
    await expect(deleteCanonicalStorageConnection('user-a','11111111-1111-1111-1111-111111111111',query))
      .rejects.toThrow('associated with a workspace');
  });
});

const KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function b64url(bytes: Uint8Array): string {
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function unb64(value: string): ArrayBuffer {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4), '='));
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return buffer;
}

async function encryptForTest(connectionId: string, payload: Record<string, unknown>): Promise<Record<string, any>> {
  const key = await crypto.subtle.importKey('raw', unb64(KEY), { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode('ultrst-provider-connection:v1:' + connectionId);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  return { version: 1, algorithm: 'AES-GCM-256', iv: b64url(iv), ciphertext: b64url(new Uint8Array(ciphertext)) };
}

const UUID = '22222222-2222-2222-2222-222222222222';

function accountRow(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: UUID, owner_user_id: 'user-a', workspace_id: null, provider_id: 'google_drive',
    provider_account_id: 'perm-123', display_name: 'Google Drive — artist@example.test',
    metadata: { role: 'primary', enabled: true, googleEmail: 'artist@example.test', googleAccountId: 'perm-123' },
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    credential_envelope: null, token_type: 'Bearer', credential_type: 'OAUTH_ACCESS_TOKEN',
    connection_scopes: [], connection_expires_at: null,
    ...overrides,
  };
}

function registryQuery(rows: Record<string, any>[]) {
  return async (sql: string) => {
    if (sql.includes('FROM public.srkl_provider_accounts')) return { rows: structuredClone(rows) };
    if (sql.includes('FROM public."ultrst-credentials"') || sql.includes('SELECT id, credentials')) {
      return { rows: [{ id: 'system', credentials: { storageConnections: { encryptionKey: KEY, encryptionKeyVersion: 1 } } }] };
    }
    return { rows: [] };
  };
}

describe('canonical storage credential integrity', () => {
  it('hides incomplete connections (no active credential row) from listings', async () => {
    const orphan = accountRow();
    const query = registryQuery([orphan]);
    const listed = await listCanonicalStorageConnections('user-a', query);
    expect(listed).toEqual([]);
  });

  it('skips undecryptable envelopes in secret listings but keeps valid ones', async () => {
    const validEnvelope = await encryptForTest(UUID, { accessToken: 'g-access', refreshToken: 'g-refresh', expiresAt: Date.now() + 3600_000, tokenType: 'Bearer' });
    const corrupt = accountRow({ id: '33333333-3333-3333-3333-333333333333', credential_envelope: { version: 1, algorithm: 'AES-GCM-256', iv: 'AAAA', ciphertext: 'AAAA' } });
    const valid = accountRow({ credential_envelope: validEnvelope });
    const query = registryQuery([corrupt, valid]);
    const listed = await listCanonicalStorageConnectionsWithSecrets('user-a', query);
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(UUID);
    expect(listed[0].googleAccessToken).toBe('g-access');
  });

  it('fails resolution explicitly with a reconnect code when credentials are missing', async () => {
    const query = registryQuery([accountRow()]);
    await expect(resolveCanonicalStorageConnectionSecret('user-a', UUID, query, 'google_drive'))
      .rejects.toMatchObject({ code: 'GOOGLE_DRIVE_CREDENTIALS_MISSING' });
  });

  it('fails resolution explicitly with an invalid-credential code when decryption fails', async () => {
    const query = registryQuery([accountRow({ credential_envelope: { version: 1, algorithm: 'AES-GCM-256', iv: 'AAAA', ciphertext: 'AAAA' } })]);
    await expect(resolveCanonicalStorageConnectionSecret('user-a', UUID, query, 'google_drive'))
      .rejects.toMatchObject({ code: 'GOOGLE_DRIVE_CREDENTIALS_INVALID' });
  });

  it('resolves a complete valid OAuth connection with its tokens', async () => {
    const envelope = await encryptForTest(UUID, { accessToken: 'g-access', refreshToken: 'g-refresh', expiresAt: 123, tokenType: 'Bearer' });
    const query = registryQuery([accountRow({ credential_envelope: envelope })]);
    const resolved = await resolveCanonicalStorageConnectionSecret('user-a', UUID, query, 'google_drive');
    expect(resolved.googleAccessToken).toBe('g-access');
    expect(resolved.googleRefreshToken).toBe('g-refresh');
    expect(resolved.googleAccountId).toBe('perm-123');
  });

  it('serializes numeric Google Drive expiresAt as an ISO-8601 timestamp string', async () => {
    const insertedParams: unknown[][] = [];
    const expiresAtMs = 1795880000000;
    const query = async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM public."ultrst-credentials"') || sql.includes('SELECT id, credentials')) {
        return { rows: [{ id: 'system', credentials: { storageConnections: { encryptionKey: KEY, encryptionKeyVersion: 1 } } }] };
      }
      if (sql.includes('INSERT INTO public.srkl_provider_connections')) {
        insertedParams.push(params);
      }
      return { rows: [] };
    };
    await upsertCanonicalStorageConnection('user-a', {
      id: UUID,
      provider: 'google_drive',
      providerAccountId: 'perm-123',
      googleAccountId: 'perm-123',
      googleEmail: 'artist@example.test',
      googleAccessToken: 'g-access',
      googleRefreshToken: 'g-refresh',
      googleAccessTokenExpiresAt: expiresAtMs,
    }, query);
    expect(insertedParams).toHaveLength(1);
    expect(insertedParams[0][4]).toBe(new Date(expiresAtMs).toISOString());
  });
});
