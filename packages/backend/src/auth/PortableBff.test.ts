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
    if(String(input)===authIssuer+'/oauth2/register'){
      expect(init?.method).toBe('POST');
      const data=JSON.parse(String(init?.body)) as Record<string,unknown>;
      expect(data).toMatchObject({
        client_name:'aiko',redirect_uris:[base+'/callback'],
        token_endpoint_auth_method:'none',
        response_types:['code'],
        grant_types:['authorization_code','refresh_token'],
      });
      return Response.json({
        client_id:clientId,token_endpoint_auth_method:'none',
        redirect_uris:[base+'/callback'],
        grant_types:['authorization_code','refresh_token'],
      },{status:201});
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
describe('request-origin Luth-backed canonical OAuth BFF',()=>{
  it('starts official public S256 PKCE without requiring APP_URL and ignores mismatched APP_URL',async()=>{
    const start=new Request(base+'/start?method=google&next=%2Fworkspace');
    const response=await createCanonicalApplicationOAuthBff(start,{},'aiko').handle(start);
    expect(response?.status).toBe(303);
    const redirect=new URL(response?.headers.get('location')||'');
    expect(redirect.origin).toBe(issuer);
    expect(redirect.searchParams.get('code_challenge_method')).toBe('S256');
    expect(redirect.searchParams.get('login_method')).toBe('google');
    expect(redirect.searchParams.get('redirect_uri')).toBe(base+'/callback');
    expect(flowCookie(response!)).toMatch(/__Host-ultrst_oidc_flow=/);
    expect(response?.headers.get('set-cookie')).toContain('HttpOnly');
    expect(response?.headers.get('set-cookie')).toContain('Secure');
    expect(requests.map(x=>new URL(x.url).pathname)).toEqual(['/api/auth/oauth2/register']);
    expect(requests[0].init?.method).toBe('POST');

    const previewOrigin='https://preview-abc.pages.dev';
    const previewStart=new Request(previewOrigin+'/api/auth/oidc/start?next=%2F');
    vi.stubGlobal('fetch',vi.fn(async(input:string,init?:RequestInit)=>{
      if(String(input)===authIssuer+'/oauth2/register'){
        const data=JSON.parse(String(init?.body)) as Record<string,unknown>;
        expect(data.redirect_uris).toEqual([previewOrigin+'/api/auth/oidc/callback']);
        return Response.json({
          client_id:'preview-client-id',token_endpoint_auth_method:'none',
          redirect_uris:[previewOrigin+'/api/auth/oidc/callback'],
          grant_types:['authorization_code','refresh_token'],
        },{status:201});
      }
      throw new Error('unexpected endpoint '+String(input));
    }));
    const previewRes=await createCanonicalApplicationOAuthBff(
      previewStart,{APP_URL:'https://unrelated-app.example.test'},'aiko',
    ).handle(previewStart);
    expect(previewRes?.status).toBe(303);
    expect(new URL(previewRes?.headers.get('location')||'').searchParams.get('redirect_uri'))
      .toBe(previewOrigin+'/api/auth/oidc/callback');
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
    const sealBody=JSON.parse(String(sealed?.init?.body)) as Record<string,unknown>;
    expect(sealBody.clientId).toBe(clientId);
    expect(sealBody).not.toHaveProperty('origin');
    expect(JSON.stringify(await response.text())).not.toContain(token);
  });
  it('surfaces sanitized Luth denial reason when app-session seal fails',async()=>{
    const request=new Request(base+'/start?next=%2Fworkspace');
    const started=(await handler('/api/auth/oidc/start').handle(request))!;
    const startLocation=new URL(started.headers.get('location')||'');
    vi.stubGlobal('fetch',vi.fn(async(input:string)=>{
      if(String(input)===authIssuer+'/oauth2/token')
        return Response.json({access_token:token,refresh_token:refresh,expires_in:3600});
      if(String(input)===issuer+'/api/app-session/v1/seal')
        return Response.json({error:'OFFICIAL_OAUTH_TOKEN_INVALID'},{status:401});
      throw new Error('unexpected provider route '+String(input));
    }));
    const callbackUrl=base+'/callback?state='+startLocation.searchParams.get('state')+
      '&iss='+encodeURIComponent(authIssuer)+'&code=one-time-oauth-code-123456789';
    const callback=new Request(callbackUrl,{headers:{cookie:flowCookie(started)}});
    const response=(await createCanonicalApplicationOAuthBff(callback,env,'aiko').handle(callback))!;
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error:'APP_SESSION_SEAL_DENIED',
      reason:'OFFICIAL_OAUTH_TOKEN_INVALID',
    });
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
  it('fails closed for non-loopback HTTP, origin switches, malformed state and cross-site logout',async()=>{
    const invalidHttp=new Request('http://evil.example.test/api/auth/oidc/start');
    expect(()=>createCanonicalApplicationOAuthBff(invalidHttp,env,'aiko')).toThrow('INVALID_APPLICATION_ORIGIN');
    const switched=await handler('/api/auth/oidc/start').handle(
      new Request('https://other-host.example.test/api/auth/oidc/start'),
    );
    expect(switched?.status).toBe(403);
    expect(await switched?.json()).toEqual({error:'APPLICATION_ORIGIN_MISMATCH'});
    const loopbackStart=new Request('http://127.0.0.1:4173/api/auth/oidc/start');
    vi.stubGlobal('fetch',vi.fn(async(input:string,init?:RequestInit)=>{
      if(String(input)===authIssuer+'/oauth2/register'){
        const body=JSON.parse(String(init?.body)) as Record<string,unknown>;
        expect(body.redirect_uris).toEqual(['http://127.0.0.1:4173/api/auth/oidc/callback']);
        return Response.json({
          client_id:'loopback-client-id',token_endpoint_auth_method:'none',
          redirect_uris:['http://127.0.0.1:4173/api/auth/oidc/callback'],
        },{status:201});
      }
      throw new Error('unexpected endpoint '+String(input));
    }));
    const loopbackRes=await createCanonicalApplicationOAuthBff(loopbackStart,{},'aiko').handle(loopbackStart);
    expect(loopbackRes?.status).toBe(303);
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
    const revokeBody=JSON.parse(String(requests[0].init?.body)) as Record<string,unknown>;
    expect(revokeBody).toEqual({envelope});
  });
  it('uses anonymous public-client DCR for any application without an origin lookup or allowlist',async()=>{
    const issued='issuer-issued-public-client-for-kone';
    const seen:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(input:string,init?:RequestInit)=>{
      const url=new URL(String(input));seen.push(url.pathname);
      if(url.pathname==='/api/auth/oauth2/register'){
        expect(init?.method).toBe('POST');
        const data=JSON.parse(String(init?.body)) as Record<string,unknown>;
        expect(data).toMatchObject({
          client_name:'aiko',redirect_uris:[base+'/callback'],
          token_endpoint_auth_method:'none',
          response_types:['code'],
          grant_types:['authorization_code','refresh_token'],
        });
        return Response.json({
          client_id:issued,token_endpoint_auth_method:'none',
          redirect_uris:[base+'/callback'],
          grant_types:['authorization_code','refresh_token'],
        },{status:201});
      }
      throw Error('unexpected endpoint '+url.pathname);
    }));
    const response=await handler('/api/auth/oidc/start').start(new Request(base+'/start?method=google'));
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get('location')||'').searchParams.get('client_id')).toBe(issued);
    expect(response.headers.get('set-cookie')).toContain('HttpOnly');
    expect(seen).toEqual(['/api/auth/oauth2/register']);
  });
  it('rejects forged DCR callback bindings and confidential clients',async()=>{
    for(const claim of [
      {client_id:'forged-client-id',token_endpoint_auth_method:'none',
        redirect_uris:['https://evil.example.test/callback']},
      {client_id:'confidential-client-id',token_endpoint_auth_method:'client_secret_post',
        redirect_uris:[base+'/callback']},
    ]){
      vi.stubGlobal('fetch',vi.fn(async()=>Response.json(claim,{status:201})));
      await expect(handler('/api/auth/oidc/start').start(
        new Request(base+'/start'))).rejects.toThrow('LUTH_PUBLIC_CLIENT_REGISTRATION_INVALID');
    }
  });
  it('fails closed if the Luth public registration endpoint is unavailable',async()=>{
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({error:'temporarily_unavailable'},{status:503})));
    await expect(handler('/api/auth/oidc/start').start(
      new Request(base+'/start'))).rejects.toThrow('LUTH_PUBLIC_CLIENT_REGISTRATION_UNAVAILABLE');
  });
  it('delegates Google Drive connect to Luth without sending any app origin',async()=>{
    const seen:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(input:string,init?:RequestInit)=>{
      const url=new URL(String(input));
      seen.push(url.pathname);
      if(url.pathname==='/api/storage/connections/google/connect'){
        const body=JSON.parse(String(init?.body)) as Record<string,unknown>;
        expect(body).toEqual({envelope,returnTo:origin+'/workspaces'});
        return Response.json({success:true,
          authorizationUrl:issuer+'/api/storage/connections/google/start?state=s1',
          expiresAt:new Date(Date.now()+600_000).toISOString()});
      }
      throw Error('unexpected provider route '+String(input));
    }));
    const request=new Request(origin+'/api/auth/storage/invoke',{
      method:'POST',
      headers:{'content-type':'application/json',
        cookie:'__Host-ultrst_oidc_session='+envelope},
      body:JSON.stringify({operation:'drive.connect',
        input:{returnTo:origin+'/workspaces'}}),
    });
    const bff=createCanonicalApplicationOAuthBff(request,env,'aiko');
    const result=await bff.createGoogleDriveAuthorizationRequest(request,{
      returnTo:origin+'/workspaces'});
    expect(result.authorizationUrl).toBe(
      issuer+'/api/storage/connections/google/start?state=s1');
    expect(seen).toEqual(['/api/storage/connections/google/connect']);
  });

  it('returns public app discovery without leaking credentials or relying on app DB',async()=>{
    const request=new Request(base+'/discovery');
    const response=(await createCanonicalApplicationOAuthBff(request,env,'aiko').handle(request))!;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({application:{appId:'aiko'},issuer:authIssuer});
  });
  it('rejects malformed or cross-site portable email credentials before Luth access',async()=>{
    const noOrigin=new Request(base+'/email/sign-in',{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({email:'person@example.test',password:'password'}),
    });
    const denied=(await createCanonicalApplicationOAuthBff(noOrigin,env,'aiko').handle(noOrigin))!;
    expect(denied.status).toBe(403);
    const malformed=new Request(base+'/email/sign-up',{
      method:'POST',headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({email:'not-an-email',password:'pw',name:'User'}),
    });
    const rejected=(await createCanonicalApplicationOAuthBff(malformed,env,'aiko').handle(malformed))!;
    expect(rejected.status).toBe(400);
    expect((await rejected.json()).error).toBe('INVALID_CREDENTIALS_REQUEST');
    expect(requests).toHaveLength(0);
  });

  it('uses the standard portable PKCE callback and issuer seal for email login',async()=>{
    const allCalls:string[]=[];
    let state='';
    let signedClient='';
    let sealBody='';
    vi.stubGlobal('fetch',vi.fn(async(input:string,init?:RequestInit)=>{
      const url=new URL(String(input));
      allCalls.push(url.pathname);
      if(url.pathname==='/api/auth/oauth2/register'){
        return Response.json({
          client_id:clientId,token_endpoint_auth_method:'none',
          redirect_uris:[base+'/callback'],
          grant_types:['authorization_code','refresh_token'],
        },{status:201});
      }
      if(url.pathname==='/api/auth/oauth2/authorize'){
        expect(init?.redirect).toBe('manual');
        state=url.searchParams.get('state')||'';
        signedClient=url.searchParams.get('client_id')||'';
        const signedUrl=new URL(issuer+'/');
        signedUrl.searchParams.set('sig','test-server-signature');
        for(const [key,value] of url.searchParams){
          signedUrl.searchParams.append('ba_param',key);
          signedUrl.searchParams.set(key,value);
        }
        return new Response(null,{status:302,headers:{location:signedUrl.href}});
      }
      if(url.pathname==='/api/auth/sign-in/email'){
        const fields=JSON.parse(String(init?.body)) as Record<string,string>;
        expect(fields.email).toBe('person@example.test');
        expect(fields.oauth_query).toContain('sig=test-server-signature');
        expect(new URLSearchParams(fields.oauth_query).get('client_id')).toBe(signedClient);
        return new Response(null,{status:302,headers:{
          location:base+'/callback?state='+encodeURIComponent(state)+
            '&iss='+encodeURIComponent(authIssuer)+'&code=one-time-email-code-123456789',
        }});
      }
      if(url.pathname==='/api/auth/oauth2/token')
        return Response.json({access_token:token,refresh_token:refresh});
      if(url.pathname==='/api/app-session/v1/seal'){
        sealBody=String(init?.body);
        return Response.json({envelope});
      }
      throw Error('unexpected issuer call: '+url.pathname);
    }));
    const request=new Request(base+'/email/sign-in',{
      method:'POST',
      headers:{origin,'content-type':'application/json','sec-fetch-site':'same-origin'},
      body:JSON.stringify({email:'person@example.test',password:'do-not-store-this'}),
    });
    const response=(await createCanonicalApplicationOAuthBff(request,env,'aiko').handle(request))!;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({success:true});
    expect(response.headers.getSetCookie().some(cookie=>
      cookie.startsWith('__Host-ultrst_oidc_session='+envelope))).toBe(true);
    expect(allCalls).toEqual([
      '/api/auth/oauth2/register','/api/auth/oauth2/authorize',
      '/api/auth/sign-in/email','/api/auth/oauth2/token',
      '/api/app-session/v1/seal',
    ]);
    expect(JSON.parse(sealBody)).not.toHaveProperty('origin');
    expect(response.headers.getSetCookie().some(c=>c.startsWith('__Host-ultrst_oidc_issuer='))).toBe(true);
  });

  it('caches DCR clients per (appId, luthOrigin, redirectUri) and evicts on invalid_client',async()=>{
    let registerCalls=0;
    let firstToken=true;
    vi.stubGlobal('fetch',vi.fn(async(input:string)=>{
      const url=new URL(String(input));
      if(url.pathname==='/api/auth/oauth2/register'){
        registerCalls+=1;
        return Response.json({
          client_id:'cached-client-'+registerCalls,token_endpoint_auth_method:'none',
          redirect_uris:[base+'/callback'],
          grant_types:['authorization_code','refresh_token'],
        },{status:201});
      }
      if(url.pathname==='/api/auth/oauth2/token'){
        if(firstToken){
          firstToken=false;
          return Response.json({error:'invalid_client'},{status:401});
        }
        return Response.json({access_token:token,refresh_token:refresh,expires_in:3600});
      }
      if(url.pathname==='/api/app-session/v1/seal'){
        return Response.json({envelope});
      }
      throw new Error('unexpected '+url.pathname);
    }));
    const r1=(await handler('/api/auth/oidc/start').start(new Request(base+'/start')))!;
    const r2=(await handler('/api/auth/oidc/start').start(new Request(base+'/start')))!;
    expect(registerCalls).toBe(1);
    const state2=new URL(r2.headers.get('location')||'').searchParams.get('state')!;
    const rejected=(await handler('/api/auth/oidc/callback').callback(new Request(
      base+'/callback?state='+state2+'&iss='+encodeURIComponent(authIssuer)+'&code=valid-code-1234567890',
      {headers:{cookie:flowCookie(r2)}},
    )))!;
    expect(rejected.status).toBe(401);
    const r3=(await handler('/api/auth/oidc/start').start(new Request(base+'/start')))!;
    expect(r3.status).toBe(303);
    expect(registerCalls).toBe(2);
    expect(new URL(r3.headers.get('location')||'').searchParams.get('client_id')).toBe('cached-client-2');
    void r1;
  });

  it('fails over across luthUrls on 503/network while binding callback and session cookies to chosen issuer',async()=>{
    const luthA='https://luth-a.example.test';
    const luthB='https://luth-b.example.test';
    const skipoConfig={authentication:{luthUrls:[luthA,luthB]}};
    const seen:string[]=[];
    let luthADown=true;
    vi.stubGlobal('fetch',vi.fn(async(input:string,init?:RequestInit)=>{
      const u=new URL(String(input));
      seen.push(u.origin+u.pathname);
      if(u.pathname==='/api/auth/oauth2/register'){
        if(u.origin===luthA && luthADown) return Response.json({error:'unavailable'},{status:503});
        return Response.json({
          client_id:'client-'+u.hostname,token_endpoint_auth_method:'none',
          redirect_uris:[base+'/callback'],
          grant_types:['authorization_code','refresh_token'],
        },{status:201});
      }
      if(u.pathname==='/api/auth/oauth2/token'){
        expect(u.origin).toBe(luthB);
        return Response.json({access_token:token,refresh_token:refresh,expires_in:3600});
      }
      if(u.pathname==='/api/app-session/v1/seal'){
        expect(u.origin).toBe(luthB);
        return Response.json({envelope});
      }
      if(u.pathname==='/api/app-session/v1/inspect'){
        if(u.origin===luthB && !luthADown){
          return Response.json({error:'unavailable'},{status:503});
        }
        if(u.origin===luthA && !luthADown){
          // Simulate sibling worker rejecting envelope sealed by down issuer -> must yield 401 not 503 loop
          return Response.json({error:'APP_SESSION_INVALID'},{status:401});
        }
        return Response.json({
          authenticated:true,
          user:{id:'user1',email:'user1@example.test',name:'Test'},
          session:{id:'sess1',expiresAt:new Date(Date.now()+3600_000).toISOString()},
        });
      }
      if(u.pathname==='/api/storage/connections/google/connect'){
        expect(u.origin).toBe(luthB);
        const body=JSON.parse(String(init?.body)) as Record<string,unknown>;
        expect(body.envelope).toBe(envelope);
        return Response.json({
          success:true,
          authorizationUrl:luthB+'/api/storage/connections/google/start?state=g1',
          expiresAt:new Date(Date.now()+60_000).toISOString(),
        });
      }
      throw new Error('unexpected '+u.href);
    }));

    const startReq=new Request(base+'/start?method=google&next=%2Fworkspace');
    const started=(await createCanonicalApplicationOAuthBff(startReq,{},'aiko',skipoConfig).handle(startReq))!;
    expect(started.status).toBe(303);
    const authUrl=new URL(started.headers.get('location')||'');
    expect(authUrl.origin).toBe(luthB);
    const fCookie=flowCookie(started);

    const wrongIssCallback=new Request(
      base+'/callback?state='+authUrl.searchParams.get('state')+
      '&iss='+encodeURIComponent(luthA+'/api/auth')+'&code=valid-code-1234567890',
      {headers:{cookie:fCookie}},
    );
    expect((await createCanonicalApplicationOAuthBff(wrongIssCallback,{},'aiko',skipoConfig).handle(wrongIssCallback))?.status).toBe(400);

    const rightIssCallback=new Request(
      base+'/callback?state='+authUrl.searchParams.get('state')+
      '&iss='+encodeURIComponent(luthB+'/api/auth')+'&code=valid-code-1234567890',
      {headers:{cookie:fCookie}},
    );
    const callbackRes=(await createCanonicalApplicationOAuthBff(rightIssCallback,{},'aiko',skipoConfig).handle(rightIssCallback))!;
    expect(callbackRes.status).toBe(303);
    const setCookies=callbackRes.headers.getSetCookie();
    const sessionPair=setCookies.find(s=>s.startsWith('__Host-ultrst_oidc_session='))!.split(';')[0]!;
    const issuerPair=setCookies.find(s=>s.startsWith('__Host-ultrst_oidc_issuer='))!.split(';')[0]!;
    expect(issuerPair).toBeTruthy();

    // Pinned issuer luth-b is hit FIRST on /session and /google/connect (never touching down luth-a)
    seen.length=0;
    const sessionReq=new Request(base+'/session',{headers:{cookie:sessionPair+'; '+issuerPair}});
    const sessionRes=(await createCanonicalApplicationOAuthBff(sessionReq,{},'aiko',skipoConfig).handle(sessionReq))!;
    expect(sessionRes.status).toBe(200);
    expect(seen).toEqual([luthB+'/api/app-session/v1/inspect']);

    const driveReq=new Request(origin+'/api/auth/storage/invoke',{
      method:'POST',headers:{cookie:sessionPair+'; '+issuerPair},
    });
    const drive=await createCanonicalApplicationOAuthBff(driveReq,{},'aiko',skipoConfig)
      .createGoogleDriveAuthorizationRequest(driveReq,{returnTo:origin+'/workspaces'});
    expect(drive.authorizationUrl).toContain(luthB);

    // If pinned luth-b goes down and healthy fallback luth-a returns 401 (issuer affinity mismatch), /session returns 401 (not 503 loop)
    luthADown=false;
    seen.length=0;
    const sessionFallbackReq=new Request(base+'/session',{headers:{cookie:sessionPair+'; '+issuerPair}});
    const sessionFallbackRes=(await createCanonicalApplicationOAuthBff(sessionFallbackReq,{},'aiko',skipoConfig).handle(sessionFallbackReq))!;
    expect(seen).toEqual([luthB+'/api/app-session/v1/inspect',luthA+'/api/app-session/v1/inspect']);
    expect(sessionFallbackRes.status).toBe(401);
  });

  it('never fails over on 401 invalid email credentials in email/sign-in',async()=>{
    const luthA='https://luth-a.example.test';
    const luthB='https://luth-b.example.test';
    const skipoConfig={authentication:{luthUrls:[luthA,luthB]}};
    const seenOrigins:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(input:string)=>{
      const u=new URL(String(input));
      seenOrigins.push(u.origin);
      if(u.pathname==='/api/auth/oauth2/register'){
        return Response.json({
          client_id:'email-client',token_endpoint_auth_method:'none',
          redirect_uris:[base+'/callback'],
        },{status:201});
      }
      if(u.pathname==='/api/auth/oauth2/authorize'){
        const signedUrl=new URL(u.origin+'/');
        signedUrl.searchParams.set('sig','sig1');
        for(const [k,v] of u.searchParams){
          signedUrl.searchParams.append('ba_param',k);
          signedUrl.searchParams.set(k,v);
        }
        return new Response(null,{status:302,headers:{location:signedUrl.href}});
      }
      if(u.pathname==='/api/auth/sign-in/email'){
        return Response.json({error:'invalid_credentials'},{status:401});
      }
      throw new Error('unexpected '+u.href);
    }));
    const req=new Request(base+'/email/sign-in',{
      method:'POST',headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({email:'person@example.test',password:'wrong'}),
    });
    const res=(await createCanonicalApplicationOAuthBff(req,{},'aiko',skipoConfig).handle(req))!;
    expect(res.status).toBe(401);
    expect(new Set(seenOrigins)).toEqual(new Set([luthA]));
  });

});
