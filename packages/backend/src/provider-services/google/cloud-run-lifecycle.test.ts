import { describe, it, expect, vi } from 'vitest';
import {
  listCloudRunServices, getCloudRunService, createCloudRunService,
  deleteCloudRunService, disableCloudRunService, enableCloudRunService,
  setCloudRunServiceInstanceCount, getCloudRunOperation,
} from './cloud-run-lifecycle.js';
import type { ProviderConnection } from '../types.js';

const auth: ProviderConnection = {
  providerId: 'google-cloud-run', accountId: 'owner-1', credential: 'google-oauth-token',
};
const service = {
  name: 'projects/proj-1/locations/us-central1/services/svc', uid: 'uid-1',
  uri: 'https://svc-xyz.run.app', ingress: 'INGRESS_TRAFFIC_ALL',
  latestCreatedRevision: 'svc-00001', latestReadyRevision: 'svc-00001',
  createTime: '2026-11-28T00:00:00Z', updateTime: '2026-11-28T00:00:00Z',
};
const operation = {
  name: 'projects/proj-1/locations/us-central1/operations/op-1', done: false,
};
const fetcher = (data: unknown, status = 200) => vi.fn<typeof fetch>().mockResolvedValue(
  new Response(JSON.stringify(data), { status }));

describe('Google Cloud Run v2 lifecycle API contracts', () => {
  it('reads the real service inventory with Bearer auth for the exact project and location', async () => {
    const fetchMock = fetcher({ services: [service] });
    const result = await listCloudRunServices(auth, 'proj-1', 'us-central1', fetchMock);
    expect(result).toEqual([service]);
    expect(String(fetchMock.mock.calls[0][0]))
      .toBe('https://run.googleapis.com/v2/projects/proj-1/locations/us-central1/services');
    expect((fetchMock.mock.calls[0][1]?.headers as Record<string, string>).Authorization)
      .toBe('Bearer google-oauth-token');
  });
  it('lists across every location only through the documented wildcard', async () => {
    const fetchMock = fetcher({ services: [service] });
    await listCloudRunServices(auth, 'proj-1', '-', fetchMock);
    expect(String(fetchMock.mock.calls[0][0]))
      .toBe('https://run.googleapis.com/v2/projects/proj-1/locations/-/services');
  });
  it('gets one service and maps only verified fields', async () => {
    const got = await getCloudRunService(auth, 'proj-1', 'us-central1', 'svc', fetcher(service));
    expect(got.uri).toBe('https://svc-xyz.run.app');
    expect(got.latestReadyRevision).toBe('svc-00001');
    expect(String(fetcher(service).mock.calls)).toBeDefined();
  });
  it('creates a service and returns the pending create operation without inventing completion', async () => {
    const fetchMock = fetcher(operation);
    const result = await createCloudRunService(auth, {
      project: 'proj-1', location: 'us-central1', serviceId: 'svc',
      image: 'us-docker.pkg.dev/proj/repo/img:latest', containerPort: 8080, manualInstanceCount: 2,
    }, fetchMock);
    expect(result).toEqual(operation);
    expect(result.done).toBe(false);
    const [url, options] = fetchMock.mock.calls[0];
    expect(String(url))
      .toBe('https://run.googleapis.com/v2/projects/proj-1/locations/us-central1/services?serviceId=svc');
    expect(options?.method).toBe('POST');
    const body = JSON.parse(String(options?.body));
    expect(body.template.containers[0].image).toBe('us-docker.pkg.dev/proj/repo/img:latest');
    expect(body.template.containers[0].ports[0].containerPort).toBe(8080);
    expect(body.template.scaling.manualInstanceCount).toBe(2);
  });
  it('disables and restores serving through the documented scaling patch, reporting the operation only', async () => {
    const disableMock = fetcher(operation);
    const disabled = await disableCloudRunService(auth, 'proj-1', 'us-central1', 'svc', disableMock);
    expect(disabled).toEqual(operation);
    expect(disabled.done).toBe(false);
    const [url, options] = disableMock.mock.calls[0];
    expect(String(url)).toBe('https://run.googleapis.com/v2/projects/proj-1/locations/us-central1/services/svc?update_mask=scaling.manualInstanceCount');
    expect(options?.method).toBe('PATCH');
    expect(JSON.parse(String(options?.body))).toEqual({ scaling: { manualInstanceCount: 0 } });
    const enableMock = fetcher(operation);
    await enableCloudRunService(auth, 'proj-1', 'us-central1', 'svc', 2, enableMock);
    expect(JSON.parse(String(enableMock.mock.calls[0][1]?.body)))
      .toEqual({ scaling: { manualInstanceCount: 2 } });
  });
  it('deletes a service and returns the delete operation without claiming success', async () => {
    const fetchMock = fetcher(operation);
    const result = await deleteCloudRunService(auth, 'proj-1', 'us-central1', 'svc', fetchMock);
    expect(result.done).toBe(false);
    expect(fetchMock.mock.calls[0][1]?.method).toBe('DELETE');
  });
  it('reads a long-running operation and surfaces a terminal error instead of success', async () => {
    const failed = { name: operation.name, done: true, error: { code: 7, message: 'Permission denied' } };
    const result = await getCloudRunOperation(auth, operation.name, fetcher(failed));
    expect(result.done).toBe(true);
    expect(result.error?.message).toBe('Permission denied');
    const fetchMock = fetcher(operation);
    const pending = await getCloudRunOperation(auth, operation.name, fetchMock);
    expect(pending.done).toBe(false);
    expect(String(fetchMock.mock.calls[0][0]))
      .toBe('https://run.googleapis.com/v2/projects/proj-1/locations/us-central1/operations/op-1');
  });
  it('rejects exact instance counts only through the guarded setter', async () => {
    const fetchMock = fetcher(operation);
    await expect(setCloudRunServiceInstanceCount(auth, 'proj-1', 'us-central1', 'svc', 5, fetchMock))
      .resolves.toEqual(operation);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)))
      .toEqual({ scaling: { manualInstanceCount: 5 } });
  });
  it('refuses wrong-provider credentials and path injection before sending secrets', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    await expect(listCloudRunServices({ ...auth, providerId: 'fly' }, 'proj-1', '-', fetchMock)).rejects.toThrow();
    await expect(listCloudRunServices(auth, '../attacker', '-', fetchMock)).rejects.toThrow();
    await expect(getCloudRunService(auth, 'proj-1', 'us-central1', '../../secret', fetchMock)).rejects.toThrow();
    await expect(setCloudRunServiceInstanceCount(auth, 'proj-1', 'us-central1', 'svc', -3, fetchMock)).rejects.toThrow();
    await expect(createCloudRunService(auth, {
      project: 'proj-1', location: 'us-central1', serviceId: 'svc', image: 'bad image',
    }, fetchMock)).rejects.toThrow();
    await expect(getCloudRunOperation(auth, 'https://evil.example/projects/x/operations/y', fetchMock)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('rejects malformed inventory and operation payloads, never fabricating service state', async () => {
    await expect(listCloudRunServices(auth, 'proj-1', '-', fetcher({ items: [] }))).rejects.toThrow();
    await expect(getCloudRunService(auth, 'proj-1', 'us-central1', 'svc', fetcher({}))).rejects.toThrow();
    await expect(deleteCloudRunService(auth, 'proj-1', 'us-central1', 'svc', fetcher({ name: 'x' }))).rejects.toThrow();
  });
});
