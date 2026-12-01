# Luth public authentication contract — origin-free app sessions

**Status: required issuer update.** The Kloks framework (3.0.35+) implements
this contract from the client side. The currently deployed Luth build still
runs the retired origin-registry model and rejects conforming clients, so
Skipo apps cannot complete login until the issuer is updated.

## Model

Luth is the single identity and OAuth authority for every Skipo app.

- **No deployment origins are ever saved or checked at Luth.** Desktop apps
  have no public URLs; web apps change origins freely. The only origin ever
  associated with a client is the `redirect_uri` it registers for itself via
  anonymous Dynamic Client Registration — a per-client OAuth binding, not a
  registry row.
- **No consent dialog for framework clients.** A client created through
  anonymous RFC 7591 DCR with `token_endpoint_auth_method: 'none'`, a single
  verified `redirect_uri`, and `grant_types: ['authorization_code','refresh_token']`
  is a first-party framework client: the authorization endpoint must complete
  silently (authentication form + `prompt=login` re-auth are fine; an
  "Allow <app>" interstitial is not).
- **Sessions bind to `clientId` + user + session** — never to an origin.

## Endpoint contract (all under the issuer origin)

### `POST /api/auth/oauth2/register` — already conforming

Anonymous RFC 7591 public DCR. Verified live. Returns `client_id`,
`token_endpoint_auth_method: 'none'`, the single registered `redirect_uris[0]`,
and `grant_types`.

### `POST /api/app-session/v1/seal` — must change

Request: `Authorization: Bearer <access token issued by Luth>` and JSON body
`{ clientId, refreshToken? }`. **No `origin` field.**

- MUST NOT require, read, validate, or store an `origin`.
- MUST verify the bearer access token was issued by this issuer to
  `clientId` (the dynamically registered public client).
- Response 200: `{ envelope, expiresAt, systemDatabase? }` where `envelope`
  matches `s1.<16 alnum id>.<signature>` and is <= 3500 chars.
- Failure: `{ error: '<UPPERCASE_REASON>' }` with a sanitized reason.

### `POST /api/app-session/v1/inspect` — must change

Request body `{ envelope }` (no `origin`). Response 200:
`{ authenticated: true, user: { id, email, ... }, session: { id, expiresAt }, envelope?, systemDatabase? }`
or 401 when absent/invalid. Rotated envelopes are returned in `envelope`.

### `POST /api/app-session/v1/revoke` — must change

Request body `{ envelope }` (no `origin`). Response `{ success: true }`.

### `POST /api/storage/connections/google/connect` — must change

Request: either `Authorization: Bearer <access token>` with body
`{ returnTo }`, or body `{ envelope, returnTo }` (no `origin`).
Response: `{ success: true, authorizationUrl, expiresAt, envelope? }` where
`authorizationUrl` is an issuer-origin
`/api/storage/connections/google/start?state=…` handoff URL. The Google
callback remains Luth-hosted; `returnTo` must match the calling client's
registered `redirect_uri` origin.

## Acceptance probes (must all pass on the deployed issuer)

1. `POST /api/auth/oauth2/register` with a fresh public-client payload → 201
   with `client_id` and `token_endpoint_auth_method: 'none'`.
2. Drive the authorization-code + S256 PKCE flow for that client with a test
   user. The authorization endpoint must complete **without rendering a
   consent/allow interstitial**.
3. Exchange the code at `/api/auth/oauth2/token`.
4. `POST /api/app-session/v1/seal` with `Authorization: Bearer <access token>`
   and body `{ clientId }` (no origin) → 200 `{ envelope, expiresAt }`.
   Currently fails with `INVALID_APPLICATION_ORIGIN` on the deployed build.
5. `POST /api/app-session/v1/inspect` with `{ envelope }` → 200
   `{ authenticated: true, user, session }`.
6. `POST /api/app-session/v1/revoke` with `{ envelope }` → `{ success: true }`.

## Retired behaviors to remove from the deployed build

- `GET /api/app-session/v1/client?appId&origin` origin-keyed official-client
  lookup (may remain temporarily for old deployed app builds, but no new
  client may depend on it).
- `INVALID_APPLICATION_ORIGIN` origin requirement in `seal`.
- `OFFICIAL_OAUTH_TOKEN_INVALID` rejection of dynamically registered public
  clients in `seal`.
- Consent interstitials for anonymous-DCR framework clients.
