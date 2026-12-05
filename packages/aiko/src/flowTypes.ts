export type AikoFlowPortDirection = 'input' | 'output';
export type AikoFlowNodeCategory = 'host-app' | 'gutts' | 'flow' | 'system' | 'ai';

export interface AikoFlowPort {
  id: string;
  name: string;
  direction: AikoFlowPortDirection;
  dataType: string;
  required?: boolean;
  description?: string;
  schema?: Record<string, unknown>;
}

export interface AikoFlowNodeDefinition {
  type: string;
  label: string;
  description: string;
  category: AikoFlowNodeCategory;
  group: string;
  inputs: AikoFlowPort[];
  outputs: AikoFlowPort[];
  metadata?: Record<string, unknown>;
}

export interface AikoFlowEndpointDescriptor {
  id: string;
  serviceId: string;
  serviceName: string;
  operationId: string;
  operationName: string;
  description?: string;
  runtime?: string;
  deployment?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  invoke: (input: unknown) => Promise<unknown>;
}

export interface AikoFlowNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: Record<string, unknown>;
}

export interface AikoFlowEdge {
  id: string;
  source: string;
  sourceHandle?: string;
  target: string;
  targetHandle?: string;
}

export interface AikoFlow {
  id: string;
  name: string;
  description?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  nodes: AikoFlowNode[];
  edges: AikoFlowEdge[];
  viewport?: { x: number; y: number; zoom: number };
  metadata?: Record<string, unknown>;
}

export interface AikoFlowExecutionEvent {
  type: 'flow-started' | 'node-started' | 'node-completed' | 'node-failed' | 'flow-completed';
  timestamp: number;
  flowId: string;
  nodeId?: string;
  code?: string;
  data?: unknown;
}

export interface AikoFlowExecutionResult {
  success: boolean;
  flowId: string;
  output: unknown;
  outputs: Record<string, unknown>;
  errors: Array<{ nodeId?: string; message: string; code?: string }>;
  events: AikoFlowExecutionEvent[];
}
