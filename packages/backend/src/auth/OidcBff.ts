import { fetchLuthWithFailover, isFailoverLuthResponse, orderLuthOrigins } from './luthFailover.js';
import { decodeIssuerCookie, encodeIssuerCookie } from './PortableBffHttp.js';

/**
 * Canonical application-side OAuth 2.1 backend-for-frontend (BFF).
 *
 * Luth is the single Better Auth authorization server. Applications never
 * receive Luth bearer/refresh tokens in JavaScript or redirect URLs. The BFF
 * owns PKCE, the code exchange, encrypted server-side tokens and an opaque,
 * first-party HttpOnly session cookie. Mount the same handler in every app.
 */
export interface OAuthBffDatabase {
  query(statement: string, values: readonly unknown[]): Promise<{ rows: any[] }>;
}

export interface OAuthBffConfig {
  /** Luth's exact Better Auth issuer, including /api/auth. */
  issuer: string;
  /** Optional ordered candidate Luth issuers (each ending in /api/auth) for failover. */
  issuers?: readonly string[];
  /** Luth-issued OAuth client registered dynamically, never preapproved by origin. */
  clientId: string;
  /** Optional client ID resolver for non-primary failover issuers. */
  clientIdForIssuer?: (issuer: string) => Promise<string>;
  /** Optional: public PKCE clients do not have a secret. */
  clientSecret?: string;
  appId: string;
  redirectUri: string;
  /** Stable server-side secret, never serialized to a browser or log. */
  encryptionSecret: string;
  database: OAuthBffDatabase;
  fetcher?: typeof fetch;
  now?: () => number;
}

export interface OAuthBffUser {
  id: string;
  email: string;
  name: string;
  image?: string | null;
}

export interface OAuthBffSession {
  authenticated: true;
  user: OAuthBffUser;
  session: { id: string; expiresAt: string };
}

const FLOW_MS = 10 * 60_000;
const SESSION_MS = 7 * 24 * 60 * 60_000;
const ACCESS_SKEW_MS = 30_000;
const enc = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let result = '';
  for (const byte of bytes) result += String.fromCharCode(byte);
  return btoa(result).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function fromBase64url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('INVALID_CIPHERTEXT');
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}
function nonce(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}
async function sha256(value: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(value))));
}
async function keyFor(config: OAuthBffConfig): Promise<CryptoKey> {
  if (config.encryptionSecret.length < 32) throw new Error('OAUTH_BFF_SECRET_TOO_SHORT');
  const keyBytes = await crypto.subtle.digest('SHA-256', enc.encode('kloks-oidc-bff-v1:' + config.encryptionSecret));
  return crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
async function seal(value: string, config: OAuthBffConfig): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyFor(config), enc.encode(value));
  return base64url(iv) + '.' + base64url(new Uint8Array(ciphertext));
}
async function unseal(value: string, config: OAuthBffConfig): Promise<string> {
  const [iv, cipher, extra] = value.split('.');
  if (!iv || !cipher || extra) throw new Error('INVALID_CIPHERTEXT');
  const result = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64url(iv) as BufferSource },
    await keyFor(config),
    fromBase64url(cipher) as BufferSource,
  );
  return new TextDecoder().decode(result);
}
function exactCookie(request: Request, name: string): string | null {
  const found = (request.headers.get('cookie') ?? '').split(';').map(x => x.trim())
    .filter(x => x.startsWith(name + '='));
  if (found.length !== 1) return null;
  const token = found[0]!.slice(name.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}
function rawCookie(request: Request, name: string): string | null {
  const found = (request.headers.get('cookie') ?? '').split(';').map(x => x.trim())
    .filter(x => x.startsWith(name + '='));
  if (found.length !== 1) return null;
  return found[0]!.slice(name.length + 1) || null;
}
function sameValue(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}
function validateIssuerUrl(candidate: string): string {
  const issuer = new URL(candidate);
  if (issuer.protocol !== 'https:' || issuer.pathname !== '/api/auth' || issuer.search || issuer.hash ||
      issuer.username || issuer.password) {
    throw new Error('INVALID_VERIFIED_OAUTH_BFF_CONFIGURATION');
  }
  return issuer.origin + '/api/auth';
}
function configOrigin(config: OAuthBffConfig): URL {
  const url = new URL(config.redirectUri);
  validateIssuerUrl(config.issuer);
  if (!config.clientId || !config.appId ||
      url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' &&
       ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('INVALID_VERIFIED_OAUTH_BFF_CONFIGURATION');
  }
  return url;
}
function resolveConfiguredIssuers(config: OAuthBffConfig): string[] {
  const primary = validateIssuerUrl(config.issuer);
  const candidates = config.issuers?.length ? config.issuers : [primary];
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const item of candidates) {
    const normalized = validateIssuerUrl(item);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      ordered.push(normalized);
    }
  }
  if (!seen.has(primary)) ordered.unshift(primary);
  return ordered;
}
function cookieName(config: OAuthBffConfig, kind: 'flow' | 'session' | 'issuer'): string {
  const secure = configOrigin(config).protocol === 'https:';
  return (secure ? '__Host-' : '') + 'ultrst_oidc_' + kind;
}
function cookie(config: OAuthBffConfig, kind: 'flow' | 'session' | 'issuer', value: string, age: number): string {
  return cookieName(config, kind) + '=' + value + '; Path=/; HttpOnly; SameSite=Lax' +
    (configOrigin(config).protocol === 'https:' ? '; Secure' : '') + '; Max-Age=' + age;
}
function clearCookie(config: OAuthBffConfig, kind: 'flow' | 'session' | 'issuer'): string {
  return cookie(config, kind, '', 0);
}
function localReturnTo(value: string | null, config: OAuthBffConfig): string {
  const target = value || '/';
  if (!target.startsWith('/') || target.startsWith('//') || target.includes('\\') ||
      /[\x00-\x1f\x7f]/.test(target)) return '/';
  try {
    const resolved = new URL(target, configOrigin(config));
    if (resolved.origin !== configOrigin(config).origin) return '/';
    return resolved.pathname + resolved.search + resolved.hash;
  } catch { return '/'; }
}
function reply(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}
function clientCredentials(clientId: string, config: OAuthBffConfig): URLSearchParams {
  // Public clients authenticate with client_id + S256 PKCE, not a shared secret.
  const fields = new URLSearchParams({ client_id: clientId });
  if (config.clientSecret) fields.set('client_secret', config.clientSecret);
  return fields;
}
async function exchange(
  config: OAuthBffConfig,
  issuer: string,
  body: URLSearchParams,
): Promise<{ access_token: string; refresh_token?: string; expires_in: number }> {
  const response = await (config.fetcher || fetch)(issuer + '/oauth2/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body, cache: 'no-store', redirect: 'manual',
  });
  if (!response.ok) throw new Error('LUTH_OAUTH_TOKEN_EXCHANGE_REJECTED');
  const data = await response.json() as Record<string, unknown>;
  if (typeof data.access_token !== 'string' || !data.access_token ||
      typeof data.expires_in !== 'number' || !Number.isFinite(data.expires_in) ||
      data.expires_in <= 0 || data.expires_in > 86400) {
    throw new Error('LUTH_OAUTH_INVALID_TOKEN_RESPONSE');
  }
  return {
    access_token: data.access_token,
    expires_in: data.expires_in,
    ...(typeof data.refresh_token === 'string' ? { refresh_token: data.refresh_token } : {}),
  };
}
async function userInfo(
  config: OAuthBffConfig,
  issuerOrigins: readonly string[],
  preferredOrigin: string | null,
  token: string,
): Promise<{ user: OAuthBffUser; issuerOrigin: string } | null> {
  const result = await fetchLuthWithFailover('/api/auth/oauth2/userinfo', {
    headers: { authorization: 'Bearer ' + token },
    cache: 'no-store',
    redirect: 'manual',
  }, {
    luthUrls: issuerOrigins,
    preferredOrigin,
    transport: config.fetcher,
  });
  if (result.response.status === 401 || result.response.status === 403) return null;
  if (!result.response.ok) throw new Error('LUTH_OAUTH_USERINFO_UNAVAILABLE');
  const data = await result.response.json() as Record<string, unknown>;
  if (typeof data.sub !== 'string' || !data.sub ||
      typeof data.email !== 'string' || !data.email) {
    throw new Error('LUTH_OAUTH_INVALID_PRINCIPAL');
  }
  return {
    user: {
      id: data.sub,
      email: data.email,
      name: typeof data.name === 'string' && data.name ? data.name : data.email,
      ...(typeof data.picture === 'string' ? { image: data.picture } : {}),
    },
    issuerOrigin: result.origin,
  };
}

/** The storage contract is in db/migrations/006_kloks_oidc_bff.sql. */
export function createOAuthBff(config: OAuthBffConfig) {
  configOrigin(config);
  const issuers = resolveConfiguredIssuers(config);
  const issuerOrigins = issuers.map(item => new URL(item).origin);
  const primaryIssuer = issuers[0]!;
  const now = config.now || Date.now;
  const db = config.database;

  async function resolveClientId(targetIssuer: string): Promise<string> {
    if (targetIssuer === config.issuer || !config.clientIdForIssuer) return config.clientId;
    return config.clientIdForIssuer(targetIssuer);
  }
  function sealFlowPayload(verifier: string, issuer: string): Promise<string> {
    return seal(issuer === config.issuer ? verifier : JSON.stringify({ v: verifier, i: issuer }), config);
  }
  async function unsealFlowPayload(rawEncrypted: string): Promise<{ verifier: string; issuer: string }> {
    const raw = await unseal(rawEncrypted, config);
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw) as { v?: unknown; i?: unknown };
        if (typeof parsed.v === 'string' && typeof parsed.i === 'string' && issuers.includes(parsed.i)) {
          return { verifier: parsed.v, issuer: parsed.i };
        }
      } catch {
        throw new Error('INVALID_CIPHERTEXT');
      }
    }
    return { verifier: raw, issuer: config.issuer };
  }

  async function beginFlowForIssuer(
    request: Request,
    targetIssuer: string,
    targetClientId: string,
  ): Promise<Response> {
    const url = new URL(request.url);
    const methods = url.searchParams.getAll('method');
    if (methods.length > 1 || (methods[0] && !['google', 'email'].includes(methods[0]))) {
      return reply({ error: 'INVALID_LOGIN_METHOD' }, 400);
    }
    const loginMethod = methods[0] || 'email';
    const state = nonce(), verifier = nonce();
    const challenge = await sha256(verifier);
    await db.query(
      'INSERT INTO public.kloks_oidc_flows (state_hash,app_id,verifier_encrypted,redirect_uri,return_to,expires_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6)',
      [await sha256(state), config.appId, await sealFlowPayload(verifier, targetIssuer), config.redirectUri,
        localReturnTo(url.searchParams.get('next'), config), new Date(now() + FLOW_MS).toISOString()],
    );
    const target = new URL(targetIssuer + '/oauth2/authorize');
    for (const [key, value] of Object.entries({
      response_type: 'code', client_id: targetClientId,
      // Standard OIDC reauthentication: an app's explicit Sign in action
      // must not silently reuse a different existing Luth identity.
      prompt: 'login',
      // Better Auth signs all authorization parameters, including extensions.
      // Luth verifies this before selecting its Google/email hosted action.
      login_method: loginMethod,
      redirect_uri: config.redirectUri, scope: 'openid profile email offline_access',
      state, code_challenge: challenge, code_challenge_method: 'S256',
    })) target.searchParams.set(key, value);
    return new Response(null, { status: 303, headers: {
      location: target.toString(), 'set-cookie': cookie(config, 'flow', state, FLOW_MS / 1000),
      'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    } });
  }

  async function start(request: Request): Promise<Response> {
    if (request.method !== 'GET') return reply({ error: 'METHOD_NOT_ALLOWED' }, 405);
    return beginFlowForIssuer(request, primaryIssuer, await resolveClientId(primaryIssuer));
  }

  /**
   * Same-origin credential handoff for the application's initial login form.
   * This is NOT a password grant or a second identity/session authority:
   * Luth/Better Auth verifies the credentials and signed oauth_query, then
   * issues a standard PKCE authorization code for the registered client.
   * Only the ordinary BFF callback can mint the first-party session cookie.
   *
   * Clients requiring interactive Luth consent must use the hosted OAuth
   * authorization route. Consent is never silently bypassed here.
   */
  async function emailCredentials(request: Request, operation: 'sign-in' | 'sign-up'): Promise<Response> {
    if (request.method !== 'POST') return reply({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (request.headers.get('origin') !== configOrigin(config).origin ||
        request.headers.get('sec-fetch-site') === 'cross-site' ||
        !/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
      return reply({ error: 'ORIGIN_DENIED' }, 403);
    }
    const contentLength = Number(request.headers.get('content-length') || 0);
    if (contentLength > 4096) return reply({ error: 'INVALID_CREDENTIALS_REQUEST' }, 400);
    let input: Record<string, unknown>;
    try {
      const raw = await request.text();
      if (raw.length > 4096) throw new Error('BODY_TOO_LARGE');
      input = JSON.parse(raw) as Record<string, unknown>;
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_BODY');
    } catch { return reply({ error: 'INVALID_CREDENTIALS_REQUEST' }, 400); }
    const email = input.email, password = input.password, name = input.name;
    if (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        typeof password !== 'string' || !password || password.length > 1024 ||
        (operation === 'sign-up' && (typeof name !== 'string' || !name.trim() || name.length > 120))) {
      return reply({ error: 'INVALID_CREDENTIALS_REQUEST' }, 400);
    }
    const next = typeof input.next === 'string' ? input.next : '/';
    if (next.length > 2048 || localReturnTo(next, config) !== next) {
      return reply({ error: 'INVALID_AUTH_RETURN_PATH' }, 400);
    }

    const upstream = config.fetcher || fetch;
    for (let index = 0; index < issuers.length; index++) {
      const targetIssuer = issuers[index]!;
      const targetIssuerOrigin = new URL(targetIssuer).origin;
      const hasNext = index + 1 < issuers.length;
      let targetClientId: string;
      try {
        targetClientId = await resolveClientId(targetIssuer);
      } catch (err) {
        const retryable = (err as { failoverRetryable?: boolean } | null)?.failoverRetryable;
        if (hasNext && retryable !== false) continue;
        return reply({ error: 'OAUTH_EMAIL_FLOW_UNAVAILABLE' }, 503);
      }

      // Reuse the existing PKCE/state flow and database; never create a parallel
      // app-auth token or store a password in the application database.
      const started = await beginFlowForIssuer(
        new Request(configOrigin(config).origin + '/api/auth/oidc/start?method=email&next=' + encodeURIComponent(next)),
        targetIssuer,
        targetClientId,
      );
      const authorization = started.headers.get('location');
      const flowCookie = started.headers.get('set-cookie')?.split(';')[0];
      if (started.status !== 303 || !authorization || !flowCookie) {
        return reply({ error: 'OAUTH_EMAIL_FLOW_UNAVAILABLE' }, 503);
      }

      try {
        const loginRedirect = await upstream(authorization, { method: 'GET', cache: 'no-store', redirect: 'manual' });
        if (isFailoverLuthResponse(loginRedirect) && hasNext) {
          void loginRedirect.body?.cancel?.().catch(() => undefined);
          continue;
        }
        const location = loginRedirect.headers.get('location');
        if (loginRedirect.status < 300 || loginRedirect.status >= 400 || !location) {
          return reply({ error: 'OAUTH_EMAIL_FLOW_UNAVAILABLE' }, 503);
        }
        const loginPage = new URL(location, targetIssuer);
        // Never follow arbitrary upstream redirects or accept unsigned OAuth
        // parameters supplied by the application.
        if (loginPage.origin !== targetIssuerOrigin || loginPage.pathname !== '/' ||
            loginPage.searchParams.getAll('sig').length !== 1 ||
            !loginPage.searchParams.getAll('ba_param').includes('client_id')) {
          return reply({ error: 'OAUTH_EMAIL_QUERY_INVALID' }, 502);
        }
        const signedNames = new Set(['sig', 'ba_param', ...loginPage.searchParams.getAll('ba_param')]);
        const oauthQuery = new URLSearchParams(
          [...loginPage.searchParams].filter(([key]) => signedNames.has(key)),
        ).toString();
        const signed = new URLSearchParams(oauthQuery);
        if (oauthQuery.length > 8192 || signed.get('client_id') !== targetClientId ||
            signed.get('redirect_uri') !== config.redirectUri ||
            signed.get('login_method') !== 'email') {
          return reply({ error: 'OAUTH_EMAIL_QUERY_INVALID' }, 502);
        }
        const credentials = operation === 'sign-up'
          ? { email, password, name, oauth_query: oauthQuery }
          : { email, password, oauth_query: oauthQuery };
        const signedIn = await upstream(targetIssuer + '/' + operation + '/email', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(credentials), cache: 'no-store', redirect: 'manual',
        });
        if (signedIn.status === 400 || signedIn.status === 401 || signedIn.status === 403) {
          return reply({ error: operation === 'sign-up' ? 'ACCOUNT_CREATION_REJECTED' : 'INVALID_EMAIL_CREDENTIALS' }, 401);
        }
        if (isFailoverLuthResponse(signedIn) && hasNext) {
          void signedIn.body?.cancel?.().catch(() => undefined);
          continue;
        }
        if (!signedIn.ok && !(signedIn.status >= 300 && signedIn.status < 400)) {
          return reply({ error: 'LUTH_EMAIL_AUTH_UNAVAILABLE' }, 503);
        }
        let destination = signedIn.headers.get('location');
        if (!destination && signedIn.ok) {
          const data = await signedIn.json() as Record<string, unknown>;
          if (typeof data.url === 'string') destination = data.url;
        }
        if (!destination) return reply({ error: 'OAUTH_EMAIL_CONTINUATION_UNAVAILABLE' }, 502);
        const target = new URL(destination, targetIssuerOrigin);
        // First-party authorization can complete without visiting Luth's
        // credential screen. Third-party consent still requires hosted UX.
        // Never transform a consent/login redirect into authorization.
        if (target.origin !== configOrigin(config).origin ||
            target.pathname !== new URL(config.redirectUri).pathname) {
          return reply({ error: 'OAUTH_INTERACTIVE_CONSENT_REQUIRED' }, 409);
        }
        const completed = await callback(new Request(target.toString(), {
          headers: { cookie: flowCookie },
        }));
        const setCookies = completed.headers.getSetCookie();
        const sessionCookie = setCookies.find(value =>
          value.startsWith(cookieName(config, 'session') + '='),
        );
        if (completed.status !== 303 || !sessionCookie) {
          return reply({ error: 'OAUTH_EMAIL_CALLBACK_REJECTED' }, 502);
        }
        const response = Response.json({ success: true }, { headers: { 'cache-control': 'no-store' } });
        response.headers.append('set-cookie', sessionCookie);
        const issuerCookie = setCookies.find(value =>
          value.startsWith(cookieName(config, 'issuer') + '='),
        );
        if (issuerCookie) response.headers.append('set-cookie', issuerCookie);
        return response;
      } catch {
        if (hasNext) continue;
        return reply({ error: 'OAUTH_EMAIL_FLOW_UNAVAILABLE' }, 503);
      }
    }
    return reply({ error: 'OAUTH_EMAIL_FLOW_UNAVAILABLE' }, 503);
  }

  async function callback(request: Request): Promise<Response> {
    if (request.method !== 'GET') return reply({ error: 'METHOD_NOT_ALLOWED' }, 405);
    const url = new URL(request.url);
    const state = url.searchParams.get('state') || '';
    const code = url.searchParams.get('code') || '';
    const callbackIss = url.searchParams.get('iss') || '';
    const expected = exactCookie(request, cookieName(config, 'flow'));
    if (!expected || !sameValue(state, expected) || !/^[A-Za-z0-9_-]{43}$/.test(state) ||
        !issuers.includes(callbackIss) ||
        url.searchParams.getAll('iss').length !== 1 ||
        url.searchParams.getAll('state').length !== 1 ||
        url.searchParams.getAll('code').length !== 1 ||
        !/^[A-Za-z0-9._~-]{16,2048}$/.test(code) ||
        url.searchParams.has('error')) {
      const response = reply({ error: 'OAUTH_CALLBACK_REJECTED' }, 400);
      response.headers.append('set-cookie', clearCookie(config, 'flow'));
      return response;
    }

    const flow = await db.query(
      'UPDATE public.kloks_oidc_flows SET consumed_at=clock_timestamp() ' +
      'WHERE state_hash=$1 AND app_id=$2 AND redirect_uri=$3 AND consumed_at IS NULL ' +
      'AND expires_at>clock_timestamp() RETURNING verifier_encrypted,return_to',
      [await sha256(state), config.appId, config.redirectUri],
    );
    if (flow.rows.length !== 1) return reply({ error: 'OAUTH_STATE_EXPIRED_OR_REPLAYED' }, 400);
    const { verifier, issuer: flowIssuer } = await unsealFlowPayload(String(flow.rows[0].verifier_encrypted));
    if (callbackIss !== flowIssuer) {
      const response = reply({ error: 'OAUTH_CALLBACK_REJECTED' }, 400);
      response.headers.append('set-cookie', clearCookie(config, 'flow'));
      return response;
    }
    const targetClientId = await resolveClientId(flowIssuer);
    const flowIssuerOrigin = new URL(flowIssuer).origin;
    const tokens = await exchange(config, flowIssuer, new URLSearchParams({
      ...Object.fromEntries(clientCredentials(targetClientId, config)),
      grant_type: 'authorization_code', code, redirect_uri: config.redirectUri, code_verifier: verifier,
    }));
    const verified = await userInfo(config, [flowIssuerOrigin], flowIssuerOrigin, tokens.access_token);
    if (!verified) return reply({ error: 'OAUTH_PRINCIPAL_REJECTED' }, 401);
    const principal = verified.user;

    const opaque = nonce();
    const sessionId = crypto.randomUUID();
    await db.query(
      'INSERT INTO public.kloks_oidc_sessions ' +
      '(session_hash,session_id,app_id,principal_id,email,display_name,access_encrypted,refresh_encrypted,access_expires_at,expires_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [await sha256(opaque), sessionId, config.appId, principal.id, principal.email, principal.name ?? null,
        await seal(tokens.access_token, config), tokens.refresh_token ? await seal(tokens.refresh_token, config) : null,
        new Date(now() + tokens.expires_in * 1000).toISOString(),
        new Date(now() + SESSION_MS).toISOString()],
    );
    const location = new URL(localReturnTo(flow.rows[0].return_to, config), configOrigin(config));
    const response = new Response(null, { status: 303, headers: {
      location: location.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    } });
    response.headers.append('set-cookie', cookie(config, 'session', opaque, SESSION_MS / 1000));
    response.headers.append('set-cookie', cookie(config, 'issuer', encodeIssuerCookie(flowIssuerOrigin), SESSION_MS / 1000));
    return response;
  }

  async function resolveSessionWithToken(request: Request): Promise<{
    session: OAuthBffSession;
    accessToken: string;
    issuerOrigin: string;
  } | null> {
    const opaque = exactCookie(request, cookieName(config, 'session'));
    if (!opaque) return null;
    const pinnedOrigin = decodeIssuerCookie(
      rawCookie(request, cookieName(config, 'issuer')),
      issuerOrigins,
    );
    const orderedOrigins = orderLuthOrigins(issuerOrigins, pinnedOrigin);
    const hash = await sha256(opaque);
    const found = await db.query(
      'SELECT session_id,principal_id,email,display_name,access_encrypted,refresh_encrypted,access_expires_at,expires_at,revision ' +
      'FROM public.kloks_oidc_sessions WHERE session_hash=$1 AND app_id=$2 AND revoked_at IS NULL ' +
      'AND expires_at>clock_timestamp() LIMIT 1',
      [hash, config.appId],
    );
    if (found.rows.length !== 1) return null;
    let row = found.rows[0];
    let token = await unseal(String(row.access_encrypted), config);
    if (new Date(row.access_expires_at).getTime() <= now() + ACCESS_SKEW_MS) {
      if (!row.refresh_encrypted) return null;
      const refreshPlain = await unseal(String(row.refresh_encrypted), config);
      let refreshed: { access_token: string; refresh_token?: string; expires_in: number } | null = null;
      for (let i = 0; i < orderedOrigins.length; i++) {
        const targetIssuer = orderedOrigins[i]! + '/api/auth';
        const targetClientId = await resolveClientId(targetIssuer);
        try {
          refreshed = await exchange(config, targetIssuer, new URLSearchParams({
            ...Object.fromEntries(clientCredentials(targetClientId, config)),
            grant_type: 'refresh_token',
            refresh_token: refreshPlain,
          }));
          break;
        } catch (err) {
          if (i + 1 >= orderedOrigins.length) throw err;
        }
      }
      if (!refreshed) return null;
      const updated = await db.query(
        'UPDATE public.kloks_oidc_sessions SET access_encrypted=$1,refresh_encrypted=$2,access_expires_at=$3, ' +
        'revision=revision+1 WHERE session_hash=$4 AND app_id=$5 AND revision=$6 AND revoked_at IS NULL ' +
        'AND expires_at>clock_timestamp() RETURNING session_id,principal_id,email,display_name,expires_at',
        [await seal(refreshed.access_token, config),
          await seal(refreshed.refresh_token || refreshPlain, config),
          new Date(now() + refreshed.expires_in * 1000).toISOString(), hash, config.appId, row.revision],
      );
      if (updated.rows.length !== 1) return null;
      row = updated.rows[0];
      token = refreshed.access_token;
    }
    // Luth validates the token on every protected request; the browser's cookie
    // alone never establishes a principal or workspace authorization.
    const verified = await userInfo(config, issuerOrigins, pinnedOrigin, token);
    if (!verified || verified.user.id !== row.principal_id || verified.user.email !== row.email) return null;
    return {
      session: {
        authenticated: true,
        user: verified.user,
        session: { id: String(row.session_id), expiresAt: new Date(row.expires_at).toISOString() },
      },
      accessToken: token,
      issuerOrigin: verified.issuerOrigin,
    };
  }

  async function getSession(request: Request): Promise<OAuthBffSession | null> {
    const resolved = await resolveSessionWithToken(request);
    return resolved ? resolved.session : null;
  }

  async function createGoogleDriveAuthorizationRequest(
    request: Request,
    input: { returnTo: string },
  ): Promise<{ authorizationUrl: string; expiresAt: string }> {
    const returnUrl = new URL(input.returnTo);
    if (returnUrl.origin !== configOrigin(config).origin || returnUrl.username || returnUrl.password || returnUrl.hash) {
      throw new Error('INVALID_RETURN_TO');
    }
    const resolved = await resolveSessionWithToken(request);
    const authorizationHeader = resolved
      ? 'Bearer ' + resolved.accessToken
      : (request.headers.get('authorization')?.trim() || '');
    if (!/^Bearer\s+[\w.~+\/-]{24,2048}$/i.test(authorizationHeader)) {
      throw new Error('AUTHENTICATION_REQUIRED');
    }
    const pinnedOrigin = resolved?.issuerOrigin ?? decodeIssuerCookie(
      rawCookie(request, cookieName(config, 'issuer')),
      issuerOrigins,
    );
    const result = await fetchLuthWithFailover('/api/storage/connections/google/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authorizationHeader },
      body: JSON.stringify({ returnTo: returnUrl.toString() }),
      cache: 'no-store',
      redirect: 'manual',
    }, {
      luthUrls: issuerOrigins,
      preferredOrigin: pinnedOrigin,
      transport: config.fetcher,
    });
    if (!result.response.ok) {
      const err = await result.response.json().catch(() => null) as { error?: unknown } | null;
      throw new Error(typeof err?.error === 'string' ? err.error : 'LUTH_GOOGLE_DRIVE_CONNECT_FAILED');
    }
    const value = await result.response.json() as Record<string, unknown>;
    if (value.success !== true || typeof value.authorizationUrl !== 'string' || typeof value.expiresAt !== 'string') {
      throw new Error('LUTH_GOOGLE_DRIVE_CONNECT_INVALID');
    }
    const startUrl = new URL(value.authorizationUrl);
    if (startUrl.origin !== result.origin ||
        startUrl.pathname !== '/api/storage/connections/google/start' ||
        !startUrl.searchParams.get('state')) {
      throw new Error('LUTH_GOOGLE_DRIVE_START_URL_INVALID');
    }
    return { authorizationUrl: startUrl.toString(), expiresAt: value.expiresAt };
  }

  async function session(request: Request): Promise<Response> {
    if (request.method !== 'GET') return reply({ error: 'METHOD_NOT_ALLOWED' }, 405);
    try {
      const active = await resolveSessionWithToken(request);
      if (!active) return reply({ authenticated: false }, 401);
      const response = reply(active.session, 200);
      const pinnedOrigin = decodeIssuerCookie(rawCookie(request, cookieName(config, 'issuer')), issuerOrigins);
      if (active.issuerOrigin !== pinnedOrigin && issuers.length > 1) {
        response.headers.append('set-cookie', cookie(config, 'issuer', encodeIssuerCookie(active.issuerOrigin), SESSION_MS / 1000));
      }
      return response;
    } catch {
      // Temporary network outages must not erase the user's session cookie.
      return reply({ authenticated: false, error: 'LUTH_SESSION_UNAVAILABLE' }, 503);
    }
  }

  async function signOut(request: Request): Promise<Response> {
    if (request.method !== 'POST') return reply({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (request.headers.get('origin') !== configOrigin(config).origin ||
        request.headers.get('sec-fetch-site') === 'cross-site') return reply({ error: 'ORIGIN_DENIED' }, 403);
    const opaque = exactCookie(request, cookieName(config, 'session'));
    if (opaque) {
      const pinnedOrigin = decodeIssuerCookie(
        rawCookie(request, cookieName(config, 'issuer')),
        issuerOrigins,
      );
      const orderedOrigins = orderLuthOrigins(issuerOrigins, pinnedOrigin);
      const hash = await sha256(opaque);
      const active = await db.query(
        'SELECT refresh_encrypted FROM public.kloks_oidc_sessions WHERE session_hash=$1 ' +
        'AND app_id=$2 AND revoked_at IS NULL AND expires_at>clock_timestamp() LIMIT 1',
        [hash, config.appId],
      );
      // Local revocation is authoritative even if Luth's network is down.
      await db.query(
        'UPDATE public.kloks_oidc_sessions SET revoked_at=clock_timestamp() ' +
        'WHERE session_hash=$1 AND app_id=$2 AND revoked_at IS NULL', [hash, config.appId],
      );
      const token = active.rows[0]?.refresh_encrypted;
      if (typeof token === 'string' && token) {
        const plainRefresh = await unseal(token, config);
        const upstream = config.fetcher || fetch;
        let revoke: Response | null = null;
        for (let i = 0; i < orderedOrigins.length; i++) {
          const targetIssuer = orderedOrigins[i]! + '/api/auth';
          const targetClientId = await resolveClientId(targetIssuer).catch(() => config.clientId);
          try {
            revoke = await upstream(targetIssuer + '/oauth2/revoke', {
              method: 'POST',
              headers: { 'content-type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({
                ...Object.fromEntries(clientCredentials(targetClientId, config)),
                token: plainRefresh,
                token_type_hint: 'refresh_token',
              }),
              cache: 'no-store', redirect: 'manual',
            });
            if (isFailoverLuthResponse(revoke) && i + 1 < orderedOrigins.length) {
              void revoke.body?.cancel?.().catch(() => undefined);
              continue;
            }
            break;
          } catch {
            revoke = null;
            if (i + 1 >= orderedOrigins.length) break;
          }
        }
        if (!revoke?.ok) {
          const failed = reply({ success: false, error: 'LUTH_REFRESH_TOKEN_REVOCATION_UNVERIFIED' }, 503);
          failed.headers.append('set-cookie', clearCookie(config, 'session'));
          failed.headers.append('set-cookie', clearCookie(config, 'issuer'));
          return failed;
        }
      }
    }
    const response = reply({ success: true }, 200);
    response.headers.append('set-cookie', clearCookie(config, 'session'));
    response.headers.append('set-cookie', clearCookie(config, 'issuer'));
    return response;
  }

  /** Routing is fixed, with no proxying of arbitrary Better Auth paths. */
  async function handle(request: Request): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (path === '/api/auth/oidc/start') return start(request);
    if (path === '/api/auth/oidc/email/sign-in') return emailCredentials(request, 'sign-in');
    if (path === '/api/auth/oidc/email/sign-up') return emailCredentials(request, 'sign-up');
    if (path === '/api/auth/oidc/callback') return callback(request);
    if (path === '/api/auth/oidc/session') return session(request);
    if (path === '/api/auth/oidc/logout') return signOut(request);
    return null;
  }

  return { start, emailCredentials, callback, getSession, session, signOut, createGoogleDriveAuthorizationRequest, handle };
}
