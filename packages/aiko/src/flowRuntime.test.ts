import { describe, expect, it } from 'vitest';
import { AikoRuntime } from './runtime.js';
import { createNodeQuickJsSmallScriptExecutor } from '../dist/quickjs-node.js';
import { createWorkerQuickJsSmallScriptExecutor } from './quickjs-worker.js';
import { DEFAULT_SMALL_SCRIPT_LIMITS, executeSmallScript } from './smallScript.js';

function createWorkspace() {
  const files = new Map<string, string>();
  const key = (ws: string, p: string) => `${ws}::${p}`;
  return {
    files,
    listFiles: async (ws: string, root: string) =>
      [...files.keys()]
        .filter((k) => k.startsWith(`${ws}::${root}/`))
        .map((k) => {
          const p = k.slice(`${ws}::`.length);
          return { path: p, name: p.split('/').at(-1), isFolder: false };
        }),
    readFile: async (ws: string, p: string) => {
      const value = files.get(key(ws, p));
      if (value === undefined) throw new Error('ENOENT');
      return value;
    },
    writeFile: async (ws: string, p: string, value: string) => {
      files.set(key(ws, p), value);
    },
    deleteFile: async (ws: string, p: string) => ({ success: files.delete(key(ws, p)) }),
  };
}

describe('Aiko orchestration (Phase 3: agent orchestration)', () => {
  it('executes flow -> input -> Aiko agent -> endpoint/tool -> second Aiko agent', async () => {
    const ws = createWorkspace();
    const runtime = new AikoRuntime({
      capabilities: [
        {
          id: 'cap.prepare',
          name: 'Prepare',
          sourceKind: 'endpoint',
          sourceId: 'prepare',
          execute: async (input: any) => ({ prepared: Number(input.seed) * 2 }),
        },
        {
          id: 'cap.summarize',
          name: 'Summarize',
          sourceKind: 'endpoint',
          sourceId: 'summarize',
          execute: async (input: any) => ({ summary: `total=${input.fromEndpoint?.doubled}` }),
        },
      ],
      resolver: { resolve: () => ({ spec: { reasoning: 8 } }) },
      keys: {
        listKeys: async () => [],
        getActiveKey: async () => null,
        rotateKey: async () => null,
        syncFromAikoEngine: async () => ({ synced: 0 }),
      },
      orchestration: {
        workspaceId: 'ws-1',
        workspaceService: ws,
        endpoints: [
          {
            id: 'double',
            serviceId: 'math',
            serviceName: 'Math',
            operationId: 'double',
            operationName: 'Double',
            invoke: async (input: any) => ({ doubled: Number(input.fromAgent1?.prepared) + 10 }),
          },
        ],
      },
    });

    await runtime.saveFlow({
      id: 'agent-endpoint-agent',
      name: 'Agent Endpoint Agent',
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [
        { id: 'agent1', type: 'aiko/agent', position: { x: 0, y: 0 }, data: { agentId: 'aiko-endpoint-prepare' } },
        { id: 'ep', type: 'host/double', position: { x: 1, y: 0 }, data: {} },
        { id: 'agent2', type: 'aiko/agent', position: { x: 2, y: 0 }, data: { agentId: 'aiko-endpoint-summarize' } },
      ],
      edges: [
        { id: 'e1', source: 'agent1', target: 'ep', targetHandle: 'fromAgent1' },
        { id: 'e2', source: 'ep', target: 'agent2', targetHandle: 'fromEndpoint' },
      ],
    });

    const result = await runtime.executeFlow('agent-endpoint-agent', { seed: 5 });
    expect(result.success).toBe(true);
    expect(result.output).toEqual({ summary: 'total=20' });
    expect(result.events.map((e) => e.type)).toEqual([
      'flow-started',
      'node-started',
      'node-completed',
      'node-started',
      'node-completed',
      'node-started',
      'node-completed',
      'flow-completed',
    ]);
  });

  it('supports natural-language agent invocation inside a flow', async () => {
    const ws = createWorkspace();
    const runtime = new AikoRuntime({
      capabilities: [
        {
          id: 'cap.nl',
          name: 'NL',
          sourceKind: 'endpoint',
          sourceId: 'nl',
          execute: async (input: any) => ({ parsed: input }),
        },
      ],
      resolver: { resolve: () => ({ spec: {} }) },
      resolveNaturalLanguage: async (_agent, prompt) => ({ interpreted: prompt.toUpperCase() }),
      keys: {
        listKeys: async () => [],
        getActiveKey: async () => null,
        rotateKey: async () => null,
        syncFromAikoEngine: async () => ({ synced: 0 }),
      },
      orchestration: { workspaceId: 'ws-nl', workspaceService: ws },
    });

    await runtime.saveFlow({
      id: 'nl-flow',
      name: 'NL Flow',
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [
        {
          id: 'nl-node',
          type: 'aiko/agent',
          position: { x: 0, y: 0 },
          data: { agentId: 'aiko-endpoint-nl', prompt: 'run report' },
        },
      ],
      edges: [],
    });

    const result = await runtime.executeFlow('nl-flow');
    expect(result.success).toBe(true);
    expect(result.output).toEqual({ parsed: { interpreted: 'RUN REPORT' } });
  });

  it('revalidates agent capability authorization at execution time and fails closed when revoked', async () => {
    const ws = createWorkspace();
    let permitted = true;
    const runtime = new AikoRuntime({
      capabilities: () =>
        permitted
          ? [{ id: 'cap.guarded', name: 'Guarded', sourceKind: 'endpoint', sourceId: 'guarded', execute: async () => 'ok' }]
          : [],
      resolver: { resolve: () => ({ spec: {} }) },
      keys: {
        listKeys: async () => [],
        getActiveKey: async () => null,
        rotateKey: async () => null,
        syncFromAikoEngine: async () => ({ synced: 0 }),
      },
      orchestration: { workspaceId: 'ws-auth', workspaceService: ws },
    });

    await runtime.saveFlow({
      id: 'revoked-flow',
      name: 'Revoked Flow',
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{ id: 'n1', type: 'aiko/agent', position: { x: 0, y: 0 }, data: { agentId: 'aiko-endpoint-guarded' } }],
      edges: [],
    });

    expect((await runtime.executeFlow('revoked-flow')).success).toBe(true);
    permitted = false;
    const revokedResult = await runtime.executeFlow('revoked-flow');
    expect(revokedResult.success).toBe(false);
    expect(revokedResult.errors[0]?.message).toContain('not found');
    expect(revokedResult.events.some((e) => e.type === 'node-failed')).toBe(true);
  });

  it('fails closed on cyclic flow dependencies and abort signals', async () => {
    const ws = createWorkspace();
    const runtime = new AikoRuntime({
      capabilities: [{ id: 'cap.a', name: 'A', sourceKind: 'endpoint', sourceId: 'a', execute: async () => 'ok' }],
      resolver: { resolve: () => ({ spec: {} }) },
      keys: {
        listKeys: async () => [],
        getActiveKey: async () => null,
        rotateKey: async () => null,
        syncFromAikoEngine: async () => ({ synced: 0 }),
      },
      orchestration: { workspaceId: 'ws-fail', workspaceService: ws },
    });

    await runtime.saveFlow({
      id: 'cycle-flow',
      name: 'Cycle Flow',
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [
        { id: 'n1', type: 'aiko/agent', position: { x: 0, y: 0 }, data: { agentId: 'aiko-endpoint-a' } },
        { id: 'n2', type: 'aiko/agent', position: { x: 1, y: 0 }, data: { agentId: 'aiko-endpoint-a' } },
      ],
      edges: [
        { id: 'e1', source: 'n1', target: 'n2' },
        { id: 'e2', source: 'n2', target: 'n1' },
      ],
    });

    const cycleResult = await runtime.executeFlow('cycle-flow');
    expect(cycleResult.success).toBe(false);
    expect(cycleResult.errors[0]?.message).toContain('cycle');

    await runtime.saveFlow({
      id: 'abort-flow',
      name: 'Abort Flow',
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{ id: 'n1', type: 'aiko/agent', position: { x: 0, y: 0 }, data: { agentId: 'aiko-endpoint-a' } }],
      edges: [],
    });

    const controller = new AbortController();
    controller.abort();
    const abortResult = await runtime.executeFlow('abort-flow', {}, { signal: controller.signal });
    expect(abortResult.success).toBe(false);
    expect(abortResult.errors[0]?.code).toBe('CANCELLED');
  });
});

describe('Aiko flow persistence (Phase 4)', () => {
  it('enforces workspace isolation, flowId sanitization, malformed data handling, and deletion', async () => {
    const ws = createWorkspace();
    const makeRuntime = (workspaceId: string) =>
      new AikoRuntime({
        capabilities: [],
        resolver: { resolve: () => ({ spec: {} }) },
        keys: {
          listKeys: async () => [],
          getActiveKey: async () => null,
          rotateKey: async () => null,
          syncFromAikoEngine: async () => ({ synced: 0 }),
        },
        orchestration: { workspaceId, workspaceService: ws },
      });

    const r1 = makeRuntime('ws-alpha');
    const r2 = makeRuntime('ws-beta');

    const saved = await r1.saveFlow({
      id: '../escape/flow-1',
      name: 'Alpha Flow',
      version: 1,
      createdAt: '',
      updatedAt: '',
      nodes: [],
      edges: [],
    });
    expect(saved.createdAt).toBeTruthy();
    expect(saved.updatedAt).toBeTruthy();
    expect([...ws.files.keys()].every((k) => k.startsWith('ws-alpha::AIKO/FLOWS/'))).toBe(true);
    expect([...ws.files.keys()].some((k) => k.includes('FOD'))).toBe(false);

    expect(await r2.listFlows()).toEqual([]);
    expect(await r2.getFlow('../escape/flow-1')).toBeNull();
    expect(await r1.getFlow('..')).toBeNull();
    expect(await r1.getFlow('missing-flow')).toBeNull();

    // Malformed persisted files do not crash listFlows or getFlow
    await ws.writeFile('ws-alpha', 'AIKO/FLOWS/corrupt.json', '{not-valid-json');
    await ws.writeFile('ws-alpha', 'AIKO/FLOWS/empty-obj.json', '{}');
    expect((await r1.listFlows()).map((f) => f.id)).toEqual(['../escape/flow-1']);
    expect(await r1.getFlow('empty-obj')).toBeNull();

    expect(await r1.deleteFlow('../escape/flow-1')).toBe(true);
    expect(await r1.deleteFlow('../escape/flow-1')).toBe(false);
    expect(await r1.getFlow('../escape/flow-1')).toBeNull();
  });
});

describe('Aiko isolated JavaScript execution (Phase 5)', () => {
  it('enforces QuickJS sandbox hardening, limits, JSON boundary, and cancellation', async () => {
    const workerExecutor = createWorkerQuickJsSmallScriptExecutor();
    const directOut = await executeSmallScript(
      workerExecutor,
      'return { doubled: inputs.n * 2 };',
      { n: 21 },
    );
    expect(directOut).toEqual({ doubled: 42 });

    const executor = createNodeQuickJsSmallScriptExecutor();
    const out = await executeSmallScript(
      executor,
      'return { sum: inputs.a + inputs.b, hasEval: typeof eval, hasFn: typeof Function, hasCtor: typeof (function(){}).constructor };',
      { a: 19, b: 23 },
    );
    expect(out).toEqual({ sum: 42, hasEval: 'undefined', hasFn: 'undefined', hasCtor: 'undefined' });

    await expect(
      executeSmallScript(executor, 'while (true) {}', {}, undefined, { ...DEFAULT_SMALL_SCRIPT_LIMITS, wallMs: 30 }),
    ).rejects.toMatchObject({ code: 'SCRIPT_INTERRUPTED' });

    const controller = new AbortController();
    const pending = executeSmallScript(executor, 'while (true) {}', {}, controller.signal);
    setTimeout(() => controller.abort(), 15);
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });

    await expect(
      executeSmallScript(executor, 'const a = []; while (true) a.push(new Array(10000).fill(1));', {}, undefined, {
        ...DEFAULT_SMALL_SCRIPT_LIMITS,
        heapBytes: 1024 * 1024,
        wallMs: 500,
      }),
    ).rejects.toThrow();
  });
});
