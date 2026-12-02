import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApplicationAuthClient, DEFAULT_LUTH_URL, extractLuthToken, isPublicRoute, verifyLuthRequest } from './auth.js';

afterEach(() => vi.unstubAllGlobals());

describe('single canonical OAuth identity client', () => {
  it('exports one known public Luth issuer without a trusted-client origin catalogue', () => {
    expect(DEFAULT_LUTH_URL).toMatch(/^https:\/\//);
    expect(isPublicRoute('/api/auth/oidc/start')).toBe(true);
    expect(isPublicRoute('/api/private-workspace')).toBe(false);
  });

  it('never authenticates through a foreign cookie or x-api-key fallback', async () => {
    const request = new Request('https://unlisted-app.example.test/api/private', {
      headers: { cookie: 'better-auth.session_token=fake', 'x-api-key': 'fake-key' },
    });
    expect(extractLuthToken(request)).toBe('');
    const result = await verifyLuthRequest(request);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(401);
  });

  it('verifies bearer identity using live official UserInfo and never reuses a stale cache', async () => {
    const transport = vi.fn()
      .mockResolvedValueOnce(Response.json({
        sub: 'luth-user', email: 'owner@example.test', name: 'Owner',
      }))
      .mockResolvedValueOnce(Response.json({ error: 'invalid_token' }, { status: 401 }));
    vi.stubGlobal('fetch', transport);
    const request = new Request('https://unlisted-app.example.test/api/private', {
      headers: { authorization: 'Bearer verified-opaque-oauth-token-123456' },
    });
    expect(await verifyLuthRequest(request)).toEqual({
      id: 'luth-user', email: 'owner@example.test', name: 'Owner', role: 'user',
    });
    const second = await verifyLuthRequest(request);
    expect(second).toBeInstanceOf(Response);
    expect((second as Response).status).toBe(401);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(String(transport.mock.calls[0]?.[0])).toContain('/api/auth/oauth2/userinfo');
    expect(transport.mock.calls[0]?.[1]?.credentials).toBe('omit');
  });

  it('fails over across skipoConfig.authentication.luthUrls on 503 while never failing over on 401', async () => {
    const luthA = 'https://luth-a.example.test';
    const luthB = 'https://luth-b.example.test';
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const origin = new URL(String(input)).origin;
      seen.push(origin);
      if (origin === luthA) return Response.json({ error: 'unavailable' }, { status: 503 });
      return Response.json({ sub: 'u1', email: 'u1@example.test', name: 'U1' });
    }));
    const req = new Request('https://app.example.test/api/private', {
      headers: { authorization: 'Bearer verified-opaque-oauth-token-123456' },
    });
    expect(await verifyLuthRequest(req, { skipoConfig: { authentication: { luthUrls: [luthA, luthB] } } })).toEqual({
      id: 'u1', email: 'u1@example.test', name: 'U1', role: 'user',
    });
    expect(seen).toEqual([luthA, luthB]);

    const seen401: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      seen401.push(new URL(String(input)).origin);
      return Response.json({ error: 'invalid_token' }, { status: 401 });
    }));
    const denied = await verifyLuthRequest(req, { luthUrls: [luthA, luthB] });
    expect((denied as Response).status).toBe(401);
    expect(seen401).toEqual([luthA]);
  });

  it('binds globalThis to default fetch so browsers never throw Illegal invocation', async () => {
    vi.stubGlobal('fetch', function strictWindowFetch(this: unknown) {
      if (this !== globalThis) {
        return Promise.reject(new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation"));
      }
      return Promise.resolve(Response.json({
        authenticated: true,
        user: { id: 'u1', email: 'u1@example.test' },
        session: { id: 's1', expiresAt: '2026-12-08T00:00:00.000Z' },
      }));
    });
    const client = createApplicationAuthClient();
    await expect(client.getSession()).resolves.toMatchObject({ authenticated: true, user: { id: 'u1' } });
  });
});
