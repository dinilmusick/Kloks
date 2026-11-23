/** Same-origin initialization client; never accepts an OAuth bearer from browser code. */
export interface ApplicationInitializationClient {
  discover():Promise<{application:{appId:string};issuer:string}>;
  configuration():Promise<{application:{appId:string};principal:{userId:string}}>;
  invalidate():void;
}
export function createApplicationUniversalInitializationClient(
  app:{appId:string},
  send:typeof fetch=fetch,
):ApplicationInitializationClient {
  if(!app||typeof app.appId!=='string'||
     !/^[a-z0-9][a-z0-9_-]{0,119}$/.test(app.appId))
    throw new Error('INVALID_APPLICATION_ID');
  let generation=0;
  async function get(path:string):Promise<Record<string,unknown>> {
    const current=generation;
    const response=await send(path,{
      method:'GET',credentials:'same-origin',cache:'no-store',redirect:'manual',
      headers:{accept:'application/json'},
    });
    if(current!==generation)throw Object.assign(new Error('STALE_APPLICATION_CONFIGURATION'),
      {code:'STALE_APPLICATION_CONFIGURATION'});
    if(response.status===401)throw Object.assign(new Error('AUTHENTICATION_REQUIRED'),
      {code:'AUTHENTICATION_REQUIRED'});
    if(!response.ok)throw Object.assign(new Error('APPLICATION_CONFIGURATION_UNAVAILABLE'),
      {code:'APPLICATION_CONFIGURATION_UNAVAILABLE'});
    const body=await response.json() as Record<string,unknown>;
    if(!body||typeof body!=='object'||Array.isArray(body))
      throw new Error('INVALID_APPLICATION_CONFIGURATION');
    return body;
  }
  return {
    async discover(){
      const body=await get('/api/auth/oidc/discovery');
      const application=body.application as {appId?:unknown}|undefined;
      const issuer=body.issuer;
      if(application?.appId!==app.appId||typeof issuer!=='string'||
         !issuer.startsWith('https://')||
         !issuer.endsWith('/api/auth'))
        throw Object.assign(new Error('APP_IDENTITY_UNVERIFIED'),
          {code:'APP_IDENTITY_UNVERIFIED'});
      return {application:{appId:app.appId},issuer};
    },
    async configuration(){
      const body=await get('/api/initialization/config');
      const application=body.application as {appId?:unknown}|undefined;
      const principal=body.principal as {userId?:unknown}|undefined;
      if(application?.appId!==app.appId||typeof principal?.userId!=='string'||
        !principal.userId)
        throw Object.assign(new Error('APP_IDENTITY_UNVERIFIED'),
          {code:'APP_IDENTITY_UNVERIFIED'});
      return {application:{appId:app.appId},principal:{userId:principal.userId}};
    },
    invalidate(){generation++;}
  };
}
