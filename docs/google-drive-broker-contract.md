# Kloks Google Drive broker and workspace-root contract

## Runtime owners

- **Luth** is the sole ULTRST identity issuer. A server-side Luth session verifier must return `{ userId, sessionId, clientRedirectUri }` after authenticating the user **and** resolving the *exact* redirect URI for the requesting client. Request JSON is not an authority for those fields.
- **Luth** is also the sole Google Drive OAuth broker host. It owns the one HTTPS Google callback (`<luth-origin>/api/storage/connections/google/callback`), the Google OAuth client configuration in `public."ultrst-credentials"` under `googleDriveOAuth`, the HTTP-only nonce cookie, and application of the SQL migration in `packages/backend/migrations/20261123_google_drive_oauth_intents.sql`. That exact callback URI is the only redirect URI registered with Google Cloud Console, and it is the only valid value of `system.googleDriveOAuth.redirectUri`.
- **SRKL** is a first-party application like Aiko or Kone. It consumes the same Luth-hosted broker through the shared Kloks modules and is never a Google OAuth redirect target. SRKL later stores ecosystem account credentials only; it does not broker Google OAuth for other apps.
- **Kloks** owns signed OAuth intent validation, PKCE challenge/verifier, durable one-time consumption, token exchange, encrypted owner-bound connections and Drive operations. Floks/Skipo are UI callers; they never receive Google access/refresh tokens.

## Google Cloud Console registration (redirect_uri_mismatch)

Google rejects the consent screen with `Error 400: redirect_uri_mismatch` whenever the `redirect_uri` in the authorization request is not on the OAuth client's authorized list. Because every application funnels through Luth, exactly one URI must be registered on the OAuth 2.0 client that matches the configured `client_id`:

1. Google Cloud Console → APIs & Services → Credentials → the OAuth 2.0 Client ID named in `system.googleDriveOAuth.clientId` → **Authorized redirect URIs** → add `https://<luth-origin>/api/storage/connections/google/callback`.
2. Set `public."ultrst-credentials"` (id=`system`) → `googleDriveOAuth.redirectUri` to that exact same URI. Do not register or store per-app origins (Aiko, SRKL, Kone, …) or the retired SRKL broker path; Google only ever sees the Luth callback.
3. Both values must match byte for byte (scheme, host, path, no trailing slash), otherwise the consent screen fails before any Kloks code runs.

## Portable public service

Import the broker from **`@ultrst-armada/kloks/backend/storage-broker`** (also `@kloks/backend/storage-broker` for the workspace package). The existing `backend/storage-workspace` entrypoint continues to export the Fetch-based `GoogleDriveWorkspaceService` only. The generic `StorageServiceFacade` intentionally denies the legacy unverified Google OAuth operations; callers must use the verified broker.

```ts
type GoogleDriveOAuthSecurity = {
  verifyLuthPrincipal(): Promise<{
    userId: string; sessionId: string; clientRedirectUri: string;
  }>;
};

createGoogleDriveAuthorizationRequest(
  { returnTo: clientRedirectUri },
  systemQuery,
  { verifyLuthPrincipal },
): Promise<{
  authorizationUrl: string; state: string; nonce: string; expiresAt: string;
}>;

completeGoogleDriveAuthorizationCallback(
  { state, nonceCookie, callbackOrigin: new URL(systemConfig.redirectUri).origin, code },
  systemQuery,
  { verifyLuthPrincipal },
): Promise<{ connection: PublicStorageConnection; returnTo: string }>;

listGoogleDriveFoldersForConnection(userId, connectionId, parentFolderId?, query?);
selectGoogleDriveRootFolder(userId, connectionId, folderId, query?);
createGoogleDriveWorkspaceClient(userId, connectionId, query, workspaceRootFolderId);
```

### Broker HTTP integration

1. Verify the current Luth principal and registered client redirect using server-side Luth APIs. Supply a verifier callback that returns those server-verified values. Do not derive them from request body, `Origin` or `Referer`.
2. Call `createGoogleDriveAuthorizationRequest` on the broker host. It always uses the system-configured Google redirect URI, regardless of the requesting application's origin. Exact return URI must match the Luth-verified `clientRedirectUri`; there is no `allowedReturnOrigins` list.
3. Set `nonce` as an HttpOnly, Secure, SameSite=Lax, path-bound short-lived cookie on the broker origin; redirect the browser to `authorizationUrl`. Never include the nonce in a URL or a browser-readable JSON response.
4. On the **same broker origin** and Luth session, read Google `code` / `state` and the HttpOnly nonce cookie; call `completeGoogleDriveAuthorizationCallback` with the same server-side verifier. Expired/forged/mismatched/replayed states are rejected before Google token exchange. Clear the nonce cookie after callback.
5. Redirect to `returnTo` **only after** successful completion. Never interpolate an arbitrary request `returnTo` into a post-authorization redirect. Prefer a server-delivered one-time completion handle so no Google credential or other secret appears in the redirect.

The pending intent table is needed for cross-instance replay resistance: the callback atomically transitions `consumed_at` before token exchange. If the database is unavailable, OAuth fails closed. A completed but failed token exchange consumes the intent; start a new flow. Clean up expired intents under system maintenance.

### Storage ownership

Connections belong to the Luth user and hold Google identity and encrypted tokens. Existing AES-GCM envelopes and legacy `googleRootFolderId` fields are preserved for backward compatibility, but **new folder selection does not mutate a connection**. The chosen folder is written into `workspace.googleRootFolderId` by canonical workspace creation. Multiple workspaces can point to different folders under the *same* connection. Runtime operations must resolve the persisted workspace + owner + connection, never accept a caller-specified root as authorization.

Use `writeUserWorkspaceStorageFile`, `readUserWorkspaceStorageFile`, `deleteUserWorkspaceStorageFile`, `listUserWorkspaceStorageFiles` for workspace file IO. These require server-verified owner credentials and independently check persisted workspace association. Content remains `Uint8Array` for binary files.

### Verification and release gates

Run focused Vitest tests, the full TypeScript typecheck/build, emitted package export closure, and at least one live Luth → broker → Google consent → Drive sync test per independently deployed client. Negative checks must include two users, two roots for one Google account, invalid state, replay, session swap, mismatched redirect, expired token, unsafe paths and cross-owner denial. Fixture-only tests are not live Google certification. A PR must be independently reviewed before final ATAX verification.
