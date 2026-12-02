import { neon } from '@neondatabase/serverless';
import { createOAuthBff } from './OidcBff.js';
import { createPortableApplicationOAuthBff } from './PortableBff.js';
import { fetchLuthWithFailover, isFailoverLuthResponse, resolveLuthOrigins } from './luthFailover.js';
import { requestOrigin } from './PortableBffHttp.js';

/**
 * App-local OAuth client registration cache. This is NOT a trusted origins
 * table: any app independently creates its OAuth client through Luth's
 * anonymous RFC 7591 Dynamic Client Registration endpoint.
 */
export interface CanonicalApplicationAuthEnvironment {
  APP_URL?: unknown;
  SYSTEM_DATABASE_URL?: unknown;
  SYSTEM_DATABASE_URL_1?: unknown;
  SYSTEM_DATABASE_URL_2?: unknown;
  SYSTEM_DATABASE_URL_3?: unknown;
  [key: string]: unknown;
}
type Registration = { client_id: string; encryption_secret: string };

const secondaryClientCacheByTransport = new WeakMap<typeof fetch, Map<string, string>>();

/** Neon 0.10 supports a conventional call; Neon 1.x requires .query().
 * Keep one parameterized SQL path across both supported dependency versions.
 */
function runSql(sql: ReturnType<typeof neon>, statement: string, values: unknown[]) {
  const client = sql as typeof sql & { query?: (text: string, params: unknown[]) => Promise<unknown[]> };
  return typeof client.query === 'function'
    ? client.query(statement, values)
    : sql(statement, values) as unknown as Promise<unknown[]>;
}

function secret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('');
}
function redirectOf(request: Request): string {
  return requestOrigin(request) + '/api/auth/oidc/callback';
}
function connections(env: CanonicalApplicationAuthEnvironment): string[] {
  const values = [env.SYSTEM_DATABASE_URL, env.SYSTEM_DATABASE_URL_1,
    env.SYSTEM_DATABASE_URL_2, env.SYSTEM_DATABASE_URL_3];
  return [...new Set(values.filter((value): value is string =>
    typeof value === 'string' && !!value.trim()).map(value => value.trim()))];
}
async function selfRegister(
  appId: string,
  redirectUri: string,
  luthOrigins: readonly string[],
): Promise<{ clientId: string; issuerOrigin: string }> {
  const result = await fetchLuthWithFailover('/api/auth/oauth2/register', {
    // Cloudflare Workers (and some other runtimes) reject redirect: 'error'.
    // Manual redirects remain fail-closed: non-2xx responses are rejected below.
    method: 'POST', credentials: 'omit', redirect: 'manual', cache: 'no-store',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: appId,
      redirect_uris: [redirectUri],
      application_type: 'web',
      token_endpoint_auth_method: 'none',
      response_types: ['code'],
      grant_types: ['authorization_code', 'refresh_token'],
      scope: 'openid profile email offline_access',
    }),
  }, { luthUrls: luthOrigins });
  if (!result.response.ok) {
    throw Object.assign(new Error('LUTH_PUBLIC_OAUTH_REGISTRATION_DENIED'), {
      failoverRetryable: isFailoverLuthResponse(result.response),
    });
  }
  const value = await result.response.json() as Record<string, unknown>;
  if (typeof value.client_id !== 'string' || !value.client_id ||
      !Array.isArray(value.redirect_uris) ||
      value.redirect_uris.length !== 1 ||
      value.redirect_uris[0] !== redirectUri ||
      value.token_endpoint_auth_method !== 'none' ||
      value.client_secret != null) {
    throw Object.assign(new Error('LUTH_PUBLIC_OAUTH_REGISTRATION_INVALID'), {
      failoverRetryable: false,
    });
  }
  return { clientId: value.client_id, issuerOrigin: result.origin };
}

/**
 * The app owns its opaque HttpOnly session and registered redirect URI.
 * Luth alone owns OAuth client issuance, login, consent and token validity.
 */
export function createCanonicalApplicationOAuthBff(
  request: Request,
  env: CanonicalApplicationAuthEnvironment,
  applicationId: string,
  skipoConfig?: unknown,
) {
  if (!/^[a-z0-9][a-z0-9_-]{0,119}$/.test(applicationId)) {
    throw new Error('INVALID_APP_ID');
  }
  const redirectUri = redirectOf(request);
  const databaseUrls = connections(env);
  if (!databaseUrls.length) {
    // Portable cloud and local apps use request-derived origins and Luth
    // sealed app sessions without requiring APP_URL or a local auth DB.
    return createPortableApplicationOAuthBff(request, env, applicationId, skipoConfig);
  }
  const luthOrigins = resolveLuthOrigins(skipoConfig);

  async function resolve(current: Request) {
    if (redirectOf(current) !== redirectUri) {
      throw new Error('APPLICATION_ORIGIN_MISMATCH');
    }
    let lastError: unknown;
    for (const url of databaseUrls) {
      let phase = 'read_registration';
      try {
        const sql = neon(url);
        let registeredIssuerOrigin = luthOrigins[0]!;
        let rows = [...await runSql(sql,
          'SELECT client_id,encryption_secret FROM public.kloks_oidc_registrations ' +
          'WHERE app_id=$1 AND redirect_uri=$2 LIMIT 2',
          [applicationId, redirectUri],
        )] as Registration[];
        if (!rows.length) {
          // Registration is open. Never query a trusted-origin or approved-app
          // list, and never require an operator to provision a client secret.
          phase = 'public_registration';
          const registered = await selfRegister(applicationId, redirectUri, luthOrigins);
          registeredIssuerOrigin = registered.issuerOrigin;
          phase = 'persist_registration';
          await runSql(sql,
            'INSERT INTO public.kloks_oidc_registrations ' +
            '(app_id,redirect_uri,client_id,encryption_secret) VALUES ($1,$2,$3,$4) ' +
            'ON CONFLICT (app_id,redirect_uri) DO NOTHING',
            [applicationId, redirectUri, registered.clientId, secret()],
          );
          phase = 'reload_registration';
          rows = [...await runSql(sql,
            'SELECT client_id,encryption_secret FROM public.kloks_oidc_registrations ' +
            'WHERE app_id=$1 AND redirect_uri=$2 LIMIT 2',
            [applicationId, redirectUri],
          )] as Registration[];
        }
        if (rows.length !== 1 || typeof rows[0]?.client_id !== 'string' ||
            typeof rows[0]?.encryption_secret !== 'string' ||
            rows[0].encryption_secret.length < 32) {
          throw new Error('OAUTH_CLIENT_REGISTRATION_INVALID');
        }
        const primaryClientId = rows[0].client_id;
        const primaryIssuer = registeredIssuerOrigin + '/api/auth';
        phase = 'create_bff';
        return createOAuthBff({
          appId: applicationId,
          issuer: primaryIssuer,
          issuers: luthOrigins.map(origin => origin + '/api/auth'),
          clientId: primaryClientId,
          clientIdForIssuer: async targetIssuer => {
            if (targetIssuer === primaryIssuer) return primaryClientId;
            const targetOrigin = new URL(targetIssuer).origin;
            const key = `${applicationId}\0${redirectUri}\0${targetOrigin}`;
            let cache = secondaryClientCacheByTransport.get(fetch);
            const cached = cache?.get(key);
            if (cached) return cached;
            const registered = await selfRegister(applicationId, redirectUri, [targetOrigin]);
            if (!cache) {
              cache = new Map();
              secondaryClientCacheByTransport.set(fetch, cache);
            }
            cache.set(key, registered.clientId);
            return registered.clientId;
          },
          redirectUri,
          encryptionSecret: rows[0].encryption_secret,
          database: {
            async query(statement, values) {
              const result = await runSql(sql, statement, [...values]);
              return { rows: [...result] };
            },
          },
        });
      } catch (error) {
        lastError = error;
        // Server-only diagnostic. Never log driver messages, connection strings,
        // user data, redirect URIs or client IDs.
        const info = error as { message?: unknown; code?: unknown } | null;
        const message = typeof info?.message === 'string' ? info.message : '';
        const code = /^[A-Z_]{4,90}$/.test(message) ? message : 'UNCLASSIFIED';
        const sqlstate = typeof info?.code === 'string' &&
          /^[A-Z0-9]{5}$/.test(info.code) ? info.code : 'UNKNOWN';
        console.error('[Kloks OAuth bootstrap failed]', { phase, code, sqlstate });
      }
    }
    throw new Error(lastError ? 'OAUTH_CLIENT_REGISTRATION_UNAVAILABLE' :
      'SYSTEM_DATABASE_URL_UNAVAILABLE');
  }
  return {
    handle: async (current: Request) => (await resolve(current)).handle(current),
    getSession: async (current: Request) => (await resolve(current)).getSession(current),
    start: async (current: Request) => (await resolve(current)).start(current),
    callback: async (current: Request) => (await resolve(current)).callback(current),
    session: async (current: Request) => (await resolve(current)).session(current),
    signOut: async (current: Request) => (await resolve(current)).signOut(current),
    createGoogleDriveAuthorizationRequest: async (current: Request, input: { returnTo: string }) =>
      (await resolve(current)).createGoogleDriveAuthorizationRequest(current, input),
  };
}
