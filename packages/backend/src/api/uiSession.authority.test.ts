import { beforeEach, describe, expect, it, vi } from 'vitest';

const database = vi.hoisted(() => vi.fn());
vi.mock('../core/unifiedDb.js', () => ({ queryUnifiedDb: database }));
import { handleUiSessionRequest, type UiSessionInput } from './uiSession.js';

const tabId = 'd3be2867-ecf7-4b7d-8b64-e183ade9a9c2';
const revision = 'e2ab68d7-8839-40bd-bf2b-1965005bfddf';
const scope = Object.freeze({ sessionId: 'real-luth-session', workspaceId: 'owner-ws-1', windowId: 'window-1' });
const url = 'https://app.test/api/ui-session/' + tabId;
const request = (suffix = '', options: RequestInit = {}) => new Request(url + suffix, options);
const live = (permission: 'inspect' | 'action' = 'inspect', verify = vi.fn(async () => true)): UiSessionInput => ({
  appId: 'aiko', principalId: 'alice', uiScope: scope,
  agentAccess: {
    grantId: 'grant-revision-1', tabId, ...scope,
    permission, verify,
  },
});
const document = {
  revision, snapshot: { version: 1, components: [{ id: 'panel', actions: ['click'] }] },
  status: null, updatedAt: '2026-11-23T00:00:00Z',
};

beforeEach(() => { database.mockReset(); });

describe('Kloks target-owned UI consent boundary', () => {
  it('rejects raw snapshot reads and raw actions even for an authenticated owner', async () => {
    const input = { appId: 'aiko', principalId: 'alice' };
    const rawRead = await handleUiSessionRequest(request(), input);
    const rawAction = await handleUiSessionRequest(request('/action', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision, componentId: 'panel', controlId: 'click' }),
    }), input);
    expect(rawRead?.status).toBe(403);
    expect(rawAction?.status).toBe(403);
    expect(database).not.toHaveBeenCalled();
  });

  it('requires exact trusted session, workspace, window, grant and tab bindings', async () => {
    const target = live();
    const variants = [
      { ...target, agentAccess: { ...target.agentAccess!, workspaceId: 'ws-2' } },
      { ...target, agentAccess: { ...target.agentAccess!, sessionId: 'another-login' } },
      { ...target, agentAccess: { ...target.agentAccess!, windowId: 'another-window' } },
      { ...target, agentAccess: { ...target.agentAccess!, tabId: 'another-tab' } },
      { ...target, agentAccess: { ...target.agentAccess!, grantId: '' } },
      { ...target, agentAccess: { ...target.agentAccess!, verify: undefined } },
    ] as UiSessionInput[];
    for (const denied of variants) expect((await handleUiSessionRequest(request(), denied))?.status).toBe(403);
    expect(database).not.toHaveBeenCalled();
  });

  it('allows scoped inspection only while independently verified target consent is live', async () => {
    const check = vi.fn(async (_claim: unknown) => true);
    const input = live('inspect', check);
    database.mockResolvedValue({ rows: [document], rowCount: 1 });
    const response = await handleUiSessionRequest(request(), input);
    expect(response?.status).toBe(200);
    expect((await response!.json()).session).toMatchObject({ revision });
    expect(database).toHaveBeenCalledTimes(1);
    expect(database.mock.calls[0][1][0]).toContain('"owner-ws-1"');
    expect(database.mock.calls[0][1][0]).toContain('"real-luth-session"');
    expect(check).toHaveBeenCalledTimes(2);
    expect(check.mock.calls[0][0]).toMatchObject({
      appId: 'aiko', principalId: 'alice', workspaceId: 'owner-ws-1',
      sessionId: 'real-luth-session', windowId: 'window-1', tabId,
      grantId: 'grant-revision-1', permission: 'inspect',
    });
  });

  it('does not disclose a snapshot after grant revocation during database IO', async () => {
    const verify = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    database.mockResolvedValue({ rows: [document], rowCount: 1 });
    const response = await handleUiSessionRequest(request(), live('inspect', verify));
    expect(response?.status).toBe(403);
    expect((await response!.json()).session).toBeUndefined();
  });

  it('requires action consent and live advertised control before queueing', async () => {
    const body = JSON.stringify({ revision, componentId: 'panel', controlId: 'click', payload: { value: 1 } });
    const action = () => request('/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect((await handleUiSessionRequest(action(), live('inspect')))?.status).toBe(403);
    expect(database).not.toHaveBeenCalled();

    const verify = vi.fn(async () => true);
    database.mockResolvedValueOnce({ rows: [document], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ revision }], rowCount: 1 });
    const response = await handleUiSessionRequest(action(), live('action', verify));
    expect(response?.status).toBe(202);
    expect((await response!.json()).actionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(database.mock.calls[1][0]).toContain('status=\'queued\'');
    expect(verify).toHaveBeenCalledTimes(3);
  });

  it('never exposes legacy publisher rows to session/window-scoped agent access', async () => {
    database.mockResolvedValue({ rows: [], rowCount: 0 });
    const legacy = await handleUiSessionRequest(request('/sync', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision, snapshot: document.snapshot }),
    }), { appId: 'aiko', principalId: 'alice' });
    expect(legacy?.status).toBe(200);
    const legacyScope = database.mock.calls[0][1][0];
    expect(legacyScope).toBe('aiko:https://app.test');
    database.mockClear();
    await handleUiSessionRequest(request(), live());
    const modernScope = database.mock.calls[0][1][0];
    expect(modernScope).not.toBe(legacyScope);
    expect(modernScope).toContain('"window-1"');
  });

  it('requires a separately verified live window before accepting scoped publisher data', async () => {
    const body = JSON.stringify({ revision, snapshot: document.snapshot });
    const sync = () => request('/sync', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body });
    expect((await handleUiSessionRequest(sync(), { appId: 'aiko', principalId: 'alice', uiScope: scope }))?.status).toBe(403);
    const verifyPublisher = vi.fn(async () => true);
    database.mockResolvedValue({ rows: [], rowCount: 0 });
    const response = await handleUiSessionRequest(sync(), {
      appId: 'aiko', principalId: 'alice', uiScope: scope, verifyPublisher,
    });
    expect(response?.status).toBe(200);
    expect(verifyPublisher).toHaveBeenCalledTimes(2);
    expect(database).toHaveBeenCalledTimes(3);
  });

  it('rejects cross-origin requests before any authority or data access', async () => {
    const verify = vi.fn(async () => true);
    const response = await handleUiSessionRequest(request('', { headers: { Origin: 'https://other.test' } }), live('inspect', verify));
    expect(response?.status).toBe(403);
    expect(verify).not.toHaveBeenCalled();
    expect(database).not.toHaveBeenCalled();
  });
});
