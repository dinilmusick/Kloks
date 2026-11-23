/**
 * @file googleDriveOAuthCore.ts
 * @description Fetch-native Google Drive OAuth state and authorization lifecycle.
 *
 * Uses Web Crypto and Web APIs only. OAuth client configuration is system-owned;
 * tokens are persisted through the user-owned Kloks storage connection core.
 */

import {
  completeGoogleDriveAuthorization,
  getSystemGoogleOAuthConfiguration,
  type GoogleDriveSystemOAuthConfiguration,
  type PublicStorageConnection,
} from './storageConnectionCore.js';
import {
  GOOGLE_DRIVE_WORKSPACE_SCOPE,
  GoogleDriveWorkspaceService,
} from '../storage/GoogleDriveWorkspaceService.js';

export interface GoogleDriveAuthorizationRequest {
  authorizationUrl: string;
  state: string;
  nonce: string;
  expiresAt: string;
}

export interface GoogleDriveAuthorizationState {
  userId: string;
  returnTo: string;
  callbackOrigin: string;
  nonce: string;
  /** Identity and exact client redirect are issued by a trusted Luth verifier. */
  sessionId: string;
  issuedAt: number;
  expiresAt: number;
}

/** Server-side capability. Implementations MUST verify the Luth session and the
 * client's exact registered redirect URI, not accept claims from request JSON. */
export interface GoogleDriveOAuthSecurity {
  verifyLuthPrincipal(): Promise<{
    userId: string;
    sessionId: string;
    clientRedirectUri: string;
  }>;
}

type OAuthQuery = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: Array<Record<string, any>> }>;

const STATE_TTL_MS = 10 * 60 * 1000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Google Drive OAuth state is malformed.');
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function toCryptoBufferSource(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

async function stateSigningKey(secret: string, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages,
  );
}

async function signPayload(payload: string, secret: string): Promise<string> {
  const key = await stateSigningKey(secret, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return bytesToBase64Url(new Uint8Array(signature));
}

async function verifyPayload(payload: string, signature: string, secret: string): Promise<boolean> {
  let signatureBytes: Uint8Array;
  try {
    signatureBytes = base64UrlToBytes(signature);
  } catch {
    return false;
  }
  const key = await stateSigningKey(secret, ['verify']);
  return crypto.subtle.verify('HMAC', key, toCryptoBufferSource(signatureBytes), encoder.encode(payload));
}

function safeOrigin(value: string, label: string): string {
  try {
    return new URL(value).origin;
  } catch {
    throw new Error(`Google Drive OAuth ${label} must be a valid absolute URL.`);
  }
}

function validateReturnTo(returnToInput: string): string {
  let returnTo: URL;
  try {
    returnTo = new URL(returnToInput);
  } catch {
    throw new Error('Google Drive OAuth client redirect URI must be an absolute URL.');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(returnTo.hostname);
  if (returnTo.username || returnTo.password || returnTo.hash
    || (returnTo.protocol !== 'https:' && !(returnTo.protocol === 'http:' && loopback))) {
    throw new Error('Google Drive OAuth client redirect URI must be an HTTPS URL (loopback HTTP is for local development only).');
  }
  return returnTo.toString();
}

async function verifiedPrincipal(security: GoogleDriveOAuthSecurity): Promise<{
  userId: string; sessionId: string; clientRedirectUri: string;
}> {
  if (!security || typeof security.verifyLuthPrincipal !== 'function') {
    throw new Error('A server-side Luth principal verifier is required for Google Drive authorization.');
  }
  const principal = await security.verifyLuthPrincipal();
  if (!principal || !String(principal.userId || '').trim() || !String(principal.sessionId || '').trim()) {
    throw new Error('Google Drive authorization requires a verified Luth principal and session.');
  }
  const clientRedirectUri = validateReturnTo(String(principal.clientRedirectUri || ''));
  return {
    userId: principal.userId.trim(),
    sessionId: principal.sessionId.trim(),
    clientRedirectUri,
  };
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return bytesToBase64Url(new Uint8Array(digest));
}

async function derivePkceVerifier(state: GoogleDriveAuthorizationState, secret: string): Promise<string> {
  // HMAC output is a 43-character RFC 7636 verifier. The signed state does not
  // expose it, and the verifier never leaves the server-owned callback.
  return signPayload(`google-drive-pkce-v1:${state.nonce}:${state.sessionId}`, secret);
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (a[index] || 0) ^ (b[index] || 0);
  }
  return difference === 0;
}

function randomNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return bytesToBase64Url(bytes);
}

async function resolveConfig(query: OAuthQuery): Promise<GoogleDriveSystemOAuthConfiguration> {
  return getSystemGoogleOAuthConfiguration(query);
}

/** Begin an OAuth intent at the central broker, after server-side Luth verification.
 * The browser caller's origin is NOT required to be the Google callback origin.
 * The client-specific return URL must match the Luth-verified client redirect exactly.
 */
export async function createGoogleDriveAuthorizationRequest(
  input: { returnTo: string; callbackOrigin?: string; userId?: string },
  query: OAuthQuery,
  security: GoogleDriveOAuthSecurity,
): Promise<GoogleDriveAuthorizationRequest> {
  const principal = await verifiedPrincipal(security);
  const config = await resolveConfig(query);
  const callbackOrigin = safeOrigin(config.redirectUri, 'system redirect URI');
  const returnTo = validateReturnTo(input.returnTo);
  if (returnTo !== principal.clientRedirectUri) {
    throw new Error('Google Drive OAuth client redirect is not bound to the verified Luth session.');
  }

  const issuedAt = Date.now();
  const state: GoogleDriveAuthorizationState = {
    userId: principal.userId,
    // Only an opaque HMAC binding is exposed in the signed state and
    // durable intent row; the actual Luth session identifier remains server-side.
    sessionId: await signPayload(`google-drive-session-v1:${principal.sessionId}`, config.stateSecret),
    returnTo,
    callbackOrigin,
    nonce: randomNonce(),
    issuedAt,
    expiresAt: issuedAt + STATE_TTL_MS,
  };
  const payload = bytesToBase64Url(encoder.encode(JSON.stringify(state)));
  const signature = await signPayload(payload, config.stateSecret);
  const signedState = `${payload}.${signature}`;
  const stateHash = await sha256Base64Url(signedState);
  // Storage is durable and atomic. Missing migrations fail closed; never
  // substitute an isolate-local nonce cache or accept a self-signed replay.
  const inserted = await query(
    `INSERT INTO public."ultrst-google-oauth-intents"
       (state_hash, user_id, session_id, client_redirect_uri, expires_at)
     VALUES ($1, $2, $3, $4, to_timestamp($5 / 1000.0))
     ON CONFLICT (state_hash) DO NOTHING
     RETURNING state_hash`,
    [stateHash, state.userId, state.sessionId, state.returnTo, state.expiresAt],
  );
  if (inserted.rows.length !== 1) throw new Error('Google Drive authorization intent could not be persisted.');

  const verifier = await derivePkceVerifier(state, config.stateSecret);
  const challenge = await GoogleDriveWorkspaceService.createPkceCodeChallenge(verifier);
  const authorizationUrl = GoogleDriveWorkspaceService.createAuthorizationUrl(
    { clientId: config.clientId, redirectUri: config.redirectUri },
    signedState,
    [GOOGLE_DRIVE_WORKSPACE_SCOPE],
    challenge,
  );
  return {
    authorizationUrl,
    state: signedState,
    nonce: state.nonce,
    expiresAt: new Date(state.expiresAt).toISOString(),
  };
}

/** Verify the broker callback state, nonce cookie, verified Luth session and exact
 * client redirect binding. This validation does NOT consume the intent.
 */
export async function verifyGoogleDriveAuthorizationState(
  input: { state: string; nonceCookie: string; callbackOrigin: string },
  query: OAuthQuery,
  security: GoogleDriveOAuthSecurity,
): Promise<GoogleDriveAuthorizationState> {
  const config = await resolveConfig(query);
  const parts = String(input.state || '').split('.');
  if (parts.length !== 2) throw new Error('Google Drive OAuth state is malformed.');
  const [payload, signature] = parts;
  if (!await verifyPayload(payload, signature, config.stateSecret)) {
    throw new Error('Google Drive OAuth state signature is invalid.');
  }
  let parsed: GoogleDriveAuthorizationState;
  try {
    parsed = JSON.parse(decoder.decode(base64UrlToBytes(payload)));
  } catch {
    throw new Error('Google Drive OAuth state payload is invalid.');
  }
  const callbackOrigin = safeOrigin(input.callbackOrigin, 'callback origin');
  const configuredCallbackOrigin = safeOrigin(config.redirectUri, 'redirect URI');
  if (!parsed || parsed.callbackOrigin !== callbackOrigin || callbackOrigin !== configuredCallbackOrigin) {
    throw new Error('Google Drive OAuth callback origin does not match the system broker.');
  }
  if (!parsed.userId || !parsed.sessionId || !parsed.nonce
    || !Number.isFinite(parsed.issuedAt) || !Number.isFinite(parsed.expiresAt)) {
    throw new Error('Google Drive OAuth state is missing required authorization context.');
  }
  if (parsed.expiresAt < Date.now() || parsed.issuedAt > Date.now() + 30_000
    || parsed.expiresAt - parsed.issuedAt > STATE_TTL_MS || parsed.issuedAt > parsed.expiresAt) {
    throw new Error('Google Drive OAuth state has expired. Restart the connection flow.');
  }
  if (!constantTimeEqual(parsed.nonce, String(input.nonceCookie || ''))) {
    throw new Error('Google Drive OAuth nonce validation failed. Restart the connection flow.');
  }
  const principal = await verifiedPrincipal(security);
  const expectedSessionBinding = await signPayload(
    `google-drive-session-v1:${principal.sessionId}`, config.stateSecret,
  );
  if (!constantTimeEqual(parsed.userId, principal.userId)
    || !constantTimeEqual(parsed.sessionId, expectedSessionBinding)
    || validateReturnTo(parsed.returnTo) !== principal.clientRedirectUri) {
    throw new Error('Google Drive OAuth state is not bound to the verified Luth principal and client.');
  }
  return parsed;
}

/**
 * Central broker callback: verify identity/nonce, atomically consume the
 * stored intent, then exchange the code. Replay and duplicate callbacks fail.
 */
export async function completeGoogleDriveAuthorizationCallback(
  input: { state: string; nonceCookie: string; callbackOrigin: string; code: string },
  query: OAuthQuery,
  security: GoogleDriveOAuthSecurity,
): Promise<{ connection: PublicStorageConnection; returnTo: string }> {
  const authorization = await verifyGoogleDriveAuthorizationState(input, query, security);
  if (!String(input.code || '').trim()) {
    throw new Error('Google Drive authorization code is required.');
  }
  const digest = await sha256Base64Url(input.state);
  const consumed = await query(
    `UPDATE public."ultrst-google-oauth-intents"
     SET consumed_at = NOW()
     WHERE state_hash = $1 AND user_id = $2 AND session_id = $3
       AND client_redirect_uri = $4 AND consumed_at IS NULL AND expires_at > NOW()
     RETURNING state_hash`,
    [digest, authorization.userId, authorization.sessionId, authorization.returnTo],
  );
  if (consumed.rows.length !== 1) throw new Error('Google Drive OAuth intent expired, was replayed, or is not authorized.');
  const config = await resolveConfig(query);
  const verifier = await derivePkceVerifier(authorization, config.stateSecret);
  const connection = await completeGoogleDriveAuthorization(authorization.userId, input.code, query, verifier);
  return { connection, returnTo: authorization.returnTo };
}
