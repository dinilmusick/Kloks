import { describe, expect, it, vi } from 'vitest';
import { verifyLuthOAuthAccessToken } from './LuthOAuthUserInfo.js';

describe('canonical Luth bearer for external resource servers', () => {
  it('uses official live UserInfo without origin, caller-ID or downstream app secrets', async () => {
    const transport = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      expect(init?.cache).toBe('no-store');
      expect(init?.credentials).toBe('omit');
      expect(init?.redirect).toBe('error');
      expect((init?.headers as Record<string, string>)?.authorization).toBe('Bearer valid_access_token_123456');
      return Response.json({ sub: 'alice', email: 'alice@example.test', name: 'Alice' });
    }) as unknown as typeof fetch;
    const result = await verifyLuthOAuthAccessToken('Bearer valid_access_token_123456', transport);
    expect(result).toEqual({ id: 'alice', email: 'alice@example.test', name: 'Alice' });
  });

  it('rejects malformed, expired, revoked and unverified identifiers', async () => {
    const upstream = vi.fn(async () => Response.json({ sub: 'alice', email: 'alice@example.test' })) as unknown as typeof fetch;
    expect(await verifyLuthOAuthAccessToken('spoofed-header', upstream)).toBeNull();
    expect(await verifyLuthOAuthAccessToken('Bearer too-short', upstream)).toBeNull();
    expect(upstream).not.toHaveBeenCalled();
    for (const response of [
      new Response('Unauthorized', { status: 401 }),
      Response.json({ id: 'alice', email: 'alice@example.test' }),
      Response.json({ sub: 'alice', email: '' }),
      Response.json({ sub: '', email: 'alice@example.test' }),
    ]) {
      expect(await verifyLuthOAuthAccessToken('valid_access_token_123456',
        (async () => response) as typeof fetch)).toBeNull();
    }
  });
});
