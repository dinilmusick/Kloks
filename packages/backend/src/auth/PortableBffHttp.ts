import { resolveLuthOrigins } from './luthFailover.js';

export interface PortableAuthEnvironment {
  APP_URL?: unknown;
  [key: string]: unknown;
}
export interface PortableAuthConfig {
  appId: string;
  appOrigin: string;
  issuerOrigin: string;
  issuer: string;
  issuerOrigins: readonly string[];
  redirectUri: string;
}
export type PortableCookieKind = 'flow' | 'session' | 'issuer';

export function requestOrigin(request: Request): string {
  let app: URL;
  try {
    app = new URL(request.url);
  } catch {
    throw new Error('INVALID_APPLICATION_ORIGIN');
  }
  if (
    (app.protocol !== 'https:' &&
      !(app.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(app.hostname))) ||
    app.username ||
    app.password
  ) {
    throw new Error('INVALID_APPLICATION_ORIGIN');
  }
  return app.origin;
}

export function portableAuthConfiguration(
  request: Request,
  _env: PortableAuthEnvironment,
  appId: string,
  config?: unknown,
): PortableAuthConfig {
  if (!/^[a-z0-9][a-z0-9_-]{0,119}$/.test(appId)) {
    throw new Error('INVALID_APPLICATION_ID');
  }
  const origin = requestOrigin(request);
  const issuerOrigins = resolveLuthOrigins(config);
  const issuerOrigin = issuerOrigins[0]!;
  return {
    appId,
    appOrigin: origin,
    issuerOrigin,
    issuer: issuerOrigin + '/api/auth',
    issuerOrigins,
    redirectUri: origin + '/api/auth/oidc/callback',
  };
}
const enc=new TextEncoder();
export function randomBase64():string {
  const bytes=crypto.getRandomValues(new Uint8Array(32));
  return bytesToBase64(bytes);
}
function bytesToBase64(bytes:Uint8Array):string {
  let raw='';for(const b of bytes)raw+=String.fromCharCode(b);
  return btoa(raw).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/g,'');
}
export async function challengeOf(verifier:string):Promise<string>{
  const bytes=await crypto.subtle.digest('SHA-256',enc.encode(verifier));
  return bytesToBase64(new Uint8Array(bytes));
}
export function encodeFlow(data:object):string {
  const encoded=bytesToBase64(enc.encode(JSON.stringify(data)));
  if(encoded.length>1800)throw new Error('FLOW_TOO_LARGE');
  return encoded;
}
export function decodeFlow(raw:string):Record<string,unknown>|null {
  if(!/^[A-Za-z0-9_-]{12,1800}$/.test(raw))return null;
  try{
    const decoded=atob(raw.replace(/-/g,'+').replace(/_/g,'/')+
      '='.repeat((4-raw.length%4)%4));
    const data=JSON.parse(new TextDecoder().decode(
      Uint8Array.from(decoded,c=>c.charCodeAt(0)))) as unknown;
    return data&&typeof data==='object'&&!Array.isArray(data)
      ?data as Record<string,unknown>:null;
  }catch{return null;}
}
export function encodeIssuerCookie(origin: string): string {
  return bytesToBase64(enc.encode(origin));
}
export function decodeIssuerCookie(
  raw: string | null,
  allowedOrigins: readonly string[],
): string | null {
  if (!raw || !/^[A-Za-z0-9_-]{8,512}$/.test(raw)) return null;
  try {
    const decoded = atob(raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (raw.length % 4)) % 4));
    const origin = new TextDecoder().decode(Uint8Array.from(decoded, c => c.charCodeAt(0)));
    return allowedOrigins.includes(origin) ? origin : null;
  } catch {
    return null;
  }
}
export function cookieName(config: PortableAuthConfig, kind: PortableCookieKind): string {
  return (config.appOrigin.startsWith('https:') ? '__Host-' : '') +
    'ultrst_oidc_' + kind;
}
export function cookie(
  config: PortableAuthConfig, kind: PortableCookieKind, value: string, age: number,
): string {
  return cookieName(config, kind) + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + age +
    (config.appOrigin.startsWith('https:') ? '; Secure' : '');
}
export function getCookie(request:Request,name:string):string|null {
  const values=(request.headers.get('cookie')||'').split(';').map(x=>x.trim())
    .filter(x=>x.startsWith(name+'='));
  if(values.length!==1)return null;
  const v=values[0]!.slice(name.length+1);
  return v.length<=3500&&/^[A-Za-z0-9_.-]+$/.test(v)?v:null;
}
export function localReturnTo(value:string|null):string {
  const path=value||'/';
  return path.startsWith('/')&&!path.startsWith('//')&&!path.includes('\\')&&
    !/[\x00-\x1f\x7f]/.test(path)?path:'/';
}
export function json(body:unknown,status=200):Response {
  return Response.json(body,{status,headers:{'cache-control':'no-store'}});
}
