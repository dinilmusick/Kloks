import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  completeGoogleDriveAuthorization,
} from './storageConnectionCore.js';
import {
  completeGoogleDriveAuthorizationCallback,
  createGoogleDriveAuthorizationRequest,
  verifyGoogleDriveAuthorizationState,
  type GoogleDriveOAuthSecurity,
} from './googleDriveOAuthCore.js';

vi.mock('./storageConnectionCore.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./storageConnectionCore.js')>();
  return {
    ...original,
    completeGoogleDriveAuthorization: vi.fn(async (userId: string, code: string, _query: unknown, verifier: string) => {
      if (!userId || !code || !/^[A-Za-z0-9_-]{43}$/.test(verifier)) throw new Error('invalid exchange');
      return { id: 'encrypted-connection-1', provider: 'google_drive', label: 'Google account', googleAccountId: 'google-account-1' };
    }),
  };
});

const BROKER = 'https://broker.example.test';
const REDIRECT = BROKER + '/api/storage/google/callback';
const CLIENT_A = 'https://app-one.example.test/workspace/oauth-complete';
const CLIENT_B = 'https://app-two.example.test/workspace/oauth-complete';
const SECRET = 'dedicated-google-drive-state-signing-secret-32-characters';

function luth(userId = 'luth-user-a', sessionId = 'session-a', clientRedirectUri = CLIENT_A): GoogleDriveOAuthSecurity {
  return {
    verifyLuthPrincipal: vi.fn(async () => ({ userId, sessionId, clientRedirectUri })),
  };
}
function mockStore() {
  const intents = new Map<string, { owner: string; session: string; redirect: string; expires: number; consumed: boolean }>();
  const sqlCalls: string[] = [];
  let exchanges = 0;
  let failWrites = false;
  const query = async (sql: string, params: unknown[] = []) => {
    sqlCalls.push(sql);
    if (sql.includes('SELECT id, credentials')) {
      return { rows: [{
        id: 'system',
        credentials: { googleDriveOAuth: {
          clientId: 'system-owned-client',
          clientSecret: 'private-oauth-client-secret',
          redirectUri: REDIRECT,
          stateSecret: SECRET,
          // This legacy field is ignored; no static return-origin registry.
          allowedReturnOrigins: ['https://legacy-unrelated.example.test'],
        } },
      }] };
    }
    if (sql.includes('INSERT INTO public."ultrst-google-oauth-intents"')) {
      if (failWrites) throw new Error('database unavailable');
      const [hash, owner, session, redirect, expires] = params as [string, string, string, string, number];
      if (intents.has(hash)) return { rows: [] };
      intents.set(hash, { owner, session, redirect, expires, consumed: false });
      return { rows: [{ state_hash: hash }] };
    }
    if (sql.includes('UPDATE public."ultrst-google-oauth-intents"')) {
      if (failWrites) throw new Error('database unavailable');
      const [hash, owner, session, redirect] = params as string[];
      const intent = intents.get(hash);
      if (!intent || intent.consumed || intent.expires <= Date.now()
        || intent.owner !== owner || intent.session !== session || intent.redirect !== redirect) {
        return { rows: [] };
      }
      intent.consumed = true;
      exchanges += 1;
      return { rows: [{ state_hash: hash }] };
    }
    return { rows: [] };
  };
  return {
    query,
    sqlCalls,
    intents,
    get exchanges() { return exchanges; },
    failWrites() { failWrites = true; },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('central Google Drive broker intent and replay contract', () => {
  it('uses one system callback for a separate application origin and binds the exact Luth client redirect', async () => {
    const store = mockStore();
    const req = await createGoogleDriveAuthorizationRequest(
      { returnTo: CLIENT_A, callbackOrigin: 'https://app-one.example.test', userId: 'forged-user' },
      store.query, luth(),
    );
    const url = new URL(req.authorizationUrl);
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(url.searchParams.get('client_id')).toBe('system-owned-client');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get('state')).toBe(req.state);
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive');
    expect(url.searchParams.get('prompt')).toBe('select_account consent');
    expect(url.searchParams.has('login_hint')).toBe(false);
    const verified = await verifyGoogleDriveAuthorizationState({
      state: req.state, nonceCookie: req.nonce, callbackOrigin: BROKER,
    }, store.query, luth());
    expect(verified.userId).toBe('luth-user-a');
    expect(verified.sessionId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(verified.sessionId).not.toBe('session-a');
    expect(atob(req.state.split('.')[0].replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(req.state.split('.')[0].length / 4) * 4, '='))).not.toContain('session-a');
    expect(verified.returnTo).toBe(CLIENT_A);
    expect(verified.callbackOrigin).toBe(BROKER);
    expect(store.intents.size).toBe(1);
    expect(store.exchanges).toBe(0);
  });

  it('consumes state exactly once before exchanging a code, including duplicate simultaneous callbacks', async () => {
    const store = mockStore();
    const req = await createGoogleDriveAuthorizationRequest({ returnTo: CLIENT_A }, store.query, luth());
    const input = { state: req.state, nonceCookie: req.nonce, callbackOrigin: BROKER, code: 'provider-code' };
    const results = await Promise.allSettled([
      completeGoogleDriveAuthorizationCallback(input, store.query, luth()),
      completeGoogleDriveAuthorizationCallback(input, store.query, luth()),
    ]);
    const accepted = results.filter((result) => result.status === 'fulfilled');
    const denied = results.filter((result) => result.status === 'rejected');
    expect(accepted).toHaveLength(1);
    expect(denied).toHaveLength(1);
    expect(accepted[0]).toMatchObject({ value: { returnTo: CLIENT_A, connection: { id: 'encrypted-connection-1' } } });
    expect(store.exchanges).toBe(1);
    expect(vi.mocked(completeGoogleDriveAuthorization)).toHaveBeenCalledTimes(1);
    const firstCall = vi.mocked(completeGoogleDriveAuthorization).mock.calls[0];
    expect(firstCall[0]).toBe('luth-user-a');
    expect(firstCall[3]).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('rejects invalid nonce, forged payload, and missing code before consuming intent', async () => {
    const store = mockStore();
    const req = await createGoogleDriveAuthorizationRequest({ returnTo: CLIENT_A }, store.query, luth());
    const input = { state: req.state, nonceCookie: req.nonce, callbackOrigin: BROKER, code: 'provider-code' };
    await expect(completeGoogleDriveAuthorizationCallback({ ...input, nonceCookie: 'wrong' }, store.query, luth()))
      .rejects.toThrow(/nonce validation failed/i);
    const [signedPayload, signature] = req.state.split('.');
    const forgedState = signedPayload + '.' + (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
    await expect(completeGoogleDriveAuthorizationCallback({ ...input, state: forgedState }, store.query, luth()))
      .rejects.toThrow(/signature is invalid/i);
    await expect(completeGoogleDriveAuthorizationCallback({ ...input, code: '' }, store.query, luth()))
      .rejects.toThrow(/code is required/i);
    expect(store.exchanges).toBe(0);
    expect(vi.mocked(completeGoogleDriveAuthorization)).not.toHaveBeenCalled();
  });

  it('denies cross-user, cross-session, and client-redirect substitution', async () => {
    const store = mockStore();
    const req = await createGoogleDriveAuthorizationRequest({ returnTo: CLIENT_A }, store.query, luth());
    const input = { state: req.state, nonceCookie: req.nonce, callbackOrigin: BROKER, code: 'provider-code' };
    for (const adversary of [luth('luth-user-b'), luth('luth-user-a', 'session-b'), luth('luth-user-a', 'session-a', CLIENT_B)]) {
      await expect(completeGoogleDriveAuthorizationCallback(input, store.query, adversary))
        .rejects.toThrow(/not bound to the verified Luth principal/i);
    }
    expect(store.exchanges).toBe(0);
  });

  it('does not allow a caller to supply a return URL other than the Luth-verified client URI', async () => {
    const store = mockStore();
    await expect(createGoogleDriveAuthorizationRequest({ returnTo: CLIENT_B }, store.query, luth()))
      .rejects.toThrow(/not bound to the verified Luth session/i);
    await expect(createGoogleDriveAuthorizationRequest({ returnTo: 'https://app-one.example.test.evil.test/cb' }, store.query, luth()))
      .rejects.toThrow(/not bound to the verified Luth session/i);
    await expect(createGoogleDriveAuthorizationRequest({ returnTo: 'javascript:alert(1)' }, store.query, luth()))
      .rejects.toThrow(/HTTPS URL/i);
    await expect(createGoogleDriveAuthorizationRequest({ returnTo: CLIENT_A }, store.query, {} as any))
      .rejects.toThrow(/server-side Luth principal verifier/i);
    expect(store.intents.size).toBe(0);
  });

  it('rejects expired state and a mismatched broker callback origin', async () => {
    const store = mockStore();
    const req = await createGoogleDriveAuthorizationRequest({ returnTo: CLIENT_A }, store.query, luth());
    await expect(verifyGoogleDriveAuthorizationState({
      state: req.state, nonceCookie: req.nonce, callbackOrigin: 'https://app-one.example.test',
    }, store.query, luth())).rejects.toThrow(/system broker/i);
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60 * 1000);
    try {
      await expect(completeGoogleDriveAuthorizationCallback({
        state: req.state, nonceCookie: req.nonce, callbackOrigin: BROKER, code: 'provider-code',
      }, store.query, luth())).rejects.toThrow(/expired/i);
    } finally {
      spy.mockRestore();
    }
  });

  it('denies authorization when durable intent storage fails closed', async () => {
    const store = mockStore();
    store.failWrites();
    await expect(createGoogleDriveAuthorizationRequest({ returnTo: CLIENT_A }, store.query, luth()))
      .rejects.toThrow(/database unavailable/i);
    expect(vi.mocked(completeGoogleDriveAuthorization)).not.toHaveBeenCalled();
  });

  it('isolates concurrent states for two Luth users and separate application clients', async () => {
    const store = mockStore();
    const a = await createGoogleDriveAuthorizationRequest({ returnTo: CLIENT_A }, store.query, luth());
    const b = await createGoogleDriveAuthorizationRequest({ returnTo: CLIENT_B }, store.query, luth('luth-user-b', 'session-b', CLIENT_B));
    expect(a.state).not.toBe(b.state);
    expect(store.intents.size).toBe(2);
    const ra = await completeGoogleDriveAuthorizationCallback({
      state: a.state, nonceCookie: a.nonce, callbackOrigin: BROKER, code: 'a-code',
    }, store.query, luth());
    const rb = await completeGoogleDriveAuthorizationCallback({
      state: b.state, nonceCookie: b.nonce, callbackOrigin: BROKER, code: 'b-code',
    }, store.query, luth('luth-user-b', 'session-b', CLIENT_B));
    expect(ra.returnTo).toBe(CLIENT_A);
    expect(rb.returnTo).toBe(CLIENT_B);
    expect(vi.mocked(completeGoogleDriveAuthorization).mock.calls.map((call) => call[0]))
      .toEqual(['luth-user-a', 'luth-user-b']);
  });
});
