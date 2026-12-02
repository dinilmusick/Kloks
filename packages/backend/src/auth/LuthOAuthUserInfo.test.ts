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

import { DEFAULT_LUTH_URL } from '@dinilmusick/gutts/auth';
import { verifyLuthMcpAccessToken } from './LuthOAuthUserInfo.js';

describe('MCP audience-bound Luth OAuth verification', () => {
  const resource = 'https://aiko.example.test';
  function token(claims: Record<string, unknown>): string {
    const encode = (value: Record<string, unknown>) =>
      btoa(JSON.stringify(value)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    return encode({ alg: 'RS256', typ: 'at+jwt' }) + '.' +
      encode({ iss: new URL('/api/auth', DEFAULT_LUTH_URL).href,
        aud: [resource, 'https://luth.example.test/api/auth/oauth2/userinfo'],
        exp: Math.floor(Date.now() / 1000) + 300, ...claims }) + '.signature';
  }
  it('accepts only a valid-resource JWT after official live UserInfo confirms identity', async () => {
    const transport = vi.fn(async () => Response.json({sub:'alice', email:'a@example.test'})) as unknown as typeof fetch;
    expect(await verifyLuthMcpAccessToken(token({}), resource, transport))
      .toMatchObject({id:'alice',email:'a@example.test'});
    expect(transport).toHaveBeenCalledOnce();
  });
  it('rejects other audiences, expired grants and opaque tokens without calling UserInfo', async () => {
    const transport = vi.fn(async () => Response.json({sub:'alice',email:'a@example.test'})) as unknown as typeof fetch;
    expect(await verifyLuthMcpAccessToken(token({aud:'https://other.example.test'}), resource, transport)).toBeNull();
    expect(await verifyLuthMcpAccessToken(token({exp:1}), resource, transport)).toBeNull();
    expect(await verifyLuthMcpAccessToken('opaque-token-value-12345', resource, transport)).toBeNull();
    expect(transport).not.toHaveBeenCalled();
  });
  it('requires Luth to accept the precise access token even when audience matches', async () => {
    expect(await verifyLuthMcpAccessToken(token({}), resource,
      (async () => new Response('revoked',{status:401})) as typeof fetch)).toBeNull();
  });

  it('fails over across skipoConfig.authentication.luthUrls on 503/network while never failing over on 401', async () => {
    const luthA = 'https://luth-a.example.test';
    const luthB = 'https://luth-b.example.test';
    const seenFailover: string[] = [];
    const failoverTransport = vi.fn(async (input: RequestInfo | URL) => {
      const origin = new URL(String(input)).origin;
      seenFailover.push(origin);
      if (origin === luthA) return new Response('unavailable', { status: 503 });
      return Response.json({ sub: 'alice', email: 'alice@example.test', name: 'Alice' });
    }) as unknown as typeof fetch;

    const user = await verifyLuthOAuthAccessToken('Bearer valid_access_token_123456', {
      transport: failoverTransport,
      skipoConfig: { authentication: { luthUrls: [luthA, luthB] } },
    });
    expect(user).toEqual({ id: 'alice', email: 'alice@example.test', name: 'Alice' });
    expect(seenFailover).toEqual([luthA, luthB]);

    const seen401: string[] = [];
    const rejectTransport = vi.fn(async (input: RequestInfo | URL) => {
      seen401.push(new URL(String(input)).origin);
      return new Response('unauthorized', { status: 401 });
    }) as unknown as typeof fetch;
    expect(await verifyLuthOAuthAccessToken('Bearer valid_access_token_123456', {
      transport: rejectTransport,
      luthUrls: [luthA, luthB],
    })).toBeNull();
    expect(seen401).toEqual([luthA]);
  });
});
