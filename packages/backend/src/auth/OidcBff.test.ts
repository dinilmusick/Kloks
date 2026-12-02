import { describe, expect, it, vi } from 'vitest';
import { createOAuthBff, type OAuthBffDatabase, type OAuthBffConfig } from './OidcBff.js';

const issuer = 'https://luth.example.test/api/auth';
const appOrigin = 'https://srkl.example.test';
const redirectUri = appOrigin + '/api/auth/oidc/callback';

function fixture(publicClient = false) {
  let login: { stateHash: string; verifier: string; returnTo: string; consumed: boolean } | null = null;
  let browserSession: any = null;
  const database: OAuthBffDatabase = {
    query: vi.fn(async (sql, values) => {
      if (sql.startsWith('INSERT INTO public.kloks_oidc_flows')) {
        login = { stateHash: String(values[0]), verifier: String(values[2]),
          returnTo: String(values[4]), consumed: false };
        return { rows: [] };
      }
      if (sql.startsWith('UPDATE public.kloks_oidc_flows')) {
        if (!login || login.consumed || login.stateHash !== values[0]) return { rows: [] };
        login.consumed = true;
        return { rows: [{ verifier_encrypted: login.verifier, return_to: login.returnTo }] };
      }
      if (sql.startsWith('INSERT INTO public.kloks_oidc_sessions')) {
        browserSession = {
          session_id: values[1], principal_id: values[3], email: values[4],
          display_name: values[5], access_encrypted: values[6], refresh_encrypted: values[7],
          access_expires_at: values[8], expires_at: values[9], revision: 0, revoked: false,
          session_hash: values[0],
        };
        return { rows: [] };
      }
      if (sql.startsWith('SELECT session_id,principal_id,email')) {
        if (!browserSession || browserSession.revoked || browserSession.session_hash !== values[0]) {
          return { rows: [] };
        }
        return { rows: [browserSession] };
      }
      if (sql.startsWith('SELECT refresh_encrypted FROM public.kloks_oidc_sessions')) {
        if (browserSession && browserSession.session_hash === values[0] && !browserSession.revoked) {
          return { rows: [{ refresh_encrypted: browserSession.refresh_encrypted }] };
        }
        return { rows: [] };
      }
      if (sql.startsWith('UPDATE public.kloks_oidc_sessions SET revoked_at')) {
        if (browserSession && browserSession.session_hash === values[0]) browserSession.revoked = true;
        return { rows: [] };
      }
      if (sql.startsWith('UPDATE public.kloks_oidc_sessions SET access_encrypted')) {
        if (!browserSession || browserSession.session_hash !== values[3] ||
          browserSession.revision !== values[5]) return { rows: [] };
        browserSession.access_encrypted = values[0];
        browserSession.refresh_encrypted = values[1];
        browserSession.access_expires_at = values[2];
        browserSession.revision++;
        return { rows: [{ ...browserSession }] };
      }
      throw new Error('Unexpected database operation: ' + sql.slice(0, 100));
    }),
  };
  let available = true;
  let emailContinuation: 'callback' | 'consent' | 'external' = 'callback';
  const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!available) throw new Error('Luth service offline');
    const path = new URL(String(input)).pathname;
    if (path === '/api/auth/oauth2/token') {
      const body = new URLSearchParams(init?.body as string);
      if (body.get('client_id') !== 'verified-srkl-client' ||
          (publicClient ? body.has('client_secret') :
            body.get('client_secret') !== 'server-private-client-secret')) {
        return Response.json({ error: 'invalid_client' }, { status: 401 });
      }
      if (body.get('grant_type') === 'authorization_code') {
        if (body.get('code') !== 'valid-authorization-code' ||
            !body.get('code_verifier') || body.get('redirect_uri') !== redirectUri) {
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        return Response.json({ access_token: 'luth-access-token',
          refresh_token: 'luth-refresh-token', expires_in: 3600 });
      }
      if (body.get('grant_type') === 'refresh_token' && body.get('refresh_token') === 'luth-refresh-token') {
        return Response.json({ access_token: 'refreshed-access-token',
          refresh_token: 'rotated-refresh-token', expires_in: 3600 });
      }
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    if (path === '/api/auth/oauth2/revoke') {
      const params = new URLSearchParams(init?.body as string);
      return params.get('client_id') === 'verified-srkl-client' &&
        params.get('token') === 'luth-refresh-token'
        ? new Response(null, { status: 200 })
        : Response.json({ error: 'invalid_client' }, { status: 401 });
    }
    if (path === '/api/auth/oauth2/userinfo') {
      if (init?.headers && new Headers(init.headers).get('authorization')?.startsWith('Bearer ')) {
        return Response.json({ sub: 'verified-luth-user', email: 'user@example.test',
          name: 'Verified Google User' });
      }
      return Response.json({ error: 'invalid_token' }, { status: 401 });
    }
    if (path === '/api/auth/oauth2/authorize') {
      const authorized = new URL(String(input));
      const signed = new URLSearchParams(authorized.search);
      for (const key of [...new Set([...signed.keys()])]) signed.append('ba_param', key);
      signed.set('sig', 'signed-by-luth-in-real-provider');
      return new Response(null, {
        status: 302,
        headers: { location: 'https://luth.example.test/?' + signed.toString() },
      });
    }
    if (path === '/api/auth/sign-in/email' || path === '/api/auth/sign-up/email') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const signed = new URLSearchParams(String(body.oauth_query || ''));
      if (body.email !== 'person@example.test' || body.password === 'wrong' ||
          signed.get('client_id') !== 'verified-srkl-client' ||
          signed.get('login_method') !== 'email' || !signed.has('sig')) {
        return Response.json({ error: 'invalid_credentials' }, { status: 401 });
      }
      if (path.endsWith('/sign-up/email') && body.name !== 'Example Person') {
        return Response.json({ error: 'invalid_registration' }, { status: 400 });
      }
      const destination = emailContinuation === 'consent'
        ? 'https://luth.example.test/consent'
        : emailContinuation === 'external' ? 'https://malicious.example.test/hijack'
        : redirectUri + '?code=valid-authorization-code&state=' +
          encodeURIComponent(signed.get('state') || '') +
          '&iss=' + encodeURIComponent(issuer);
      return Response.json({ url: destination, redirect: true });
    }
    throw new Error('Unexpected OAuth upstream: ' + path);
  });
  let time = Date.parse('2026-11-19T14:00:00Z');
  const config: OAuthBffConfig = {
    issuer, clientId: 'verified-srkl-client',
    ...(publicClient ? {} : { clientSecret: 'server-private-client-secret' }),
    appId: 'srkl', redirectUri, encryptionSecret: 'this-is-a-server-only-32-byte-oidc-encryption-secret',
    database, fetcher: transport as typeof fetch, now: () => time,
  };
  const bff = createOAuthBff(config);
  async function begin(next = '/workspaces') {
    const first = await bff.handle(new Request(appOrigin + '/api/auth/oidc/start?next=' + encodeURIComponent(next)));
    expect(first?.status).toBe(303);
    const authorization = new URL(first!.headers.get('location')!);
    const state = authorization.searchParams.get('state')!;
    const flowCookie = first!.headers.get('set-cookie')!.split(';')[0]!;
    return { authorization, state, flowCookie };
  }
  async function finish(state: string, flowCookie: string, extras = '') {
    return bff.handle(new Request(
      redirectUri + '?code=valid-authorization-code&state=' + state +
      '&iss=' + encodeURIComponent(issuer) + extras,
      { headers: { cookie: flowCookie } },
    ));
  }
  return { database, bff, begin, finish, transport, setAvailable(value: boolean) { available = value; },
    advance(ms: number) { time += ms; },
    setEmailContinuation(value: 'callback' | 'consent' | 'external') { emailContinuation = value; } };
}

describe('Kloks canonical Better Auth application OAuth BFF', () => {
  it('uses only client_id plus PKCE for public self-registered OAuth clients', async () => {
    const f = fixture(true);
    const { state, flowCookie } = await f.begin();
    const callback = await f.finish(state, flowCookie);
    expect(callback?.status).toBe(303);
    const tokenCalls = f.transport.mock.calls.filter(call =>
      new URL(String(call[0])).pathname === '/api/auth/oauth2/token');
    expect(tokenCalls).toHaveLength(1);
    const payload = new URLSearchParams(tokenCalls[0]![1]?.body as string);
    expect(payload.get('client_id')).toBe('verified-srkl-client');
    expect(payload.has('client_secret')).toBe(false);
    expect(payload.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('starts only S256 PKCE with exact registered redirect and host-scoped HttpOnly cookie', async () => {
    const f = fixture();
    const { authorization, flowCookie } = await f.begin('/workspaces');
    expect(authorization.origin).toBe('https://luth.example.test');
    expect(authorization.pathname).toBe('/api/auth/oauth2/authorize');
    expect(authorization.searchParams.get('response_type')).toBe('code');
    expect(authorization.searchParams.get('prompt')).toBe('login');
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorization.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(authorization.searchParams.get('redirect_uri')).toBe(redirectUri);
    expect(authorization.searchParams.get('scope')).toContain('openid');
    expect(authorization.searchParams.has('code_verifier')).toBe(false);
    expect(flowCookie).toMatch(/^__Host-ultrst_oidc_flow=[A-Za-z0-9_-]{43}$/);
  });

  it('preserves explicit Google and email choices as signed OAuth authorization fields', async () => {
    const f = fixture();
    for (const method of ['google', 'email']) {
      const response = await f.bff.handle(new Request(
        appOrigin + '/api/auth/oidc/start?method=' + method,
      ));
      expect(response?.status).toBe(303);
      const authorize = new URL(response!.headers.get('location')!);
      expect(authorize.searchParams.get('login_method')).toBe(method);
      expect(authorize.searchParams.get('prompt')).toBe('login');
      expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    }
    expect((await f.bff.handle(new Request(appOrigin + '/api/auth/oidc/start?method=unknown')))?.status).toBe(400);
    expect((await f.bff.handle(new Request(appOrigin + '/api/auth/oidc/start?method=google&method=email')))?.status).toBe(400);
  });

  it('does server-side exchange, verifies userinfo, issues only opaque app cookie and survives refresh', async () => {
    const f = fixture();
    const { state, flowCookie } = await f.begin('/workspaces');
    const callback = await f.finish(state, flowCookie);
    expect(callback?.status).toBe(303);
    expect(callback?.headers.get('location')).toBe(appOrigin + '/workspaces');
    expect(callback?.headers.get('location')).not.toContain('token=');
    const browserCookie = callback!.headers.get('set-cookie')!.split(';')[0]!;
    expect(browserCookie).toMatch(/^__Host-ultrst_oidc_session=[A-Za-z0-9_-]{43}$/);
    expect(browserCookie).not.toContain('luth-access-token');
    const sessionRequest = new Request(appOrigin + '/api/auth/oidc/session', {
      headers: { cookie: browserCookie },
    });
    const response = await f.bff.handle(sessionRequest);
    expect(response?.status).toBe(200);
    expect((await response!.json()).user.id).toBe('verified-luth-user');
    expect((await f.bff.getSession(sessionRequest))?.user.email).toBe('user@example.test');
    expect(await f.finish(state, flowCookie).then(x => x?.status)).toBe(400);
  });

  it('rejects a forged issuer, wrong state cookie and external return targets', async () => {
    const f = fixture();
    const { state, flowCookie } = await f.begin('//evil.example.test/');
    expect((await f.finish(state, flowCookie + 'tampered'))?.status).toBe(400);
    expect((await f.finish(state, flowCookie, '&iss=' + encodeURIComponent('https://other.example.test')))?.status).toBe(400);
    const legit = await f.finish(state, flowCookie);
    expect(legit?.headers.get('location')).toBe(appOrigin + '/');
    expect(f.transport).toHaveBeenCalledTimes(2);
  });

  it('does not clear a session cookie because Luth is briefly unavailable', async () => {
    const f = fixture();
    const { state, flowCookie } = await f.begin();
    const callback = await f.finish(state, flowCookie);
    const sessionCookie = callback!.headers.get('set-cookie')!.split(';')[0]!;
    f.setAvailable(false);
    const result = await f.bff.handle(new Request(appOrigin + '/api/auth/oidc/session', {
      headers: { cookie: sessionCookie },
    }));
    expect(result?.status).toBe(503);
    expect(result?.headers.get('set-cookie')).toBeNull();
  });

  it('requires same-origin POST for logout and revokes the server session', async () => {
    const f = fixture();
    const { state, flowCookie } = await f.begin();
    const callback = await f.finish(state, flowCookie);
    const sessionCookie = callback!.headers.get('set-cookie')!.split(';')[0]!;
    const logoutUrl = appOrigin + '/api/auth/oidc/logout';
    expect((await f.bff.handle(new Request(logoutUrl, {
      method: 'POST', headers: { cookie: sessionCookie, origin: 'https://attacker.example.test' },
    })))?.status).toBe(403);
    const accepted = await f.bff.handle(new Request(logoutUrl, {
      method: 'POST', headers: { cookie: sessionCookie, origin: appOrigin },
    }));
    expect(accepted?.status).toBe(200);
    expect((await f.bff.getSession(new Request(logoutUrl, { headers: { cookie: sessionCookie } })))).toBeNull();
  });
  it('completes first-party email login entirely from the initial app form via signed OAuth PKCE', async () => {
    const f = fixture();
    const response = await f.bff.handle(new Request(appOrigin + '/api/auth/oidc/email/sign-in', {
      method: 'POST',
      headers: { origin: appOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'person@example.test', password: 'correct', next: '/workspaces' }),
    }));
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ success: true });
    const browserCookie = response!.headers.get('set-cookie')!.split(';')[0]!;
    expect(browserCookie).toMatch(/^__Host-ultrst_oidc_session=[A-Za-z0-9_-]{43}$/);
    const session = await f.bff.handle(new Request(appOrigin + '/api/auth/oidc/session', {
      headers: { cookie: browserCookie },
    }));
    expect(session?.status).toBe(200);
    expect((await session!.json()).user.id).toBe('verified-luth-user');
    const requests = f.transport.mock.calls.map(call => new URL(String(call[0])).pathname);
    expect(requests).toContain('/api/auth/oauth2/authorize');
    expect(requests).toContain('/api/auth/sign-in/email');
    expect(requests).toContain('/api/auth/oauth2/token');
    expect(requests).not.toContain('/api/auth/token');
    expect(response!.headers.get('set-cookie')).not.toContain('luth-access-token');
  });

  it('registers through Luth without exposing the password or issuing a parallel session', async () => {
    const f = fixture(true);
    const response = await f.bff.handle(new Request(appOrigin + '/api/auth/oidc/email/sign-up', {
      method: 'POST',
      headers: { origin: appOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Example Person', email: 'person@example.test',
        password: 'correct', next: '/' }),
    }));
    expect(response?.status).toBe(200);
    const signup = f.transport.mock.calls.find(call => String(call[0]).endsWith('/sign-up/email'))!;
    expect(JSON.parse(String(signup[1]?.body)).oauth_query).toContain('sig=');
    expect(response!.headers.get('set-cookie')).not.toContain('luth-access-token');
  });

  it('denies cross-site credential posts, malformed payloads and wrong credentials', async () => {
    const f = fixture();
    const url = appOrigin + '/api/auth/oidc/email/sign-in';
    for (const headers of [
      { origin: 'https://attacker.example.test', 'content-type': 'application/json' },
      { origin: appOrigin, 'content-type': 'text/plain' },
      { origin: appOrigin, 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
    ]) {
      expect((await f.bff.handle(new Request(url, {
        method: 'POST', headers, body: JSON.stringify({ email: 'person@example.test', password: 'correct' }),
      })))?.status).toBe(403);
    }
    expect((await f.bff.handle(new Request(url, {
      method: 'POST', headers: { origin: appOrigin, 'content-type': 'application/json' },
      body: '{"email":"bad","password":"x"}',
    })))?.status).toBe(400);
    expect((await f.bff.handle(new Request(url, {
      method: 'POST', headers: { origin: appOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'person@example.test', password: 'wrong' }),
    })))?.status).toBe(401);
  });

  it('fails closed when Luth requires consent or redirects away from the exact callback', async () => {
    for (const destination of ['consent', 'external'] as const) {
      const f = fixture();
      f.setEmailContinuation(destination);
      const response = await f.bff.handle(new Request(appOrigin + '/api/auth/oidc/email/sign-in', {
        method: 'POST', headers: { origin: appOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'person@example.test', password: 'correct' }),
      }));
      expect(response?.status).toBe(409);
      expect(response?.headers.get('set-cookie')).toBeNull();
    }
  });

  it('fails over email/sign-in and session verification across configured issuers while preserving flow affinity', async () => {
    const luthA = 'https://luth-a.example.test/api/auth';
    const luthB = 'https://luth-b.example.test/api/auth';
    let login: { stateHash: string; verifier: string; returnTo: string; consumed: boolean } | null = null;
    let browserSession: any = null;
    const database: OAuthBffDatabase = {
      query: vi.fn(async (sql, values) => {
        if (sql.startsWith('INSERT INTO public.kloks_oidc_flows')) {
          login = { stateHash: String(values[0]), verifier: String(values[2]), returnTo: String(values[4]), consumed: false };
          return { rows: [] };
        }
        if (sql.startsWith('UPDATE public.kloks_oidc_flows')) {
          if (!login || login.consumed || login.stateHash !== values[0]) return { rows: [] };
          login.consumed = true;
          return { rows: [{ verifier_encrypted: login.verifier, return_to: login.returnTo }] };
        }
        if (sql.startsWith('INSERT INTO public.kloks_oidc_sessions')) {
          browserSession = {
            session_id: values[1], principal_id: values[3], email: values[4],
            display_name: values[5], access_encrypted: values[6], refresh_encrypted: values[7],
            access_expires_at: values[8], expires_at: values[9], revision: 0, revoked: false, session_hash: values[0],
          };
          return { rows: [] };
        }
        if (sql.startsWith('SELECT session_id,principal_id,email')) {
          if (!browserSession || browserSession.revoked || browserSession.session_hash !== values[0]) return { rows: [] };
          return { rows: [browserSession] };
        }
        throw new Error('Unexpected SQL: ' + sql);
      }),
    };
    const seen: string[] = [];
    const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      seen.push(u.origin + u.pathname);
      if (u.pathname === '/api/auth/oauth2/authorize') {
        if (u.origin === 'https://luth-a.example.test') return Response.json({ error: 'down' }, { status: 503 });
        const signed = new URLSearchParams(u.search);
        for (const key of [...new Set([...signed.keys()])]) signed.append('ba_param', key);
        signed.set('sig', 'signed');
        return new Response(null, { status: 302, headers: { location: u.origin + '/?' + signed.toString() } });
      }
      if (u.pathname === '/api/auth/sign-in/email') {
        expect(u.origin).toBe('https://luth-b.example.test');
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const signed = new URLSearchParams(String(body.oauth_query || ''));
        expect(signed.get('client_id')).toBe('client-b');
        return Response.json({
          url: redirectUri + '?code=valid-code-1234567890&state=' + encodeURIComponent(signed.get('state') || '') +
            '&iss=' + encodeURIComponent(luthB),
        });
      }
      if (u.pathname === '/api/auth/oauth2/token') {
        expect(u.origin).toBe('https://luth-b.example.test');
        return Response.json({ access_token: 'access-token-opaque-123456', expires_in: 3600 });
      }
      if (u.pathname === '/api/auth/oauth2/userinfo') {
        return Response.json({ sub: 'u1', email: 'u1@example.test', name: 'U1' });
      }
      throw new Error('Unexpected URL: ' + u.href);
    }) as unknown as typeof fetch;

    const bff = createOAuthBff({
      issuer: luthA,
      issuers: [luthA, luthB],
      clientId: 'client-a',
      clientIdForIssuer: async target => target === luthB ? 'client-b' : 'client-a',
      appId: 'srkl',
      redirectUri,
      encryptionSecret: 'this-is-a-server-only-32-byte-oidc-encryption-secret',
      database,
      fetcher: transport,
    });
    const res = await bff.handle(new Request(appOrigin + '/api/auth/oidc/email/sign-in', {
      method: 'POST',
      headers: { origin: appOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'u1@example.test', password: 'secret' }),
    }));
    expect(res?.status).toBe(200);
    const cookies = res!.headers.getSetCookie();
    const sessionPair = cookies.find(c => c.startsWith('__Host-ultrst_oidc_session='))!.split(';')[0]!;
    const issuerPair = cookies.find(c => c.startsWith('__Host-ultrst_oidc_issuer='))!.split(';')[0]!;
    expect(issuerPair).toBeTruthy();

    seen.length = 0;
    const sessRes = await bff.handle(new Request(appOrigin + '/api/auth/oidc/session', {
      headers: { cookie: sessionPair + '; ' + issuerPair },
    }));
    expect(sessRes?.status).toBe(200);
    expect(seen).toEqual(['https://luth-b.example.test/api/auth/oauth2/userinfo']);
  });

});
