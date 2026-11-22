import { DEFAULT_LUTH_URL } from '@dinilmusick/gutts/auth';
export interface PortableAuthEnvironment {
  APP_URL?: unknown;
  [key: string]: unknown;
}
export interface PortableAuthConfig {
  appId: string;
  appOrigin: string;
  issuerOrigin: string;
  issuer: string;
  redirectUri: string;
}
function appOrigin(request:Request,env:PortableAuthEnvironment):string {
  if(typeof env.APP_URL!=='string'||!env.APP_URL.trim())
    throw new Error('APP_URL_UNAVAILABLE');
  const raw=env.APP_URL.trim().replace(/\/$/,'');
  const app=new URL(raw);
  if((app.protocol!=='https:' && !(app.protocol==='http:' &&
    ['localhost','127.0.0.1','[::1]'].includes(app.hostname))) ||
    app.origin!==raw || new URL(request.url).origin!==app.origin ||
    app.username||app.password)throw new Error('APPLICATION_ORIGIN_MISMATCH');
  return app.origin;
}
/** Public issuer configuration is data, not a trusted-origin allowlist.
 * OAuth state and the registered client bind to one issuer for the entire flow. */
function issuerOrigin(config:unknown):string {
  const record=config as {authentication?:{luthUrls?:unknown}}|null;
  const urls=record?.authentication?.luthUrls;
  const candidate=Array.isArray(urls)&&urls.length?urls[0]:DEFAULT_LUTH_URL;
  if(typeof candidate!=='string')throw new Error('INVALID_LUTH_ISSUER');
  const url=new URL(candidate);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||
    url.pathname!=='/'||url.origin!==candidate.replace(/\/$/,''))
    throw new Error('INVALID_LUTH_ISSUER');
  return url.origin;
}
export function portableAuthConfiguration(
  request:Request,env:PortableAuthEnvironment,appId:string,config?:unknown,
):PortableAuthConfig {
  if(!/^[a-z0-9][a-z0-9_-]{0,119}$/.test(appId))
    throw new Error('INVALID_APPLICATION_ID');
  const origin=appOrigin(request,env);
  const issuer=issuerOrigin(config);
  return {appId,appOrigin:origin,issuerOrigin:issuer,
    issuer:issuer+'/api/auth',
    redirectUri:origin+'/api/auth/oidc/callback'};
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
export function cookieName(config:PortableAuthConfig,kind:'flow'|'session'):string{
  return (config.appOrigin.startsWith('https:')?'__Host-':'')+
    'ultrst_oidc_'+kind;
}
export function cookie(
 config:PortableAuthConfig,kind:'flow'|'session',value:string,age:number,
):string {
  return cookieName(config,kind)+'='+value+'; Path=/; HttpOnly; SameSite=Lax; Max-Age='+age+
    (config.appOrigin.startsWith('https:')?'; Secure':'');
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
