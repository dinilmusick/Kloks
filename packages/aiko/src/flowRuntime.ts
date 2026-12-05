import {AikoFlowStore} from './flowStore.js';
import {executeAikoFlow,type AikoFlowExecutionOptions} from './executor.js';
import type {AikoFlowEndpointDescriptor,AikoFlowExecutionEvent,AikoFlowExecutionResult,AikoFlow,AikoFlowNodeDefinition} from './flowTypes.js';
import type {SmallScriptExecutor} from './smallScript.js';
export interface AikoFlowRuntimeOptions{workspaceId:string;workspaceService:any;endpoints?:AikoFlowEndpointDescriptor[];nodes?:AikoFlowNodeDefinition[];onEvent?:(event:AikoFlowExecutionEvent)=>void;scriptExecutor?:SmallScriptExecutor;invokeAgent?:(agentId:string,input:unknown)=>Promise<unknown>}
export class AikoFlowRuntime{
 readonly flowStore:AikoFlowStore;private endpoints=new Map<string,AikoFlowEndpointDescriptor>();private nodes:AikoFlowNodeDefinition[]=[];
 constructor(private readonly options:AikoFlowRuntimeOptions){this.flowStore=new AikoFlowStore(options.workspaceService);this.setEndpoints(options.endpoints??[],options.nodes??[])}
 setEndpoints(endpoints:AikoFlowEndpointDescriptor[],nodes:AikoFlowNodeDefinition[]=[]){this.endpoints=new Map(endpoints.map(e=>[e.id,e]));this.nodes=nodes}
 getNodeDefinitions(){return this.nodes}
 getEndpoints(){return[...this.endpoints.values()]}
 async listFlows(){return this.flowStore.list(this.options.workspaceId)}
 async getFlow(flowId:string){return this.flowStore.get(this.options.workspaceId,flowId)}
 async saveFlow(flow:AikoFlow){return this.flowStore.save(this.options.workspaceId,flow)}
 async deleteFlow(flowId:string){return this.flowStore.delete(this.options.workspaceId,flowId)}
 async executeFlow(flowId:string,input?:unknown,options:{signal?:AbortSignal}={}):Promise<AikoFlowExecutionResult>{const flow=await this.getFlow(flowId);if(!flow)throw new Error(`Aiko flow '${flowId}' not found.`);const execOptions:AikoFlowExecutionOptions={scriptExecutor:this.options.scriptExecutor,signal:options.signal,invokeAgent:this.options.invokeAgent};return executeAikoFlow(flow,this.endpoints,this.options.onEvent,input,execOptions)}
}
