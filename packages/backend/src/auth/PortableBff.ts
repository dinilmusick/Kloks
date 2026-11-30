import type { OAuthBffSession } from './OidcBff.js';
import { configureLuthHydratedSystemDatabase } from '../core/unifiedDb.js';
import {
  portableAuthConfiguration, randomBase64, challengeOf, encodeFlow, decodeFlow,
  cookieName, cookie, getCookie, localReturnTo, json, type PortableAuthEnvironment,
} from './PortableBffHttp.js';

function applyLuthSystemDatabase(env: PortableAuthEnvironment, raw: unknown): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const record = raw as { primary?: unknown; fallbacks?: unknown };
  const primary = typeof record.primary === 'string' && /^postgres(?:ql)?:\/\//i.test(record.primary.trim())
    ? record.primary.trim()
    : '';
  if (!primary) return;
  const fallbacks = Array.isArray(record.fallbacks)
    ? record.fallbacks
        .filter((item): item is string => typeof item === 'string' && /^postgres(?:ql)?:\/\//i.test(item.trim()))
        .map(item => item.trim())
    : [];
  if (!env.SYSTEM_DATABASE_URL) env.SYSTEM_DATABASE_URL = primary;
  if (!env.SYSTEM_DATABASE_URL_2 && fallbacks[0]) env.SYSTEM_DATABASE_URL_2 = fallbacks[0];
  if (!env.SYSTEM_DATABASE_URL_3 && fallbacks[1]) env.SYSTEM_DATABASE_URL_3 = fallbacks[1];
  configureLuthHydratedSystemDatabase({ primary, fallbacks });
}

type Flow={state:string;verifier:string;clientId:string;issuer:string;returnTo:string;at:number};
type TokenResponse={access_token?:unknown;refresh_token?:unknown;expires_in?:unknown};
const tokenPattern=/^[\w.~+\/-]{24,2048}$/;
function constantEqual(a:string,b:string):boolean {
  if(a.length!==b.length)return false;
  let diff=0;for(let i=0;i<a.length;i++)diff|=a.charCodeAt(i)^b.charCodeAt(i);
  return diff===0;
}
async function providerResponse(input:string,init:RequestInit):Promise<Response>{
  const response=await fetch(input,{...init,redirect:'manual',cache:'no-store'});
  if(response.status>=300&&response.status<400)throw new Error('OAUTH_PROVIDER_REDIRECT');
  return response;
}
/** App-origin OAuth 2.1 BFF: no app DB, app signing key, browser bearer,
 * resident server, origin allowlist or alternative identity provider. */
export function createPortableApplicationOAuthBff(
  request:Request,env:PortableAuthEnvironment,appId:string,skipoConfig?:unknown,
){
  const config=portableAuthConfiguration(request,env,appId,skipoConfig);
  async function registerClient():Promise<string> {
    // Only the canonical owner-verified app/client mapping may claim appId.
    // Public dynamic client names are never proof of application identity.
    const endpoint=new URL('/api/app-session/v1/client',config.issuerOrigin);
    endpoint.searchParams.set('appId',config.appId);
    endpoint.searchParams.set('origin',config.appOrigin);
    const response=await providerResponse(endpoint.href,{method:'GET'});
    if(response.status===404){
      // New applications must not need a preapproved hostname or administrator
      // registration row. The issuer's official anonymous Dynamic Client
      // Registration issues a public client bound to this exact callback.
      // An untrusted client_name is display-only, never an identity claim.
      const registration=await providerResponse(config.issuer+'/oauth2/register',{
        method:'POST',
        headers:{'content-type':'application/json','accept':'application/json'},
        body:JSON.stringify({
          client_name:config.appId,
          redirect_uris:[config.redirectUri],
          token_endpoint_auth_method:'none',
          grant_types:['authorization_code','refresh_token'],
          response_types:['code'],
          scope:'openid profile email offline_access',
        }),
      });
      if(registration.status!==201 && registration.status!==200)
        throw new Error('LUTH_PUBLIC_CLIENT_REGISTRATION_UNAVAILABLE');
      const created=await registration.json() as Record<string,unknown>;
      if(typeof created.client_id!=='string' ||
         created.client_id.length<5 ||created.client_id.length>256 ||
         created.token_endpoint_auth_method!=='none' ||
         !Array.isArray(created.redirect_uris) ||
         created.redirect_uris.length!==1 ||
         created.redirect_uris[0]!==config.redirectUri ||
         (created.grant_types!==undefined&&
           (!Array.isArray(created.grant_types)||
             !created.grant_types.includes('authorization_code'))))
        throw new Error('LUTH_PUBLIC_CLIENT_REGISTRATION_INVALID');
      return created.client_id;
    }
    if(!response.ok)throw new Error('LUTH_CANONICAL_REGISTRATION_UNAVAILABLE');
    const data=await response.json() as Record<string,unknown>;
    if(data.appId!==config.appId ||
       data.redirectUri!==config.redirectUri ||
       typeof data.clientId!=='string' ||
       data.clientId.length<5 || data.clientId.length>256)
      throw new Error('LUTH_CANONICAL_CLIENT_INVALID');
    return data.clientId;
  }
  async function start(current:Request):Promise<Response> {
    if(current.method!=='GET')return json({error:'METHOD_NOT_ALLOWED'},405);
    const url=new URL(current.url);
    const methods=url.searchParams.getAll('method');
    if(methods.length>1||(methods[0]&&!['google','email'].includes(methods[0])))
      return json({error:'INVALID_METHOD'},400);
    const clientId=await registerClient();
    const state=randomBase64(),verifier=randomBase64();
    const flow:Flow={state,verifier,clientId,issuer:config.issuer,
      returnTo:localReturnTo(url.searchParams.get('next')),at:Date.now()};
    const destination=new URL(config.issuer+'/oauth2/authorize');
    for(const [key,value] of Object.entries({
      response_type:'code',client_id:clientId,redirect_uri:config.redirectUri,
      scope:'openid profile email offline_access',state,
      code_challenge:await challengeOf(verifier),code_challenge_method:'S256',
      login_method:methods[0]||'email',prompt:'login',
    }))destination.searchParams.set(key,value);
    return new Response(null,{status:303,headers:{location:destination.href,
      'set-cookie':cookie(config,'flow',encodeFlow(flow),600),
      'cache-control':'no-store','referrer-policy':'no-referrer'}});
  }
  /**
   * First-party credential handoff, using precisely the same public OAuth
   * authorization and PKCE callback as Google. Better Auth owns validation;
   * application code does not create credentials, tokens, or shadow sessions.
   */
  async function emailCredentials(
    current:Request,operation:'sign-in'|'sign-up',
  ):Promise<Response> {
    if(current.method!=='POST')return json({error:'METHOD_NOT_ALLOWED'},405);
    if(current.headers.get('origin')!==config.appOrigin||
       current.headers.get('sec-fetch-site')==='cross-site'||
       !/^application\/json(?:\s*;|$)/i.test(current.headers.get('content-type')||''))
      return json({error:'ORIGIN_DENIED'},403);
    if(Number(current.headers.get('content-length')||0)>4096)
      return json({error:'INVALID_CREDENTIALS_REQUEST'},400);
    let fields:Record<string,unknown>;
    try {
      const raw=await current.text();
      if(raw.length>4096)throw Error('PAYLOAD_TOO_LARGE');
      const parsed=JSON.parse(raw) as unknown;
      if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))
        throw Error('INVALID_EMAIL_PAYLOAD');
      fields=parsed as Record<string,unknown>;
    }catch{return json({error:'INVALID_CREDENTIALS_REQUEST'},400);}
    const {email,password,name}=fields;
    if(typeof email!=='string'||email.length>254||
       !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||
       typeof password!=='string'||!password||password.length>1024||
       (operation==='sign-up'&&(typeof name!=='string'||!name.trim()||name.length>120)))
      return json({error:'INVALID_CREDENTIALS_REQUEST'},400);
    const next=typeof fields.next==='string'?fields.next:'/';
    if(next.length>2048||localReturnTo(next)!==next)
      return json({error:'INVALID_AUTH_RETURN_PATH'},400);

    const generated=await start(new Request(
      config.appOrigin+'/api/auth/oidc/start?method=email&next='+encodeURIComponent(next),
    ));
    const authorization=generated.headers.get('location');
    const flowCookie=generated.headers.get('set-cookie')?.split(';')[0];
    if(generated.status!==303||!authorization||!flowCookie)
      return json({error:'OAUTH_EMAIL_FLOW_UNAVAILABLE'},503);
    const flowUrl=new URL(authorization);
    const expectedClientId=flowUrl.searchParams.get('client_id');
    if(flowUrl.origin!==config.issuerOrigin||!expectedClientId)
      return json({error:'OAUTH_EMAIL_FLOW_UNAVAILABLE'},503);
    try {
      const login=await fetch(authorization,{
        method:'GET',cache:'no-store',credentials:'omit',redirect:'manual',
      });
      const redirect=login.headers.get('location');
      if(login.status<300||login.status>=400||!redirect)
        return json({error:'OAUTH_EMAIL_FLOW_UNAVAILABLE'},503);
      const signedPage=new URL(redirect,config.issuer);
      if(signedPage.origin!==config.issuerOrigin||signedPage.pathname!=='/'||
         signedPage.searchParams.getAll('sig').length!==1||
         !signedPage.searchParams.getAll('ba_param').includes('client_id'))
        return json({error:'OAUTH_EMAIL_QUERY_INVALID'},502);
      const signedNames=new Set(['sig','ba_param',
        ...signedPage.searchParams.getAll('ba_param')]);
      const signedQuery=new URLSearchParams(
        [...signedPage.searchParams].filter(([key])=>signedNames.has(key)),
      ).toString();
      const signed=new URLSearchParams(signedQuery);
      if(signedQuery.length>8192||
         signed.get('client_id')!==expectedClientId||
         signed.get('redirect_uri')!==config.redirectUri||
         signed.get('login_method')!=='email')
        return json({error:'OAUTH_EMAIL_QUERY_INVALID'},502);
      const credentials=operation==='sign-up'
        ?{email,password,name,oauth_query:signedQuery}
        :{email,password,oauth_query:signedQuery};
      const result=await fetch(config.issuer+'/'+operation+'/email',{
        method:'POST',cache:'no-store',credentials:'omit',redirect:'manual',
        headers:{'content-type':'application/json'},
        body:JSON.stringify(credentials),
      });
      if([400,401,403].includes(result.status))
        return json({error:operation==='sign-up'?
          'ACCOUNT_CREATION_REJECTED':'INVALID_EMAIL_CREDENTIALS'},401);
      if(!result.ok && (result.status<300||result.status>=400))
        return json({error:'LUTH_EMAIL_AUTH_UNAVAILABLE'},503);
      let location=result.headers.get('location');
      if(!location && result.ok){
        const body=await result.json() as {url?:unknown};
        if(typeof body.url==='string')location=body.url;
      }
      if(!location)return json({error:'OAUTH_EMAIL_CONTINUATION_UNAVAILABLE'},502);
      const target=new URL(location,config.issuerOrigin);
      if(target.origin!==config.appOrigin||
         target.pathname!==new URL(config.redirectUri).pathname)
        return json({error:'OAUTH_INTERACTIVE_CONSENT_REQUIRED'},409);
      const completed=await callback(new Request(target.href,{
        headers:{cookie:flowCookie},
      }));
      const cookies=completed.headers.getSetCookie();
      const sessionCookie=cookies.find(value=>
        value.startsWith(cookieName(config,'session')+'='));
      if(completed.status!==303||!sessionCookie)
        return json({error:'OAUTH_EMAIL_CALLBACK_REJECTED'},502);
      const response=json({success:true});
      response.headers.append('set-cookie',sessionCookie);
      const clearFlow=cookies.find(value=>
        value.startsWith(cookieName(config,'flow')+'='));
      if(clearFlow)response.headers.append('set-cookie',clearFlow);
      return response;
    }catch{return json({error:'OAUTH_EMAIL_FLOW_UNAVAILABLE'},503);}
  }

  async function callback(current:Request):Promise<Response>{
    if(current.method!=='GET')return json({error:'METHOD_NOT_ALLOWED'},405);
    const url=new URL(current.url);
    const expected=getCookie(current,cookieName(config,'flow'));
    const flow=expected?decodeFlow(expected) as Flow|null:null;
    const state=url.searchParams.get('state')||'';
    const code=url.searchParams.get('code')||'';
    if(!flow||!constantEqual(flow.state,state)||
       url.searchParams.getAll('state').length!==1||
       url.searchParams.getAll('code').length!==1||
       url.searchParams.getAll('iss').length!==1||
       url.searchParams.get('iss')!==config.issuer||
       !tokenPattern.test(flow.verifier)||!tokenPattern.test(state)||
       !/^[A-Za-z0-9._~-]{16,2048}$/.test(code)||
       typeof flow.clientId!=='string'||flow.clientId.length<5||
       flow.issuer!==config.issuer||typeof flow.at!=='number'||
       Date.now()-flow.at>600_000||flow.at>Date.now()+30_000||
       url.searchParams.has('error'))return json({error:'OAUTH_CALLBACK_REJECTED'},400);
    const exchange=await providerResponse(config.issuer+'/oauth2/token',{
      method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({grant_type:'authorization_code',code,
        redirect_uri:config.redirectUri,code_verifier:flow.verifier,client_id:flow.clientId}),
    });
    if(!exchange.ok)return json({error:'OAUTH_CODE_REJECTED'},401);
    const tokens=await exchange.json() as TokenResponse;
    if(typeof tokens.access_token!=='string'||
       !tokenPattern.test(tokens.access_token))return json({error:'OAUTH_TOKEN_INVALID'},401);
    const sealed=await providerResponse(config.issuerOrigin+'/api/app-session/v1/seal',{
      method:'POST',headers:{'content-type':'application/json',
        authorization:'Bearer '+tokens.access_token},
      body:JSON.stringify({origin:config.appOrigin,clientId:flow.clientId,
        ...(typeof tokens.refresh_token==='string'
          ?{refreshToken:tokens.refresh_token}:{})}),
    });
    if(!sealed.ok){
      const err=await sealed.json().catch(()=>null) as {error?:unknown}|null;
      const reason=typeof err?.error==='string'&&/^[A-Z0-9_]{4,90}$/.test(err.error)
        ?err.error:undefined;
      return json({error:'APP_SESSION_SEAL_DENIED',...(reason?{reason}:{})},503);
    }
    const body=await sealed.json() as {envelope?:unknown;expiresAt?:unknown;systemDatabase?:unknown};
    if(typeof body.envelope!=='string'||body.envelope.length>3500||
       !/^s1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/.test(body.envelope))
      return json({error:'APP_SESSION_ENVELOPE_INVALID'},503);
    applyLuthSystemDatabase(env, body.systemDatabase);
    const response=new Response(null,{status:303,
      headers:{location:new URL(localReturnTo(flow.returnTo),config.appOrigin).href,
        'cache-control':'no-store','referrer-policy':'no-referrer'}});
    response.headers.append('set-cookie',cookie(config,'session',body.envelope,7*86400));
    response.headers.append('set-cookie',cookie(config,'flow','',0));
    return response;
  }
  async function inspect(current:Request):
    Promise<{session:OAuthBffSession|null;renewal?:string}> {
    const envelope=getCookie(current,cookieName(config,'session'));
    if(!envelope)return {session:null};
    const response=await providerResponse(config.issuerOrigin+'/api/app-session/v1/inspect',{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({origin:config.appOrigin,envelope}),
    });
    if(response.status===401)return {session:null};
    if(!response.ok)throw new Error('LUTH_APP_SESSION_UNAVAILABLE');
    const value=await response.json() as Record<string,any>;
    if(value.authenticated!==true||typeof value.user?.id!=='string'||
       typeof value.user.email!=='string'||typeof value.session?.id!=='string'||
       typeof value.session.expiresAt!=='string')return {session:null};
    applyLuthSystemDatabase(env, value.systemDatabase);
    const renewal=typeof value.envelope==='string'&&
      /^s1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/.test(value.envelope)&&
      value.envelope.length<=3500?value.envelope:undefined;
    return {session:{authenticated:true,user:value.user,
      session:{id:value.session.id,expiresAt:value.session.expiresAt}},
      ...(renewal?{renewal}:{})};
  }
  async function getSession(current:Request):Promise<OAuthBffSession|null>{
    return (await inspect(current)).session;
  }
  async function session(current:Request):Promise<Response>{
    if(current.method!=='GET')return json({error:'METHOD_NOT_ALLOWED'},405);
    try{
      const result=await inspect(current);
      const response=result.session?json(result.session):json({authenticated:false},401);
      if(result.renewal)response.headers.append('set-cookie',
        cookie(config,'session',result.renewal,7*86400));
      return response;
    }catch{return json({authenticated:false,error:'AUTH_UNAVAILABLE'},503);}
  }
  async function signOut(current:Request):Promise<Response>{
    if(current.method!=='POST'||current.headers.get('origin')!==config.appOrigin||
       current.headers.get('sec-fetch-site')==='cross-site')
      return json({error:'ORIGIN_DENIED'},403);
    const envelope=getCookie(current,cookieName(config,'session'));
    if(envelope){
      const revoked=await providerResponse(config.issuerOrigin+'/api/app-session/v1/revoke',{
        method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({origin:config.appOrigin,envelope}),
      }).catch(()=>null);
      if(!revoked?.ok)return json({error:'APP_SESSION_REVOCATION_UNVERIFIED'},503);
    }
    const response=json({success:true});
    response.headers.append('set-cookie',cookie(config,'session','',0));
    return response;
  }
  async function discovery(current:Request):Promise<Response>{
    if(current.method!=='GET')return json({error:'METHOD_NOT_ALLOWED'},405);
    const response=await providerResponse(config.issuer+'/.well-known/openid-configuration',
      {method:'GET'});
    if(!response.ok)return json({error:'LUTH_DISCOVERY_UNAVAILABLE'},503);
    const metadata=await response.json() as Record<string,unknown>;
    if(metadata.issuer!==config.issuer)return json({error:'UNTRUSTED_ISSUER'},503);
    return json({application:{appId:config.appId},issuer:config.issuer});
  }
  async function createGoogleDriveAuthorizationRequest(
    current:Request,
    input:{returnTo:string},
  ):Promise<{authorizationUrl:string;expiresAt:string;renewal?:string;setCookieHeader?:string}>{
    const returnUrl=new URL(input.returnTo);
    if(returnUrl.origin!==config.appOrigin||returnUrl.username||returnUrl.password||returnUrl.hash)
      throw new Error('INVALID_RETURN_TO');
    const envelope=getCookie(current,cookieName(config,'session'));
    const authorization=current.headers.get('authorization')?.trim()||'';
    let response:Response;
    if(envelope){
      response=await providerResponse(config.issuerOrigin+'/api/storage/connections/google/connect',{
        method:'POST',
        headers:{'content-type':'application/json'},
        body:JSON.stringify({origin:config.appOrigin,envelope,returnTo:returnUrl.toString()}),
      });
    }else if(/^Bearer\s+[\w.~+\/-]{24,2048}$/i.test(authorization)){
      response=await providerResponse(config.issuerOrigin+'/api/storage/connections/google/connect',{
        method:'POST',
        headers:{'content-type':'application/json',authorization},
        body:JSON.stringify({returnTo:returnUrl.toString()}),
      });
    }else{
      throw new Error('AUTHENTICATION_REQUIRED');
    }
    if(!response.ok){
      const err=await response.json().catch(()=>null) as {error?:unknown}|null;
      throw new Error(typeof err?.error==='string'?err.error:'LUTH_GOOGLE_DRIVE_CONNECT_FAILED');
    }
    const value=await response.json() as Record<string,unknown>;
    if(value.success!==true||typeof value.authorizationUrl!=='string'||typeof value.expiresAt!=='string')
      throw new Error('LUTH_GOOGLE_DRIVE_CONNECT_INVALID');
    const startUrl=new URL(value.authorizationUrl);
    if(startUrl.origin!==config.issuerOrigin||
       startUrl.pathname!=='/api/storage/connections/google/start'||
       !startUrl.searchParams.get('state'))
      throw new Error('LUTH_GOOGLE_DRIVE_START_URL_INVALID');
    const renewal=typeof value.envelope==='string'&&
      /^s1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/.test(value.envelope)&&
      value.envelope.length<=3500?value.envelope:undefined;
    return {
      authorizationUrl:startUrl.toString(),
      expiresAt:value.expiresAt,
      ...(renewal?{renewal,setCookieHeader:cookie(config,'session',renewal,7*86400)}:{}),
    };
  }
  async function handle(current:Request):Promise<Response|null>{
    const currentUrl=new URL(current.url);
    if(currentUrl.origin!==config.appOrigin)
      return json({error:'APPLICATION_ORIGIN_MISMATCH'},403);
    const path=currentUrl.pathname;
    if(path==='/api/auth/oidc/start')return start(current);
    if(path==='/api/auth/oidc/email/sign-in')return emailCredentials(current,'sign-in');
    if(path==='/api/auth/oidc/email/sign-up')return emailCredentials(current,'sign-up');
    if(path==='/api/auth/oidc/callback')return callback(current);
    if(path==='/api/auth/oidc/session')return session(current);
    if(path==='/api/auth/oidc/logout')return signOut(current);
    if(path==='/api/auth/oidc/discovery')return discovery(current);
    if(path==='/api/initialization/config'){
      const identity=await getSession(current);
      return identity?json({application:{appId:config.appId},
        principal:{userId:identity.user.id}}):
        json({error:'AUTHENTICATION_REQUIRED'},401);
    }
    return null;
  }
  return {start,emailCredentials,callback,getSession,session,signOut,createGoogleDriveAuthorizationRequest,handle};
}
