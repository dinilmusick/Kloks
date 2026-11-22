import {describe,expect,it,vi} from 'vitest';
import {createApplicationUniversalInitializationClient} from './applicationInitialization.js';
describe('browser-only same-origin application initialization',()=>{
  it('discovers fixed app and verifies protected principal without bearer',async()=>{
    const send=vi.fn(async(path:string,init?:RequestInit)=>{
      expect(init?.credentials).toBe('same-origin');
      expect(init?.redirect).toBe('manual');
      expect(init?.headers).not.toHaveProperty('authorization');
      if(path.includes('discovery'))
        return Response.json({application:{appId:'aiko'},
          issuer:'https://luth.example.test/api/auth'});
      return Response.json({application:{appId:'aiko'},principal:{userId:'person-1'}});
    }) as unknown as typeof fetch;
    const client=createApplicationUniversalInitializationClient({appId:'aiko'},send);
    expect((await client.discover()).application.appId).toBe('aiko');
    expect((await client.configuration()).principal.userId).toBe('person-1');
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('fails closed on wrong app identity or unauthenticated configuration',async()=>{
    const wrong=vi.fn(async()=>Response.json({application:{appId:'srkl'},
      issuer:'https://luth.example.test/api/auth'})) as unknown as typeof fetch;
    const client=createApplicationUniversalInitializationClient({appId:'aiko'},wrong);
    await expect(client.discover()).rejects.toThrow('APP_IDENTITY_UNVERIFIED');
    const denied=vi.fn(async()=>Response.json({error:'AUTHENTICATION_REQUIRED'},{status:401}))
      as unknown as typeof fetch;
    await expect(createApplicationUniversalInitializationClient({appId:'aiko'},denied)
      .configuration()).rejects.toMatchObject({code:'AUTHENTICATION_REQUIRED'});
  });
  it('invalidates in-flight calls',async()=>{
    let release:((value:Response)=>void)|undefined;
    const send=vi.fn(()=>new Promise<Response>(resolve=>{release=resolve;})) as typeof fetch;
    const client=createApplicationUniversalInitializationClient({appId:'aiko'},send);
    const pending=client.discover();
    client.invalidate();
    release?.(Response.json({application:{appId:'aiko'},
      issuer:'https://luth.example.test/api/auth'}));
    await expect(pending).rejects.toMatchObject({code:'STALE_APPLICATION_CONFIGURATION'});
  });
});