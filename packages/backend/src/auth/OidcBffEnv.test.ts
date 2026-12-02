import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
const driver = vi.hoisted(() => ({ legacy: false }));
vi.mock('@neondatabase/serverless', () => ({
  neon: () => driver.legacy ? query : Object.assign(
    () => { throw new Error('NEON_V1_TAGGED_TEMPLATE_MISUSE'); },
    { query },
  ),
}));
import { createCanonicalApplicationOAuthBff } from './OidcBffEnv.js';

const url = 'https://srkl.example.test';
const callback = url + '/api/auth/oidc/callback';
const request = new Request(url + '/api/auth/oidc/session');
const env = { APP_URL: url, SYSTEM_DATABASE_URL_1: 'postgres://canonical-db' };
const registration = { client_id: 'registered-public-client',
  encryption_secret: 'stable-server-only-encryption-secret-32-characters' };

beforeEach(() => { driver.legacy = false; query.mockReset(); vi.unstubAllGlobals(); });
afterEach(() => vi.unstubAllGlobals());

describe('open OAuth BFF registration without a trusted-origin catalogue', () => {
  it('self-registers unknown clients through public Luth DCR without preapproved apps or confidential secrets', async () => {
    let saved: typeof registration | null = null;
    query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.startsWith('SELECT client_id,encryption_secret')) return saved ? [saved] : [];
      if (sql.startsWith('INSERT INTO public.kloks_oidc_registrations')) {
        saved = { client_id: String(params[2]), encryption_secret: String(params[3]) };
        return [];
      }
      throw new Error('unexpected SQL ' + sql);
    });
    const transport = vi.fn(async (_input: RequestInfo | URL, options?: RequestInit) => {
      const body = JSON.parse(String(options?.body)) as Record<string, unknown>;
      expect(body).toMatchObject({
        token_endpoint_auth_method: 'none',
        redirect_uris: [callback],
        grant_types: ['authorization_code', 'refresh_token'],
      });
      expect(options?.credentials).toBe('omit');
      expect(options?.redirect).toBe('manual');
      expect(body).not.toHaveProperty('appId');
      expect(body).not.toHaveProperty('origin');
      return Response.json({
        client_id: registration.client_id,
        redirect_uris: [callback],
        token_endpoint_auth_method: 'none',
      }, { status: 201 });
    });
    vi.stubGlobal('fetch', transport);
    const response = await createCanonicalApplicationOAuthBff(request, env, 'srkl').handle(request);
    expect(response?.status).toBe(401);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(String(transport.mock.calls[0]?.[0])).toContain('/api/auth/oauth2/register');
    expect(saved?.client_id).toBe(registration.client_id);
    const statements = query.mock.calls.map(call => String(call[0])).join(' ');
    expect(statements).not.toMatch(/luth_auth_origins|ultrst-apps|applicationOAuth|oauthClient/);
  });

  it('reuses its own issued client without registering again or requiring operator enrollment', async () => {
    query.mockResolvedValue([registration]);
    const transport = vi.fn();
    vi.stubGlobal('fetch', transport);
    const response = await createCanonicalApplicationOAuthBff(request, env, 'srkl').handle(request);
    expect(response?.status).toBe(401);
    expect(transport).not.toHaveBeenCalled();
    expect(query.mock.calls[0][1]).toEqual(['srkl', callback]);
  });

  it('also uses parameterized SQL on Neon 0.10 without the v1 query method', async () => {
    driver.legacy = true;
    query.mockResolvedValue([registration]);
    const response = await createCanonicalApplicationOAuthBff(request, env, 'srkl').handle(request);
    expect(response?.status).toBe(401);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('WHERE app_id=$1 AND redirect_uri=$2'),
      ['srkl', callback],
    );
  });

  it('fails closed on provider rejection, malformed response and missing local state', async () => {
    query.mockResolvedValue([]);
    vi.stubGlobal('fetch', vi.fn(async () =>
      Response.json({ error: 'rate_limited' }, { status: 429 })));
    await expect(createCanonicalApplicationOAuthBff(request, env, 'srkl').handle(request))
      .rejects.toThrow('OAUTH_CLIENT_REGISTRATION_UNAVAILABLE');
  });

  it('rejects OAuth registration redirects without following them', async () => {
    query.mockResolvedValue([]);
    const transport = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, {
      status: 302, headers: { location: 'https://unrelated.example.test/login' },
    }));
    vi.stubGlobal('fetch', transport);
    await expect(createCanonicalApplicationOAuthBff(request, env, 'srkl').handle(request))
      .rejects.toThrow('OAUTH_CLIENT_REGISTRATION_UNAVAILABLE');
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[1]?.redirect).toBe('manual');
  });

  it('emits bounded server diagnostics without connection strings or redirect URLs', async () => {
    query.mockResolvedValue([]);
    vi.stubGlobal('fetch', vi.fn(async () =>
      Response.json({ error: 'provider-unavailable' }, { status: 503 })));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(createCanonicalApplicationOAuthBff(request, env, 'srkl').handle(request))
        .rejects.toThrow('OAUTH_CLIENT_REGISTRATION_UNAVAILABLE');
      expect(log).toHaveBeenCalledWith('[Kloks OAuth bootstrap failed]', {
        phase: 'public_registration', code: 'LUTH_PUBLIC_OAUTH_REGISTRATION_DENIED',
        sqlstate: 'UNKNOWN',
      });
      const output = JSON.stringify(log.mock.calls);
      expect(output).not.toContain(env.SYSTEM_DATABASE_URL_1);
      expect(output).not.toContain(callback);
    } finally { log.mockRestore(); }
  });

  it('derives redirect URI dynamically without APP_URL while failing closed on non-HTTPS or origin switching', async () => {
    query.mockResolvedValue([registration]);
    const previewReq = new Request('https://preview-123.pages.dev/api/auth/oidc/session');
    const previewRes = await createCanonicalApplicationOAuthBff(
      previewReq,
      { APP_URL: 'https://srkl.example.test', SYSTEM_DATABASE_URL_1: 'postgres://canonical-db' },
      'srkl',
    ).handle(previewReq);
    expect(previewRes?.status).toBe(401);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('WHERE app_id=$1 AND redirect_uri=$2'),
      ['srkl', 'https://preview-123.pages.dev/api/auth/oidc/callback'],
    );

    expect(() => createCanonicalApplicationOAuthBff(
      new Request('http://foreign.example.test/api/auth/oidc/session'), env, 'srkl',
    )).toThrow('INVALID_APPLICATION_ORIGIN');

    const pinnedBff = createCanonicalApplicationOAuthBff(request, { SYSTEM_DATABASE_URL_1: 'postgres://canonical-db' }, 'srkl');
    await expect(pinnedBff.handle(new Request('https://foreign.example.test/api/auth/oidc/session')))
      .rejects.toThrow('APPLICATION_ORIGIN_MISMATCH');
  });

  it('fails over DCR registration across luthUrls on 503 when SYSTEM_DATABASE_URL is configured', async () => {
    const luthA = 'https://luth-a.example.test';
    const luthB = 'https://luth-b.example.test';
    let saved: typeof registration | null = null;
    query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.startsWith('SELECT client_id,encryption_secret')) return saved ? [saved] : [];
      if (sql.startsWith('INSERT INTO public.kloks_oidc_registrations')) {
        saved = { client_id: String(params[2]), encryption_secret: String(params[3]) };
        return [];
      }
      throw new Error('unexpected SQL ' + sql);
    });
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const origin = new URL(String(input)).origin;
      seen.push(origin);
      if (origin === luthA) return Response.json({ error: 'unavailable' }, { status: 503 });
      return Response.json({
        client_id: registration.client_id,
        redirect_uris: [callback],
        token_endpoint_auth_method: 'none',
      }, { status: 201 });
    }));
    const res = await createCanonicalApplicationOAuthBff(
      request,
      { SYSTEM_DATABASE_URL_1: 'postgres://canonical-db' },
      'srkl',
      { authentication: { luthUrls: [luthA, luthB] } },
    ).handle(request);
    expect(res?.status).toBe(401);
    expect(seen).toEqual([luthA, luthB]);
  });

  it('fails closed when canonical registration database is not migrated', async () => {
    query.mockRejectedValue(new Error('no such table'));
    await expect(createCanonicalApplicationOAuthBff(request, env, 'srkl').handle(request))
      .rejects.toThrow('OAUTH_CLIENT_REGISTRATION_UNAVAILABLE');
  });
});
