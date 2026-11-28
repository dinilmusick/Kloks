import { authorizeB2, b2ListBuckets } from '../storage/B2DirectClient.js';
import { getOrCreateStorageConnectionEncryptionKey } from './systemCredentialsCore.js';
import type { PublicStorageConnection } from './storageConnectionCore.js';

export type CanonicalStorageQuery = (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, any>> }>;

const PROVIDERS = ['backblaze_b2', 'google_drive'];

function toExpiresAtTimestamp(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const ms = Number(trimmed);
      return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  return null;
}

export function storageCredentialsErrorCode(providerId: string, suffix: 'MISSING' | 'INVALID'): string {
  return providerId === 'google_drive' ? `GOOGLE_DRIVE_CREDENTIALS_${suffix}` : `STORAGE_CONNECTION_CREDENTIALS_${suffix}`;
}

export function withStorageErrorCode(error: unknown, code: string): Error {
  if (error instanceof Error) {
    (error as any).code = (error as any).code || code;
    return error;
  }
  const wrapped = new Error(String(error || 'The storage connection credentials could not be resolved.'));
  (wrapped as any).code = code;
  return wrapped;
}

function hasActiveCredentialRow(row: Record<string, any>): boolean {
  return row.credential_envelope != null;
}

function objectValue(value: unknown): Record<string, any> {
  if (!value) return {};
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
  }
  return typeof value === 'object' ? value as Record<string, any> : {};
}

function b64(bytes: Uint8Array): string {
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function unb64(value: string): ArrayBuffer {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '='));
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return buffer;
}
function aad(id: string): ArrayBuffer {
  const bytes = new TextEncoder().encode('ultrst-provider-connection:v1:' + id);
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}
async function key(query: CanonicalStorageQuery): Promise<CryptoKey> {
  const value = await getOrCreateStorageConnectionEncryptionKey(query);
  return crypto.subtle.importKey('raw', unb64(value), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
async function encrypt(id: string, payload: Record<string, any>, query: CanonicalStorageQuery) {
  const iv = new ArrayBuffer(12);
  crypto.getRandomValues(new Uint8Array(iv));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad(id) },
    await key(query),
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  return { version: 1, algorithm: 'AES-GCM-256', iv: b64(new Uint8Array(iv)), ciphertext: b64(new Uint8Array(ciphertext)) };
}
async function decrypt(id: string, envelope: any, query: CanonicalStorageQuery): Promise<Record<string, any>> {
  if (!envelope) return {};
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(envelope.iv), additionalData: aad(id) },
      await key(query),
      unb64(envelope.ciphertext),
    );
    const parsed = JSON.parse(new TextDecoder().decode(plaintext));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw new Error('The provider connection credentials could not be decrypted.');
  }
}

function toPublic(row: Record<string, any>): PublicStorageConnection {
  const metadata = objectValue(row.metadata);
  const provider = String(row.provider_id || '');
  return {
    id: String(row.id),
    provider,
    label: String(row.display_name || row.provider_account_id || provider),
    role: metadata.role === 'primary' ? 'primary' : 'redundant_clone',
    enabled: metadata.enabled !== false,
    createdAt: String(row.created_at || ''),
    updatedAt: row.updated_at ? String(row.updated_at) : undefined,
    testedAt: metadata.testedAt,
    testStatus: metadata.testStatus,
    latencyMs: metadata.latencyMs == null ? undefined : Number(metadata.latencyMs),
    ...(provider === 'backblaze_b2' ? {
      b2BucketName: metadata.b2BucketName || metadata.bucketName,
      bucketName: metadata.bucketName || metadata.b2BucketName,
      b2Region: metadata.b2Region,
      b2Endpoint: metadata.b2Endpoint,
    } : {}),
    ...(provider === 'google_drive' ? {
      googleEmail: metadata.googleEmail,
      googleAccountId: metadata.googleAccountId || row.provider_account_id,
      googleRootFolderId: metadata.googleRootFolderId || 'root',
      googleRootFolderName: metadata.googleRootFolderName || 'My Drive',
    } : {}),
  } as PublicStorageConnection;
}

async function rowsForUser(userId: string, query: CanonicalStorageQuery, provider?: string) {
  const providers = provider ? [provider] : PROVIDERS;
  const result = await query(
    'SELECT a.id,a.owner_user_id,a.workspace_id,a.provider_id,a.provider_account_id,a.display_name,a.metadata,a.created_at,a.updated_at,' +
    'c.credential_envelope,c.token_type,c.credential_type,c.scopes AS connection_scopes,c.expires_at AS connection_expires_at ' +
    'FROM public.srkl_provider_accounts a LEFT JOIN public.srkl_provider_connections c ' +
    'ON c.account_id=a.id AND c.revoked_at IS NULL WHERE a.owner_user_id=$1 AND a.provider_id=ANY($2::text[]) ' +
    "ORDER BY (COALESCE(a.metadata->>'role','')='primary') DESC,a.created_at ASC",
    [userId, providers],
  );
  return result.rows || [];
}

export async function listCanonicalStorageConnections(userId: string, query: CanonicalStorageQuery): Promise<PublicStorageConnection[]> {
  return (await rowsForUser(userId, query)).filter(hasActiveCredentialRow).map(toPublic);
}

export async function listCanonicalStorageConnectionsWithSecrets(userId: string, query: CanonicalStorageQuery): Promise<Record<string, any>[]> {
  const rows = await rowsForUser(userId, query);
  const result: Record<string, any>[] = [];
  for (const row of rows) {
    if (!hasActiveCredentialRow(row)) continue;
    const value: any = toPublic(row);
    let secret: Record<string, any>;
    try {
      secret = await decrypt(String(row.id), row.credential_envelope, query);
    } catch {
      continue;
    }
    value.providerAccountId = String(row.provider_account_id || '');
    if (row.provider_id === 'backblaze_b2') {
      value.b2KeyId = secret.keyId || secret.b2KeyId;
      value.b2ApplicationKey = secret.key || secret.b2ApplicationKey;
      value.keyId = value.b2KeyId;
      value.applicationKey = value.b2ApplicationKey;
    } else if (row.provider_id === 'google_drive') {
      value.googleAccessToken = secret.accessToken || secret.googleAccessToken;
      value.googleRefreshToken = secret.refreshToken || secret.googleRefreshToken;
      value.googleAccessTokenExpiresAt = secret.expiresAt || secret.googleAccessTokenExpiresAt;
      value.googleTokenType = secret.tokenType || 'Bearer';
    }
    result.push(value);
  }
  return result;
}

export async function resolveCanonicalStorageConnectionSecret(userId: string, connectionId: string | undefined, query: CanonicalStorageQuery, provider?: string) {
  const rows = await rowsForUser(userId, query, provider);
  const row = connectionId
    ? rows.find(item => String(item.id) === String(connectionId))
    : rows.find(item => objectValue(item.metadata).role === 'primary' && objectValue(item.metadata).enabled !== false)
      || rows.find(item => objectValue(item.metadata).enabled !== false);
  if (!row) return null;
  const providerId = String(row.provider_id || '');
  if (!hasActiveCredentialRow(row)) {
    throw withStorageErrorCode(
      new Error('The saved storage connection has no stored credentials and must be reconnected.'),
      storageCredentialsErrorCode(providerId, 'MISSING'),
    );
  }
  let secret: Record<string, any>;
  try {
    secret = await decrypt(String(row.id), row.credential_envelope, query);
  } catch (error) {
    throw withStorageErrorCode(error, storageCredentialsErrorCode(providerId, 'INVALID'));
  }
  const value: any = toPublic(row);
  value.providerAccountId = String(row.provider_account_id || '');
  if (providerId === 'backblaze_b2') {
    value.b2KeyId = secret.keyId || secret.b2KeyId;
    value.b2ApplicationKey = secret.key || secret.b2ApplicationKey;
    value.keyId = value.b2KeyId;
    value.applicationKey = value.b2ApplicationKey;
  } else if (providerId === 'google_drive') {
    value.googleAccessToken = secret.accessToken || secret.googleAccessToken;
    value.googleRefreshToken = secret.refreshToken || secret.googleRefreshToken;
    value.googleAccessTokenExpiresAt = secret.expiresAt || secret.googleAccessTokenExpiresAt;
    value.googleTokenType = secret.tokenType || 'Bearer';
  }
  return value;
}

export async function upsertCanonicalStorageConnection(
  userId: string,
  connection: Record<string, any>,
  query: CanonicalStorageQuery,
  workspaceId?: string | null,
): Promise<Record<string, any>> {
  const provider = String(connection.provider || '').trim();
  if (!PROVIDERS.includes(provider)) throw new Error('Unsupported storage provider.');
  const providerAccountId = String(connection.providerAccountId || connection.googleAccountId || connection.accountId || '').trim();
  if (!providerAccountId) throw new Error('A provider account identifier is required.');
  const existing = (await query(
    'SELECT id,metadata FROM public.srkl_provider_accounts WHERE owner_user_id=$1 AND provider_id=$2 AND provider_account_id=$3 LIMIT 1',
    [userId, provider, providerAccountId],
  )).rows?.[0];
  const accountId = String(existing?.id || connection.id || crypto.randomUUID());
  const previous = objectValue(existing?.metadata);
  const metadata = Object.fromEntries(Object.entries({
    ...previous,
    role: connection.role || previous.role || 'primary',
    enabled: connection.enabled !== false,
    testedAt: connection.testedAt || new Date().toISOString(),
    testStatus: connection.testStatus || 'ok',
    latencyMs: connection.latencyMs,
    b2BucketName: connection.b2BucketName || connection.bucketName,
    bucketName: connection.bucketName || connection.b2BucketName,
    b2Region: connection.b2Region,
    b2Endpoint: connection.b2Endpoint,
    googleEmail: connection.googleEmail,
    googleAccountId: connection.googleAccountId,
    googleRootFolderId: connection.googleRootFolderId || previous.googleRootFolderId || 'root',
    googleRootFolderName: connection.googleRootFolderName || previous.googleRootFolderName || 'My Drive',
  }).filter(([, value]) => value !== undefined));
  await query(
    'INSERT INTO public.srkl_provider_accounts ' +
    '(id,owner_user_id,workspace_id,provider_id,provider_account_id,display_name,enrollment_state,authorization_state,connection_state,credential_type,scopes,metadata) ' +
    "VALUES ($1::uuid,$2,$3,$4,$5,$6,'ENROLLED','AUTHORIZED','HEALTHY',$7,$8::jsonb,$9::jsonb) " +
    'ON CONFLICT (owner_user_id,provider_id,provider_account_id) DO UPDATE SET ' +
    'workspace_id=COALESCE(EXCLUDED.workspace_id,srkl_provider_accounts.workspace_id),display_name=EXCLUDED.display_name,' +
    "enrollment_state='ENROLLED',authorization_state='AUTHORIZED',connection_state='HEALTHY',credential_type=EXCLUDED.credential_type," +
    'scopes=EXCLUDED.scopes,metadata=EXCLUDED.metadata,updated_at=NOW()',
    [accountId,userId,workspaceId || null,provider,providerAccountId,String(connection.label || providerAccountId),
      provider === 'google_drive' ? 'OAUTH_ACCESS_TOKEN' : 'API_KEY_PAIR',JSON.stringify(connection.scopes || []),JSON.stringify(metadata)],
  );
  const payload = provider === 'backblaze_b2'
    ? { keyId: String(connection.b2KeyId || connection.keyId || ''), key: String(connection.b2ApplicationKey || connection.applicationKey || '') }
    : { accessToken: String(connection.googleAccessToken || connection.accessToken || ''), refreshToken: connection.googleRefreshToken || connection.refreshToken, expiresAt: connection.googleAccessTokenExpiresAt || connection.expiresAt, tokenType: connection.googleTokenType || 'Bearer' };
  if (Object.values(payload).some(value => value !== undefined && value !== '')) {
    const envelope = await encrypt(accountId, payload, query);
    await query(
      'INSERT INTO public.srkl_provider_connections(id,account_id,credential_envelope,token_type,credential_type,scopes,expires_at) ' +
      "VALUES(gen_random_uuid(),$1::uuid,$2::jsonb,'Bearer',$3,$4::jsonb,$5) " +
      'ON CONFLICT (account_id) WHERE revoked_at IS NULL DO UPDATE SET credential_envelope=EXCLUDED.credential_envelope,' +
      'credential_type=EXCLUDED.credential_type,scopes=EXCLUDED.scopes,expires_at=EXCLUDED.expires_at,updated_at=NOW()',
      [accountId,JSON.stringify(envelope),provider === 'google_drive' ? 'OAUTH_ACCESS_TOKEN' : 'API_KEY_PAIR',JSON.stringify(connection.scopes || []),toExpiresAtTimestamp(connection.googleAccessTokenExpiresAt ?? connection.expiresAt)],
    );
  }
  return (await resolveCanonicalStorageConnectionSecret(userId, accountId, query, provider)) || connection;
}

export async function setPrimaryCanonicalStorageConnection(userId: string, connectionId: string, query: CanonicalStorageQuery) {
  await query("UPDATE public.srkl_provider_accounts SET metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb),'{role}','\"redundant_clone\"'::jsonb,true),updated_at=NOW() WHERE owner_user_id=$1 AND provider_id=ANY($3::text[]) AND id<>$2::uuid",[userId,connectionId,PROVIDERS]);
  await query("UPDATE public.srkl_provider_accounts SET metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb),'{role}','\"primary\"'::jsonb,true),updated_at=NOW() WHERE owner_user_id=$1 AND id=$2::uuid AND provider_id=ANY($3::text[])",[userId,connectionId,PROVIDERS]);
  return listCanonicalStorageConnections(userId, query);
}

export async function deleteCanonicalStorageConnection(userId: string, connectionId: string, query: CanonicalStorageQuery) {
  const row=(await query('SELECT id,workspace_id FROM public.srkl_provider_accounts WHERE id=$1::uuid AND owner_user_id=$2 AND provider_id=ANY($3::text[]) LIMIT 1',[connectionId,userId,PROVIDERS])).rows?.[0];
  if(!row) throw new Error('Storage connection was not found for this user.');
  if(row.workspace_id) throw new Error('This storage connection is associated with a workspace. Change the workspace storage before deleting the connection.');
  await query('UPDATE public.srkl_provider_connections SET revoked_at=NOW(),updated_at=NOW() WHERE account_id=$1::uuid AND revoked_at IS NULL',[connectionId]);
  await query('DELETE FROM public.srkl_provider_accounts WHERE id=$1::uuid AND owner_user_id=$2',[connectionId,userId]);
  return listCanonicalStorageConnections(userId, query);
}

export async function createCanonicalBackblazeStorageConnection(input: {userId:string;label?:string;keyId:string;applicationKey:string;bucketName:string;region?:string;endpoint?:string;workspaceId?:string}, query: CanonicalStorageQuery): Promise<PublicStorageConnection> {
  const userId=String(input.userId||'').trim(), keyId=String(input.keyId||'').trim(), applicationKey=String(input.applicationKey||'').trim(), bucketName=String(input.bucketName||'').trim();
  if(!userId||!keyId||!applicationKey||!bucketName) throw new Error('A user, B2 Key ID, Application Key, and bucket are required.');
  try {
    const auth=await authorizeB2(keyId,applicationKey);
    const buckets=await b2ListBuckets(keyId,applicationKey);
    if(!buckets.some((bucket:any)=>String(bucket.bucketName||'')===bucketName)) throw new Error('The selected Backblaze bucket is not available to these credentials.');
    const existing=(await rowsForUser(userId,query,'backblaze_b2')).find(row=>String(row.provider_account_id)===String(auth.accountId)&&objectValue(row.metadata).bucketName===bucketName);
    const saved = await upsertCanonicalStorageConnection(userId,{id:existing?.id,provider:'backblaze_b2',providerAccountId:auth.accountId,label:input.label||('Backblaze B2 — '+bucketName),role:existing?objectValue(existing.metadata).role:'primary',enabled:true,testedAt:new Date().toISOString(),testStatus:'ok',b2KeyId:keyId,b2ApplicationKey:applicationKey,b2BucketName:bucketName,bucketName,b2Region:input.region||'us-west-004',b2Endpoint:input.endpoint||'s3.us-west-004.backblazeb2.com'},query,input.workspaceId);
    const publicRows = await listCanonicalStorageConnections(userId, query);
    const publicConnection = publicRows.find(item => String(item.id) === String(saved.id));
    if (!publicConnection) throw new Error('The saved Backblaze connection could not be reloaded.');
    return publicConnection;
  } catch(error) {
    if(error instanceof Error) throw error;
    throw new Error('Backblaze B2 credential validation failed.');
  }
}
