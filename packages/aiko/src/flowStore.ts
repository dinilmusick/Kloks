import type { AikoFlow } from './flowTypes.js';

const ROOT = 'AIKO/FLOWS';

function sanitizeFlowId(flowId: string): string {
  if (typeof flowId !== 'string' || !flowId.trim()) {
    throw new Error('Aiko flow ID is required.');
  }
  const sanitized = flowId.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!sanitized || sanitized === '.' || sanitized === '..' || /^\.+$/.test(sanitized)) {
    throw new Error('Invalid Aiko flow ID.');
  }
  return sanitized;
}

function pathFor(flowId: string): string {
  return `${ROOT}/${sanitizeFlowId(flowId)}.json`;
}

function isValidAikoFlow(value: unknown): value is AikoFlow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const flow = value as Partial<AikoFlow>;
  return (
    typeof flow.id === 'string' &&
    flow.id.trim().length > 0 &&
    typeof flow.name === 'string' &&
    Array.isArray(flow.nodes) &&
    Array.isArray(flow.edges)
  );
}

export class AikoFlowStore {
  constructor(private readonly workspaceService: any) {}

  async list(workspaceId: string): Promise<AikoFlow[]> {
    let entries: any[];
    try {
      const listed = await this.workspaceService.listFiles(workspaceId, ROOT);
      entries = Array.isArray(listed) ? listed : [];
    } catch {
      return [];
    }
    const flows: AikoFlow[] = [];
    for (const entry of entries) {
      if (!entry || entry.isFolder || typeof entry.name !== 'string' || !entry.name.endsWith('.json')) continue;
      try {
        const raw = await this.workspaceService.readFile(workspaceId, entry.path);
        const parsed = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
        if (isValidAikoFlow(parsed)) {
          flows.push(parsed);
        }
      } catch {
        // Ignore malformed persisted flow files.
      }
    }
    return flows.sort((a, b) => a.name.localeCompare(b.name));
  }

  async get(workspaceId: string, flowId: string): Promise<AikoFlow | null> {
    let filePath: string;
    try {
      filePath = pathFor(flowId);
    } catch {
      return null;
    }
    try {
      const raw = await this.workspaceService.readFile(workspaceId, filePath);
      if (raw === '' || raw === null || raw === undefined) return null;
      const parsed = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
      return isValidAikoFlow(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async save(workspaceId: string, flow: AikoFlow): Promise<AikoFlow> {
    const filePath = pathFor(flow.id);
    const now = new Date().toISOString();
    const next: AikoFlow = {
      ...flow,
      createdAt: flow.createdAt || now,
      updatedAt: now,
      version: Math.max(1, flow.version ?? 1),
    };
    await this.workspaceService.writeFile(workspaceId, filePath, JSON.stringify(next, null, 2));
    return next;
  }

  async delete(workspaceId: string, flowId: string): Promise<boolean> {
    try {
      const result = await this.workspaceService.deleteFile(workspaceId, pathFor(flowId));
      return Boolean(result?.success);
    } catch {
      return false;
    }
  }
}
