import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_LUTH_URL } from '@dinilmusick/gutts/auth';
import {
  fetchLuthWithFailover,
  orderLuthOrigins,
  resolveLuthOrigins,
  validateLuthOrigin,
} from './luthFailover.js';

describe('ordered Luth failover configuration and transport', () => {
  it('normalizes ordered config.authentication.luthUrls and rejects unsafe URLs', () => {
    expect(resolveLuthOrigins(undefined)).toEqual([new URL(DEFAULT_LUTH_URL).origin]);
    expect(resolveLuthOrigins({ authentication: { luthUrls: [] } })).toEqual([
      new URL(DEFAULT_LUTH_URL).origin,
    ]);
    expect(
      resolveLuthOrigins({
        authentication: {
          luthUrls: [
            'https://luth-a.example.test/',
            'https://luth-b.example.test',
            'https://luth-a.example.test',
          ],
        },
      }),
    ).toEqual(['https://luth-a.example.test', 'https://luth-b.example.test']);

    for (const bad of ['http://luth.example.test', 'https://luth.example.test/api/auth', 'https://u:p@luth.example.test', 'not-a-url']) {
      expect(() => validateLuthOrigin(bad)).toThrow('INVALID_LUTH_ISSUER');
    }
  });

  it('orders trusted preferredOrigin first while ignoring unconfigured origins', () => {
    const origins = ['https://luth-a.example.test', 'https://luth-b.example.test'];
    expect(orderLuthOrigins(origins, 'https://luth-b.example.test')).toEqual([
      'https://luth-b.example.test',
      'https://luth-a.example.test',
    ]);
    expect(orderLuthOrigins(origins, 'https://rogue.example.test')).toEqual(origins);
  });

  it('fails over sequentially on 502/503/504, network error, and timeout', async () => {
    const seen: string[] = [];
    const transport = vi.fn(async (input: RequestInfo | URL) => {
      const origin = new URL(String(input)).origin;
      seen.push(origin);
      if (origin === 'https://luth-a.example.test') return new Response('bad gateway', { status: 502 });
      if (origin === 'https://luth-b.example.test') throw new Error('ECONNREFUSED');
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const result = await fetchLuthWithFailover('/api/auth/oauth2/userinfo', { method: 'GET' }, {
      luthUrls: [
        'https://luth-a.example.test',
        'https://luth-b.example.test',
        'https://luth-c.example.test',
      ],
      transport,
    });
    expect(result.origin).toBe('https://luth-c.example.test');
    expect(result.attemptedOrigins).toEqual([
      'https://luth-a.example.test',
      'https://luth-b.example.test',
      'https://luth-c.example.test',
    ]);
    expect(seen).toEqual(result.attemptedOrigins);

    const abortedSeen: string[] = [];
    const timeoutTransport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const origin = new URL(String(input)).origin;
      abortedSeen.push(origin);
      if (origin === 'https://luth-a.example.test') {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason || new Error('aborted')), { once: true });
        });
      }
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const timed = await fetchLuthWithFailover('/api/health', {}, {
      luthUrls: ['https://luth-a.example.test', 'https://luth-b.example.test'],
      transport: timeoutTransport,
      timeoutMs: 15,
    });
    expect(timed.origin).toBe('https://luth-b.example.test');
    expect(abortedSeen).toEqual(['https://luth-a.example.test', 'https://luth-b.example.test']);
  });

  it('never fails over on 4xx semantic rejections', async () => {
    for (const status of [400, 401, 403, 404, 429]) {
      const seen: string[] = [];
      const transport = vi.fn(async (input: RequestInfo | URL) => {
        seen.push(new URL(String(input)).origin);
        return Response.json({ error: 'semantic_denial' }, { status });
      }) as unknown as typeof fetch;
      const result = await fetchLuthWithFailover('/api/auth/oauth2/register', { method: 'POST' }, {
        luthUrls: ['https://luth-a.example.test', 'https://luth-b.example.test'],
        transport,
      });
      expect(result.response.status).toBe(status);
      expect(seen).toEqual(['https://luth-a.example.test']);
    }
  });
});
