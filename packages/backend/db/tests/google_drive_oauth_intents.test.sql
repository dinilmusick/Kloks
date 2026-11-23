-- Disposable PostgreSQL integration proof of the durable OAuth intent schema.
-- No production secrets, Luth records, or Google credentials are used.
\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE
  intent_count integer;
  consumed_count integer;
BEGIN
  SELECT count(*) INTO intent_count
  FROM pg_class WHERE oid='public."ultrst-google-oauth-intents"'::regclass AND relrowsecurity;
  IF intent_count <> 1 THEN
    RAISE EXCEPTION 'Google OAuth intents table must enforce RLS';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='ultrst-google-oauth-intents'
  ) THEN
    RAISE EXCEPTION 'Google OAuth intents must not expose user-facing RLS policies';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.table_privileges
    WHERE table_schema='public' AND table_name='ultrst-google-oauth-intents'
      AND grantee='PUBLIC'
  ) THEN
    RAISE EXCEPTION 'PUBLIC table access is not revoked';
  END IF;

  INSERT INTO public."ultrst-google-oauth-intents"
    (state_hash, user_id, session_id, client_redirect_uri, expires_at)
  VALUES
    (repeat('a', 43), 'verified-user-a', 'session-a', 'https://client.example.test/callback', NOW() + INTERVAL '10 minutes'),
    (repeat('b', 43), 'verified-user-b', 'session-b', 'https://second.example.test/callback', NOW() + INTERVAL '10 minutes'),
    (repeat('c', 43), 'verified-user-a', 'expired-session', 'https://client.example.test/callback', NOW() - INTERVAL '1 minute');

  UPDATE public."ultrst-google-oauth-intents"
    SET consumed_at=NOW()
    WHERE state_hash=repeat('a',43) AND user_id='verified-user-b'
      AND session_id='session-a' AND consumed_at IS NULL AND expires_at>NOW();
  GET DIAGNOSTICS consumed_count = ROW_COUNT;
  IF consumed_count <> 0 THEN RAISE EXCEPTION 'Cross-owner callback succeeded'; END IF;

  UPDATE public."ultrst-google-oauth-intents"
    SET consumed_at=NOW()
    WHERE state_hash=repeat('a',43) AND user_id='verified-user-a'
      AND session_id='wrong-session' AND consumed_at IS NULL AND expires_at>NOW();
  GET DIAGNOSTICS consumed_count = ROW_COUNT;
  IF consumed_count <> 0 THEN RAISE EXCEPTION 'Cross-session callback succeeded'; END IF;

  UPDATE public."ultrst-google-oauth-intents"
    SET consumed_at=NOW()
    WHERE state_hash=repeat('a',43) AND user_id='verified-user-a'
      AND session_id='session-a' AND client_redirect_uri='https://wrong.example.test/callback'
      AND consumed_at IS NULL AND expires_at>NOW();
  GET DIAGNOSTICS consumed_count = ROW_COUNT;
  IF consumed_count <> 0 THEN RAISE EXCEPTION 'Redirect substitution succeeded'; END IF;

  UPDATE public."ultrst-google-oauth-intents"
    SET consumed_at=NOW()
    WHERE state_hash=repeat('c',43) AND user_id='verified-user-a'
      AND session_id='expired-session' AND consumed_at IS NULL AND expires_at>NOW();
  GET DIAGNOSTICS consumed_count = ROW_COUNT;
  IF consumed_count <> 0 THEN RAISE EXCEPTION 'Expired intent succeeded'; END IF;

  UPDATE public."ultrst-google-oauth-intents"
    SET consumed_at=NOW()
    WHERE state_hash=repeat('a',43) AND user_id='verified-user-a'
      AND session_id='session-a' AND client_redirect_uri='https://client.example.test/callback'
      AND consumed_at IS NULL AND expires_at>NOW();
  GET DIAGNOSTICS consumed_count = ROW_COUNT;
  IF consumed_count <> 1 THEN RAISE EXCEPTION 'First valid callback failed'; END IF;

  UPDATE public."ultrst-google-oauth-intents"
    SET consumed_at=NOW()
    WHERE state_hash=repeat('a',43) AND user_id='verified-user-a'
      AND session_id='session-a' AND client_redirect_uri='https://client.example.test/callback'
      AND consumed_at IS NULL AND expires_at>NOW();
  GET DIAGNOSTICS consumed_count = ROW_COUNT;
  IF consumed_count <> 0 THEN RAISE EXCEPTION 'Replay succeeded'; END IF;

  SELECT count(*) INTO intent_count
  FROM public."ultrst-google-oauth-intents"
  WHERE state_hash=repeat('b',43) AND consumed_at IS NULL;
  IF intent_count <> 1 THEN RAISE EXCEPTION 'Other user intent was mutated'; END IF;
END
$$;
ROLLBACK;
