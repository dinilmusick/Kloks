import { describe, expect, it } from 'vitest';
import { deleteCanonicalStorageConnection, listCanonicalStorageConnections } from './canonicalStorageRegistry.js';

describe('canonical storage registry', () => {
  it('scopes connection listing by authenticated owner', async () => {
    const calls: Array<{sql:string;params?:unknown[]}> = [];
    const query = async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [{ id:'11111111-1111-1111-1111-111111111111', owner_user_id:'user-a', provider_id:'backblaze_b2', provider_account_id:'acct-a', display_name:'B2', metadata:{role:'primary',enabled:true}, created_at:new Date().toISOString(), updated_at:new Date().toISOString() }] };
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
