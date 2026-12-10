-- 0052_a2a_oauth_state_ledger (v2-scope agents-t11, QA r1): the single-use ledger of the `state` of the per-user OAuth flow of A2A agents.
-- The state is sealed (AES-256-GCM, server/a2aOauth.ts) and bound to the user and the browser; "used once" must hold on EVERY replica that shares the
-- sealing key, so the ledger is a row, not a Map in one process. A callback consumes its state with ONE statement (INSERT ... ON CONFLICT DO NOTHING
-- on the primary key): the one that inserts wins, a replay inserts nothing.
--
-- The row is `sha256(nonce)` and an expiry, nothing else: no e-mail, no token, no code, and the nonce cannot be recovered from the digest. There is nothing
-- per-user to isolate, so the policies are about what the app role may do with a ledger, not whose it is: any identified request may INSERT a row that
-- expires within the hour (state lives 10 minutes) and read the rows (Postgres applies the SELECT policy to the proposed row of an ON CONFLICT insert, so
-- an identified reader must pass it); a request with no identity sees nothing; no row can be UPDATEd; and only EXPIRED rows can be DELETEd, which is the
-- cleanup (every consume deletes the expired rows first, so the table holds about ten minutes of flows).
-- ENABLE + FORCE (no definer function reads it). Policies are prefixed aipag_ (0003's aip\_ drop loop does not touch them). DDL only; idempotent.
-- Down: 0052_a2a_oauth_state_ledger.down.sql.

CREATE TABLE IF NOT EXISTS ai_prism.a2a_oauth_states (
  state_id TEXT PRIMARY KEY CHECK (state_id ~ '^[0-9a-f]{64}$'),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $up$
DECLARE
  me constant text := '(SELECT NULLIF(current_setting(''app.user_email'', true), ''''))';
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS aipag_oauth_state_insert ON ai_prism.a2a_oauth_states';
  EXECUTE format('CREATE POLICY aipag_oauth_state_insert ON ai_prism.a2a_oauth_states FOR INSERT WITH CHECK (%s IS NOT NULL AND expires_at <= now() + interval ''1 hour'')', me);
  EXECUTE 'DROP POLICY IF EXISTS aipag_oauth_state_read ON ai_prism.a2a_oauth_states';
  EXECUTE format('CREATE POLICY aipag_oauth_state_read ON ai_prism.a2a_oauth_states FOR SELECT USING (%s IS NOT NULL)', me);
  EXECUTE 'DROP POLICY IF EXISTS aipag_oauth_state_expired_delete ON ai_prism.a2a_oauth_states';
  EXECUTE 'CREATE POLICY aipag_oauth_state_expired_delete ON ai_prism.a2a_oauth_states FOR DELETE USING (expires_at < now())';
END
$up$;

ALTER TABLE ai_prism.a2a_oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.a2a_oauth_states FORCE ROW LEVEL SECURITY;
