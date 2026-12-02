import { DEFAULT_LUTH_URL } from '@dinilmusick/gutts/auth';

export interface LuthPrincipal {
  id: string;
  email: string;
  name: string;
  role: 'user';
}

export interface VerifyLuthRequestOptions {
  luthUrl?: string;
  luthUrls?: readonly string[];
  skipoConfig?: unknown;
  extraPublicRoutes?: (string | RegExp)[];
}

export const CANONICAL_PUBLIC_ROUTES: (string | RegExp)[] = [
  '/health', '/api/health', '/api/status',
  '/api/auth/oidc/start', '/api/auth/oidc/callback',
  '/api/auth/oidc/session', '/api/auth/oidc/logout',
  /^\/api(\/v1)?\/database\/status$/,
  /^\/api(\/v1)?\/guest(\/.*)?$/,
  /^\/api(\/v1)?\/spec(\/.*)?$/,
];

const FAILOVER_STATUSES = new Set([502, 503, 504]);

/** Never interpret a cookie, API key, user ID or Origin as a Luth token. */
export function extractLuthToken(request: Request): string {
  const authorization = request.headers.get('authorization') || '';
  const match = /^Bearer ([A-Za-z0-9._~-]{16,2048})$/i.exec(authorization.trim());
  return match?.[1] || '';
}
export function isPublicRoute(
  path: string, extraPublicRoutes: (string | RegExp)[] = [],
): boolean {
  return [...CANONICAL_PUBLIC_ROUTES, ...extraPublicRoutes].some(route =>
    typeof route === 'string' ? route === path : route.test(path));
}
function deny(request: Request, unavailable = false): Response {
  const mcp = new URL(request.url).pathname.includes('/mcp');
  const status = unavailable ? 503 : 401;
  const message = unavailable ? 'Luth OAuth provider unavailable.' :
    'Valid OAuth 2.1 Bearer token required.';
  return Response.json(mcp ? {
    jsonrpc: '2.0', id: null,
    error: { code: unavailable ? -32603 : -32001, message },
  } : { success: false, error: message }, {
    status, headers: { 'cache-control': 'no-store' },
  });
}

function resolveGuardOrigins(options?: VerifyLuthRequestOptions): string[] | null {
  try {
    let raw: unknown[] = [];
    if (options?.luthUrl) {
      raw = [options.luthUrl];
    } else if (Array.isArray(options?.luthUrls) && options.luthUrls.length) {
      raw = [...options.luthUrls];
    } else {
      const cfg = options?.skipoConfig as { authentication?: { luthUrls?: unknown } } | null;
      const cfgUrls = cfg?.authentication?.luthUrls;
      if (cfgUrls !== undefined) {
        if (!Array.isArray(cfgUrls)) return null;
        raw = cfgUrls.length ? cfgUrls : [DEFAULT_LUTH_URL];
      } else {
        raw = [DEFAULT_LUTH_URL];
      }
    }
    const seen = new Set<string>();
    const origins: string[] = [];
    for (const candidate of raw) {
      if (typeof candidate !== 'string' || !candidate.trim()) return null;
      const parsed = new URL(candidate);
      if (
        parsed.protocol !== 'https:' || parsed.username || parsed.password ||
        parsed.search || parsed.hash || parsed.pathname !== '/' ||
        parsed.origin !== candidate.replace(/\/$/, '')
      ) {
        return null;
      }
      if (!seen.has(parsed.origin)) {
        seen.add(parsed.origin);
        origins.push(parsed.origin);
      }
    }
    return origins.length ? origins : null;
  } catch {
    return null;
  }
}

/**
 * Verify the official OAuth Provider token on every protected request.
 * Never forward an application cookie; never cache identity across revocation.
 */
export async function verifyLuthRequest(
  request: Request,
  options?: VerifyLuthRequestOptions,
): Promise<LuthPrincipal | Response | null> {
  const path = new URL(request.url).pathname;
  if (request.method === 'OPTIONS' ||
      isPublicRoute(path, options?.extraPublicRoutes)) return null;
  const token = extractLuthToken(request);
  if (!token) return deny(request);
  const origins = resolveGuardOrigins(options);
  if (!origins) return deny(request, true);
  for (let index = 0; index < origins.length; index++) {
    const origin = origins[index]!;
    const hasNext = index + 1 < origins.length;
    try {
      const response = await fetch(new URL('/api/auth/oauth2/userinfo', origin), {
        method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error',
        headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
      });
      if (response.status === 401 || response.status === 403) return deny(request);
      if (FAILOVER_STATUSES.has(response.status) && hasNext) {
        void response.body?.cancel?.().catch(() => undefined);
        continue;
      }
      if (!response.ok) return deny(request, true);
      const body = await response.json() as Record<string, unknown>;
      if (typeof body.sub !== 'string' || !body.sub ||
          typeof body.email !== 'string' || !body.email) return deny(request);
      return {
        id: body.sub,
        email: body.email,
        name: typeof body.name === 'string' && body.name ? body.name : body.email,
        role: 'user',
      };
    } catch {
      if (hasNext) continue;
      return deny(request, true);
    }
  }
  return deny(request, true);
}
