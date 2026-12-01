---
"@ultrst-armada/kloks": patch
---

**Origin-free Luth authentication.** `PortableBff` no longer performs the
origin-keyed `GET /api/app-session/v1/client?appId&origin` official-client
lookup; anonymous RFC 7591 public Dynamic Client Registration at
`/api/auth/oauth2/register` is the only registration path. The `origin` field
has been removed from the Luth app-session `seal`, `inspect`, `revoke` and
Google Drive `connect` payloads: Luth never stores or checks deployed
application origins, and binds app sessions to `clientId` + user + session
instead. Any Skipo app — web or desktop, with or without a public URL — can
authenticate from any origin.
