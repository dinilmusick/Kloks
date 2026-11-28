import { createProviderClient } from '../client.js';
import type { ProviderConnection } from '../types.js';

/** Typed Google Cloud Run v2 lifecycle; every mutation returns Google's long-running operation, never a fabricated completion. */
export interface CloudRunOperation {
  name: string;
  done: boolean;
  error?: { code: number; message: string };
}
export interface CloudRunService {
  name: string;
  uid: string | null;
  uri: string | null;
  ingress: string | null;
  latestCreatedRevision: string | null;
  latestReadyRevision: string | null;
  createTime: string | null;
  updateTime: string | null;
}
export interface CloudRunServiceCreate {
  project: string;
  location: string;
  serviceId: string;
  image: string;
  containerPort?: number;
  manualInstanceCount?: number;
}
function runConnection(connection: ProviderConnection): ProviderConnection {
  if (connection.providerId !== 'google-cloud-run')
    throw new Error('Cloud Run credentials must belong to google-cloud-run');
  return connection;
}
function projectId(value: string): string {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(value))
    throw new Error('Invalid Cloud Run project ID');
  return value;
}
function locationId(value: string, allowAll: boolean): string {
  if (value === '-') {
    if (allowAll) return value;
    throw new Error('A Cloud Run location is required');
  }
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{1,61}[a-z0-9]$/.test(value))
    throw new Error('Invalid Cloud Run location');
  return value;
}
function serviceId(value: string): string {
  if (typeof value !== 'string' || !/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value))
    throw new Error('Invalid Cloud Run service ID');
  return value;
}
function servicesPath(project: string, location: string): string {
  return '/v2/projects/' + projectId(project) + '/locations/' + locationId(location, true) + '/services';
}
function servicePath(project: string, location: string, service: string): string {
  return servicesPath(project, location) + '/' + serviceId(service);
}
function mapService(input: unknown): CloudRunService {
  if (!input || typeof input !== 'object') throw new Error('Invalid Cloud Run service payload');
  const data = input as Record<string, any>;
  if (typeof data.name !== 'string'
    || !/^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/services\/[a-z0-9-]+$/.test(data.name))
    throw new Error('Cloud Run service payload is incomplete');
  return {
    name: data.name,
    uid: typeof data.uid === 'string' ? data.uid : null,
    uri: typeof data.uri === 'string' ? data.uri : null,
    ingress: typeof data.ingress === 'string' ? data.ingress : null,
    latestCreatedRevision: typeof data.latestCreatedRevision === 'string' ? data.latestCreatedRevision : null,
    latestReadyRevision: typeof data.latestReadyRevision === 'string' ? data.latestReadyRevision : null,
    createTime: typeof data.createTime === 'string' ? data.createTime : null,
    updateTime: typeof data.updateTime === 'string' ? data.updateTime : null,
  };
}
function mapOperation(input: unknown): CloudRunOperation {
  if (!input || typeof input !== 'object') throw new Error('Invalid Cloud Run operation payload');
  const data = input as Record<string, any>;
  if (typeof data.name !== 'string' || !data.name || typeof data.done !== 'boolean')
    throw new Error('Cloud Run operation payload is incomplete');
  const error = data.error === undefined || data.error === null ? undefined : {
    code: typeof data.error.code === 'number' ? data.error.code : 0,
    message: typeof data.error.message === 'string' ? data.error.message : 'Unknown Cloud Run operation error',
  };
  return { name: data.name, done: data.done, ...(error ? { error } : {}) };
}
function instanceCount(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 1000)
    throw new Error('Invalid Cloud Run manual instance count');
  return value;
}
/** Provider-read service inventory for one location, or every location with '-'. */
export async function listCloudRunServices(
  connection: ProviderConnection, project: string, location: string,
  transport: typeof fetch = fetch,
): Promise<CloudRunService[]> {
  const { data } = await createProviderClient(runConnection(connection), transport)
    .request<unknown>({ path: servicesPath(project, location) });
  if (!data || typeof data !== 'object' || !Array.isArray((data as Record<string, any>).services))
    throw new Error('Cloud Run services inventory was not an array');
  return (data as Record<string, any>).services.map(mapService);
}
export async function getCloudRunService(
  connection: ProviderConnection, project: string, location: string, service: string,
  transport: typeof fetch = fetch,
): Promise<CloudRunService> {
  const { data } = await createProviderClient(runConnection(connection), transport)
    .request<unknown>({ path: servicePath(project, location, service) });
  return mapService(data);
}
/** Create a real service: the caller must hold explicit owner/workspace authorization. Returns Google's create operation. */
export async function createCloudRunService(
  connection: ProviderConnection, input: CloudRunServiceCreate, transport: typeof fetch = fetch,
): Promise<CloudRunOperation> {
  if (!/^[A-Za-z0-9._/@:-]{3,240}$/.test(input.image)) throw new Error('Invalid Cloud Run image');
  if (input.containerPort !== undefined
    && (!Number.isInteger(input.containerPort) || input.containerPort < 1 || input.containerPort > 65535))
    throw new Error('Invalid Cloud Run container port');
  const body = { template: {
    ...(input.manualInstanceCount === undefined
      ? {} : { scaling: { manualInstanceCount: instanceCount(input.manualInstanceCount) } }),
    containers: [{ image: input.image,
      ...(input.containerPort === undefined
        ? {} : { ports: [{ containerPort: input.containerPort }] }) }],
  } };
  const { data } = await createProviderClient(runConnection(connection), transport)
    .request<unknown>({ path: servicesPath(input.project, input.location),
      method: 'POST', query: { serviceId: serviceId(input.serviceId) }, body });
  return mapOperation(data);
}
/** Disable or restore serving exactly as documented; returns Google's update operation, never a fabricated completion. */
export async function setCloudRunServiceInstanceCount(
  connection: ProviderConnection, project: string, location: string, service: string,
  manualInstanceCount: number, transport: typeof fetch = fetch,
): Promise<CloudRunOperation> {
  const { data } = await createProviderClient(runConnection(connection), transport)
    .request<unknown>({ path: servicePath(project, location, service), method: 'PATCH',
      query: { update_mask: 'scaling.manualInstanceCount' },
      body: { scaling: { manualInstanceCount: instanceCount(manualInstanceCount) } } });
  return mapOperation(data);
}
export async function disableCloudRunService(
  connection: ProviderConnection, project: string, location: string, service: string,
  transport: typeof fetch = fetch,
): Promise<CloudRunOperation> {
  return setCloudRunServiceInstanceCount(connection, project, location, service, 0, transport);
}
export async function enableCloudRunService(
  connection: ProviderConnection, project: string, location: string, service: string,
  manualInstanceCount = 1, transport: typeof fetch = fetch,
): Promise<CloudRunOperation> {
  return setCloudRunServiceInstanceCount(connection, project, location, service, manualInstanceCount, transport);
}
/** Delete a service: completion only when the returned operation is done without error. */
export async function deleteCloudRunService(
  connection: ProviderConnection, project: string, location: string, service: string,
  transport: typeof fetch = fetch,
): Promise<CloudRunOperation> {
  const { data } = await createProviderClient(runConnection(connection), transport)
    .request<unknown>({ path: servicePath(project, location, service), method: 'DELETE' });
  return mapOperation(data);
}
/** Read a Google long-running operation by its exact name; a done operation with an error is surfaced, never swallowed. */
export async function getCloudRunOperation(
  connection: ProviderConnection, operationName: string, transport: typeof fetch = fetch,
): Promise<CloudRunOperation> {
  if (typeof operationName !== 'string'
    || !/^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/[a-z][a-z0-9-]{1,61}[a-z0-9]\/operations\/[A-Za-z0-9_.-]+$/.test(operationName))
    throw new Error('Invalid Cloud Run operation name');
  const { data } = await createProviderClient(runConnection(connection), transport)
    .request<unknown>({ path: '/v2/' + operationName });
  return mapOperation(data);
}
