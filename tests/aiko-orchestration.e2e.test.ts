import { describe, expect, it } from 'vitest';
import {
  AikoRuntime,
  AikoFlowRuntime,
  executeAikoFlow,
  endpointToNode,
  scanBackendFacadeToNodes,
} from '@ultrst-armada/kloks/aiko';

describe('Aiko Unified Orchestration E2E (public package surface)', () => {
  it('runs Application -> AikoRuntime -> Aiko Flow -> Aiko Agent -> Backend capability -> Aiko Agent -> Flow result', async () => {
    const files = new Map<string, string>();
    const workspaceService = {
      listFiles: async (ws: string, root: string) =>
        [...files.keys()]
          .filter((k) => k.startsWith(`${ws}::${root}/`))
          .map((k) => {
            const p = k.slice(`${ws}::`.length);
            return { path: p, name: p.split('/').at(-1), isFolder: false };
          }),
      readFile: async (ws: string, p: string) => files.get(`${ws}::${p}`) ?? '',
      writeFile: async (ws: string, p: string, value: string) => {
        files.set(`${ws}::${p}`, value);
      },
      deleteFile: async (ws: string, p: string) => ({ success: files.delete(`${ws}::${p}`) }),
    };

    const backendFacade = {
      services: {
        orders: {
          id: 'orders',
          name: 'Orders',
          definition: {
            operations: {
              lookup: {
                id: 'orders.lookup',
                name: 'Lookup Order',
                inputSchema: { type: 'object', properties: { orderId: { type: 'string' } } },
                outputSchema: { type: 'object', properties: { status: { type: 'string' } } },
              },
            },
          },
          execute: async (_op: string, input: any) => ({
            orderId: input.orderId ?? input.fromPlanner?.orderId,
            status: 'shipped',
          }),
        },
      },
    };

    const { endpoints, nodes } = scanBackendFacadeToNodes(backendFacade);
    expect(endpoints).toHaveLength(1);
    expect(nodes[0].type).toBe('host/orders.lookup');
    expect(endpointToNode(endpoints[0]).type).toBe('host/orders.lookup');
    expect(typeof AikoFlowRuntime).toBe('function');
    expect(typeof executeAikoFlow).toBe('function');

    const runtime = new AikoRuntime({
      capabilities: [
        {
          id: 'planner',
          name: 'Planner',
          sourceKind: 'endpoint',
          sourceId: 'planner',
          execute: async (input: any) => ({ orderId: String(input.ticket).toUpperCase() }),
        },
        {
          id: 'responder',
          name: 'Responder',
          sourceKind: 'endpoint',
          sourceId: 'responder',
          execute: async (input: any) => ({
            message: `Order ${input.order?.orderId} is ${input.order?.status}`,
          }),
        },
      ],
      resolver: { resolve: () => ({ spec: { reasoning: 9 } }) },
      keys: {
        listKeys: async () => [],
        getActiveKey: async () => null,
        rotateKey: async () => null,
        syncFromAikoEngine: async () => ({ synced: 0 }),
      },
      orchestration: {
        workspaceId: 'app-ws',
        workspaceService,
        endpoints,
        nodes,
      },
    });

    await runtime.saveFlow({
      id: 'e2e-order-flow',
      name: 'E2E Order Flow',
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [
        { id: 'plan', type: 'aiko/agent', position: { x: 0, y: 0 }, data: { agentId: 'aiko-endpoint-planner' } },
        { id: 'lookup', type: 'host/orders.lookup', position: { x: 1, y: 0 }, data: {} },
        { id: 'respond', type: 'aiko/agent', position: { x: 2, y: 0 }, data: { agentId: 'aiko-endpoint-responder' } },
      ],
      edges: [
        { id: 'e1', source: 'plan', target: 'lookup', targetHandle: 'fromPlanner' },
        { id: 'e2', source: 'lookup', target: 'respond', targetHandle: 'order' },
      ],
    });

    const result = await runtime.executeFlow('e2e-order-flow', { ticket: 'ord-42' });
    expect(result.success).toBe(true);
    expect(result.output).toEqual({ message: 'Order ORD-42 is shipped' });
  });

  it('rejects removed @ultrst-armada/kloks/fod public package export', async () => {
    const fodSpecifier = '@ultrst-armada/kloks/fod';
    await expect(import(fodSpecifier)).rejects.toThrow();
  });
});
