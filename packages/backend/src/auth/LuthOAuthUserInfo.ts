import { DEFAULT_LUTH_URL } from '@dinilmusick/gutts/auth';

export interface OfficialLuthUser {
  id: string;
  email: string;
  name: string;
}

/**
 * Resource-server OAuth authentication: official live UserInfo only.
 * No password grant, synthetic local session, x-api-key or Origin authority.
 */
export async function verifyLuthOAuthAccessToken(
  token: string,
  transport: typeof fetch = fetch,
): Promise<OfficialLuthUser | null> {
  const clean = token.trim().replace(/^Bearer\s+/i, '');
  if (!/^[A-Za-z0-9._~-]{16,2048}$/.test(clean)) return null;
  try {
    const issuer = new URL(DEFAULT_LUTH_URL);
    const result = await transport(
      new URL('/api/auth/oauth2/userinfo', issuer.origin), {
        method: 'GET', credentials: 'omit', cache: 'no-store',
        redirect: 'error',
        headers: { authorization: 'Bearer ' + clean, accept: 'application/json' },
      },
    );
    if (!result.ok) return null;
    const body = await result.json() as Record<string, unknown>;
    if (typeof body.sub !== 'string' || !body.sub ||
        typeof body.email !== 'string' || !body.email) return null;
    return {
      id: body.sub, email: body.email,
      name: typeof body.name === 'string' ? body.name : body.email,
    };
  } catch { return null; }
}


/**
 * MCP resource-server verification. Luth's live UserInfo MUST first authenticate
 * the exact bearer (including revocation/expiry), then this layer binds that
 * verified token to the intended resource audience. Opaque app tokens fail
 * closed: external MCP clients must request an RFC 8707 resource at Luth.
 */
export async function verifyLuthMcpAccessToken(
  bearer: string,
  expectedResource: string,
  transport: typeof fetch = fetch,
): Promise<OfficialLuthUser | null> {
  let resource: URL;
  try {
    resource = new URL(expectedResource);
    if (resource.protocol !== 'https:' || resource.origin !== expectedResource ||
        resource.username || resource.password) return null;
  } catch { return null; }
  const token = bearer.trim().replace(/^Bearer\\s+/i, '');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !part)) return null;
  try {
    const payloadSegment = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(payloadSegment.padEnd(Math.ceil(payloadSegment.length / 4) * 4, '='))) as Record<string, unknown>;
    const issuer = new URL('/api/auth', DEFAULT_LUTH_URL).href;
    if (payload.iss !== issuer || typeof payload.exp !== 'number' ||
        !Number.isFinite(payload.exp) || payload.exp <= Date.now() / 1000 ||
        (typeof payload.nbf === 'number' && payload.nbf > Date.now() / 1000)) return null;
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(resource.href.replace(/\\/$/, ''))) return null;
    // Never treat locally parsed JWT claims as identity. UserInfo performs
    // authoritative validation of the exact token before returning a principal.
    return await verifyLuthOAuthAccessToken(token, transport);
  } catch { return null; }
}
