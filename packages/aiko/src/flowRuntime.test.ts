import {describe,expect,it} from 'vitest';
import {AikoRuntime} from './runtime.js';

function workspace(){const files=new Map<string,string>();return{listFiles:async(_id:string,root:string)=>[...files.keys()].filter(p=>p.startsWith(root+'/')).map(path=>({path,name:path.split('/').at(-1),isFolder:false})),readFile:async(_id:string,path:string)=>files.get(path)??'',writeFile:async(_id:string,path:string,value:string)=>{files.set(path,value)},deleteFile:async(_id:string,path:string)=>({success:files.delete(path)})}}

describe('Aiko orchestration',()=>{
 it('executes a flow containing an Aiko agent node and a tool endpoint',async()=>{
  const ws=workspace();
  const runtime=new AikoRuntime({
   capabilities:[{id:'tool.echo',name:'Echo',sourceKind:'endpoint',sourceId:'echo',execute:async(input)=>({echo:input})}],
   resolver:{resolve:()=>({spec:{provider:'test'}})},
   keys:{listKeys:async()=>[],getActiveKey:async()=>null,rotateKey:async()=>null,syncFromAikoEngine:async()=>({synced:0})},
   orchestration:{workspaceId:'w',workspaceService:ws,endpoints:[{id:'echo',serviceId:'test',serviceName:'Test',operationId:'echo',operationName:'Echo',invoke:async input=>({echo:input})}]}
  });
  const agent=await runtime.createCustomAgent('Agent',['tool.echo']);
  await runtime.saveFlow({id:'flow-1',name:'Agent flow',version:1,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),nodes:[
   {id:'agent',type:'aiko/agent',position:{x:0,y:0},data:{agentId:agent.id}},
   {id:'echo',type:'host/echo',position:{x:1,y:0},data:{}}
  ],edges:[{id:'e1',source:'agent',target:'echo'}]});
  const result=await runtime.executeFlow('flow-1',{value:42});
  expect(result.success).toBe(true);
  expect(result.output).toEqual({echo:{toolId:'tool.echo',input:{value:42}}});
  expect(result.events.map(e=>e.type)).toEqual(['flow-started','node-started','node-completed','node-started','node-completed','flow-completed']);
 });
});
