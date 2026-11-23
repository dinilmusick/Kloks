-- Canonical ULTRST system database (Neon/Postgres), NOT the ATAX ledger.
-- Apply once before enabling the central Google Drive broker.
-- Intents contain no Google access tokens, refresh tokens or PKCE verifiers.
CREATE TABLE IF NOT EXISTS public."ultrst-google-oauth-intents" (
  state_hash text PRIMARY KEY CHECK (length(state_hash) = 43),
  user_id text NOT NULL,
  session_id text NOT NULL,
  client_redirect_uri text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ultrst_google_oauth_intents_expiry_idx
  ON public."ultrst-google-oauth-intents" (expires_at);

-- This is a server-only system table. Its operations must run through a
-- private, server-side database credential, never an end-user SQL/Data API.
REVOKE ALL ON TABLE public."ultrst-google-oauth-intents" FROM PUBLIC;
ALTER TABLE public."ultrst-google-oauth-intents" ENABLE ROW LEVEL SECURITY;
-- No browser-facing policies: authenticated/anon roles cannot read/modify it.
