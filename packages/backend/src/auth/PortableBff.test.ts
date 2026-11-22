import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createCanonicalApplicationOAuthBff} from './OidcBffEnv.js';

const origin='https://aiko.example.test';
const issuer='https://luth.blueprint-ninjastudios.workers.dev';
const authIssuer=issuer+'/api/auth';
const env={APP_URL:origin};
const base=origin+'/api/auth/oidc';
const envelope='s1.'+'a'.repeat(16)+'.'+'b'.repeat(64);
const clientId='dynamic-public-registered-client';
const token='access-token-opaque-of-sufficient-length';
const refresh='refresh-token-opaque-of-sufficient-length';
let requests:{url:string;init?:RequestInit}[]=[];
beforeEach(()=>{
  requests=[];
  vi.stubGlobal('fetch',vi.fn(async(input:string,init?:RequestInit)=>{
    requests.push({url:String(input),init});
    if(String(input).startsWith(issuer+'/api/app-session/v1/client?')){
      const lookup=new URL(String(input));
      expect(lookup.searchParams.get('appId')).toBe('aiko');
      expect(lookup.searchParams.get('origin')).toBe(origin);
      return Response.json({appId:'aiko',clientId,redirectUri:base+'/callback'});
    }
    if(String(input)===authIssuer+'/oauth2/token')
      return Response.json({access_token:token,refresh_token:refresh,expires_in:3600});
    if(String(input)===issuer+'/api/app-session/v1/seal')
      return Response.json({envelope,expiresAt:new Date(Date.now()+3600_000).toISOString()});
    if(String(input)===issuer+'/api/app-session/v1/inspect')
      return Response.json({authenticated:true,user:{id:'user1',email:'user1@example.test',name:'Test'},
        session:{id:'sess1',expiresAt:new Date(Date.now()+3600_000).toISOString()}});
    if(String(input)===issuer+'/api/app-session/v1/revoke')
      return Response.json({success:true});
    if(String(input)===authIssuer+'/.well-known/openid-configuration')
      return Response.json({issuer:authIssuer});
    throw new Error('unexpected provider route '+String(input));
  }));
});
afterEach(()=>vi.unstubAllGlobals());
function handler(path:string,init?:RequestInit) {
  return createCanonicalApplicationOAuthBff(new Request(origin+path,init),env,'aiko');
}
function flowCookie(response:Response):string{
  const header=response.headers.get('set-cookie')||'';
  const match=/(__Host-ultrst_oidc_flow=[A-Za-z0-9_-]+)/.exec(header);
  if(!match)throw Error('missing flow cookie');
  return match[1];
}
describe('APP_URL-only Luth-backed canonical OAuth BFF',()=>{
  it('starts official public S256 PKCE using only APP_URL and a first-party HttpOnly flow',async()=>{
    const start=new Request(base+'/start?method=google&next=%2Fworkspace');
    const response=await createCanonicalApplicationOAuthBff(start,env,'aiko').handle(start);
    expect(response?.status).toBe(303);
    const redirect=new URL(response?.headers.get('location')||'');
    expect(redirect.origin).toBe(issuer);
    expect(redirect.searchParams.get('code_challenge_method')).toBe('S256');
    expect(redirect.searchParams.get('login_method')).toBe('google');
    expect(redirect.searchParams.get('redirect_uri')).toBe(base+'/callback');
    expect(flowCookie(response!)).toMatch(/__Host-ultrst_oidc_flow=/);
    expect(response?.headers.get('set-cookie')).toContain('HttpOnly');
    expect(response?.headers.get('set-cookie')).toContain('Secure');
    expect(requests.map(x=>new URL(x.url).pathname)).toEqual(['/api/app-session/v1/client']);
    expect(requests[0].init?.method).toBe('GET');
  });
  it('exchanges code on same origin and seals tokens with Luth, never returns browser bearer',async()=>{
    const request=new Request(base+'/start?next=%2Fworkspace');
    const started=(await handler('/api/auth/oidc/start').handle(request))!;
    const startLocation=new URL(started.headers.get('location')||'');
    const callbackUrl=base+'/callback?state='+startLocation.searchParams.get('state')+
      '&iss='+encodeURIComponent(authIssuer)+'&code=one-time-oauth-code-123456789';
    const callback=new Request(callbackUrl,{headers:{cookie:flowCookie(started)}});
    const response=(await createCanonicalApplicationOAuthBff(callback,env,'aiko').handle(callback))!;
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(origin+'/workspace');
    const setCookies=response.headers.getSetCookie();
    expect(setCookies.some(s=>s.includes('__Host-ultrst_oidc_session='+envelope))).toBe(true);
    expect(setCookies.some(s=>s.includes('__Host-ultrst_oidc_flow=;'))).toBe(true);
    const sealed=requests.find(x=>x.url===issuer+'/api/app-session/v1/seal');
    expect(sealed?.init?.headers).toMatchObject({authorization:'Bearer '+token});
    expect(JSON.stringify(await response.text())).not.toContain(token);
  });
  it('returns a verified principal without exposing an access token',async()=>{
    const request=new Request(base+'/session',
      {headers:{cookie:'__Host-ultrst_oidc_session='+envelope}});
    const response=(await createCanonicalApplicationOAuthBff(request,env,'aiko').handle(request))!;
    expect(response.status).toBe(200);
    const result=await response.json() as Record<string,unknown>;
    expect(result).toMatchObject({authenticated:true,user:{id:'user1'},session:{id:'sess1'}});
    expect(JSON.stringify(result)).not.toContain(token);
  });
  it('fails closed for wrong app URL, malformed state and revoked or cross-site logout',async()=>{
    const invalid=new Request('https://evil.example.test/api/auth/oidc/start');
    expect(()=>createCanonicalApplicationOAuthBff(invalid,env,'aiko')).toThrow('APPLICATION_ORIGIN_MISMATCH');
    const response=(await handler('/api/auth/oidc/callback').handle(
      new Request(base+'/callback?code=one-time-code-123456789&state=invalid')))!;
    expect(response.status).toBe(400);
    expect(requests).toHaveLength(0);
    const logout=new Request(base+'/logout',{method:'POST',
      headers:{origin:'https://evil.example.test',cookie:'__Host-ultrst_oidc_session='+envelope}});
    const denied=(await createCanonicalApplicationOAuthBff(logout,env,'aiko').handle(logout))!;
    expect(denied.status).toBe(403);
  });
  it('revokes on the Luth authority before deleting the local session cookie',async()=>{
    const request=new Request(base+'/logout',{method:'POST',
      headers:{origin,cookie:'__Host-ultrst_oidc_session='+envelope}});
    const response=(await createCanonicalApplicationOAuthBff(request,env,'aiko').handle(request))!;
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(requests.map(x=>x.url)).toEqual([issuer+'/api/app-session/v1/revoke']);
  });
  it('fails closed if claimed canonical client is not registered',async()=>{
    const baseFetch=globalThis.fetch;
    vi.stubGlobal('fetch',vi.fn(async(input:string,init?:RequestInit)=>{
      if(String(input).startsWith(issuer+'/api/app-session/v1/client?'))
        return Response.json({error:'APPLICATION_REGISTRATION_REQUIRED'},{status:404});
      return baseFetch(input,init);
    }));
    await expect(handler('/api/auth/oidc/start').start(
      new Request(base+'/start'))).rejects.toThrow('APPLICATION_REGISTRATION_REQUIRED');
  });
  it('rejects unverified public client metadata despite a plausible client ID',async()=>{
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({
      appId:'srkl',clientId,redirectUri:base+'/callback'})));
    await expect(handler('/api/auth/oidc/start').start(
      new Request(base+'/start'))).rejects.toThrow('LUTH_CANONICAL_CLIENT_INVALID');
  });
  it('returns public app discovery without leaking credentials or relying on app DB',async()=>{
    const request=new Request(base+'/discovery');
    const response=(await createCanonicalApplicationOAuthBff(request,env,'aiko').handle(request))!;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({application:{appId:'aiko'},issuer:authIssuer});
  });
});