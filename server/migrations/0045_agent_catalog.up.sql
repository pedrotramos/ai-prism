-- 0045_agent_catalog (v2-scope agents-t2, design-agents §6.3, security §6.6): the catalog of external agents (A2A hosts and Unity Gateway
-- agent services) that the Agents tab lists and the chat offers as tools, and the three per-user tables that go with calling them.
--
-- agent_catalog      global, curated by an admin: every signed-in user READS it, only an admin (identity + flag) writes it. A new entry is OFF
--                    (enabled = false) until an admin turns it on. The row holds how to reach the agent (card_url, never a credential), which
--                    credential kind it takes (auth_strategy) and a bounded public copy of its card. The rule of tokens (design §6.6, D52) is in
--                    the shape: a Unity service is only ever called with the invoker's own Databricks identity (databricks-obo); an oauth2-user
--                    agent must name its provider; a Databricks token is never a column here. The actor (added_by_hash) is derived in the
--                    database from the transaction identity (aip_actor_hash, 0044), never a column the caller supplies, and a later update cannot
--                    rewrite it; slug, source and created_at never change (user_agent_state / agent_contexts name an agent by key).
-- user_agent_state   one row per (user, agent_key): the last access check for THAT user (ok, no_access, ...) as codes, never a message.
-- agent_contexts     the A2A contextId / taskId of one chat session and agent, so a follow-up continues the conversation. Owned through the chat
--                    session: only the session's owner reads or writes it; it goes with the session (ON DELETE CASCADE).
-- user_oauth_tokens  one row per (user, provider): the user's OAuth tokens for an oauth2-user agent, ONLY as AES-256-GCM ciphertext in the
--                    versioned envelope of server/db/agentCatalog.ts: byte 0 = 1 (format), then a 12-byte nonce, the ciphertext and a 16-byte tag
--                    (additional data = the row's key, so a copy to another row does not decrypt). The CHECKs refuse a value that is not an
--                    envelope, so a plaintext token cannot be stored by any writer; the key (A2A_TOKEN_ENC_KEY) is an app secret and is not in the
--                    database. subject_hash is the sha256 of the provider's subject id, never the id.
--
-- Every column is bounded by a CHECK (fixed code shapes, sizes) so nothing free-form or secret can ride in a state or error column. The three
-- user tables are owner-only (ENABLE + FORCE): an admin is not an owner. Policies are prefixed aipag_ (neither 0003's aip\_ drop loop nor 0005's
-- aipj\_ one touches them) and read the identity in the InitPlan form, once per statement. No definer function reads these tables, so all four
-- are FORCE. DDL only; idempotent (IF NOT EXISTS, CREATE OR REPLACE, drop + create policy and trigger). Down: 0045_agent_catalog.down.sql.

CREATE TABLE IF NOT EXISTS ai_prism.agent_catalog (
  id BIGSERIAL PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('a2a', 'unity_service')),
  slug TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  card_url TEXT CHECK (card_url IS NULL OR (char_length(card_url) <= 2048 AND card_url ~ '^https?://[^[:space:][:cntrl:]]+$')),
  display_name TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 120),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 2000),
  auth_strategy TEXT NOT NULL CHECK (auth_strategy IN ('databricks-obo', 'oauth2-user', 'app-credential')),
  provider_id TEXT CHECK (provider_id IS NULL OR provider_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  config_status TEXT NOT NULL DEFAULT 'pending' CHECK (config_status ~ '^[a-z_]{1,32}$'),
  config_error_code TEXT CHECK (config_error_code IS NULL OR config_error_code ~ '^[a-z_0-9.]{1,64}$'),
  card_public JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(card_public) = 'object' AND octet_length(card_public::text) <= 262144),
  enabled BOOLEAN NOT NULL DEFAULT false,
  added_by_hash TEXT CHECK (added_by_hash IS NULL OR char_length(added_by_hash) BETWEEN 1 AND 128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT agent_catalog_a2a_card CHECK (source <> 'a2a' OR card_url IS NOT NULL),
  CONSTRAINT agent_catalog_unity_identity CHECK (source <> 'unity_service' OR auth_strategy = 'databricks-obo'),
  CONSTRAINT agent_catalog_oauth_provider CHECK (auth_strategy <> 'oauth2-user' OR provider_id IS NOT NULL)
);

CREATE OR REPLACE FUNCTION ai_prism.aip_agent_catalog_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ai_prism, pg_temp
  AS $fn$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      -- the actor comes from the transaction identity, whatever the statement said
      NEW.added_by_hash := ai_prism.aip_actor_hash();
      RETURN NEW;
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.slug IS DISTINCT FROM OLD.slug OR NEW.source IS DISTINCT FROM OLD.source
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'agent_catalog: id, slug, source and created_at are immutable' USING ERRCODE = '42501';
    END IF;
    NEW.added_by_hash := OLD.added_by_hash;
    NEW.updated_at := now();
    RETURN NEW;
  END
  $fn$;
DROP TRIGGER IF EXISTS aip_agent_catalog_guard ON ai_prism.agent_catalog;
CREATE TRIGGER aip_agent_catalog_guard BEFORE INSERT OR UPDATE ON ai_prism.agent_catalog
  FOR EACH ROW EXECUTE FUNCTION ai_prism.aip_agent_catalog_guard();

CREATE TABLE IF NOT EXISTS ai_prism.user_agent_state (
  user_email TEXT NOT NULL CHECK (user_email = lower(user_email) AND user_email <> ''),
  agent_key TEXT NOT NULL CHECK (agent_key ~ '^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$'),
  status TEXT NOT NULL CHECK (status ~ '^[a-z_]{1,32}$'),
  reason_code TEXT CHECK (reason_code IS NULL OR reason_code ~ '^[a-z_0-9.]{1,64}$'),
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_email, agent_key)
);

CREATE TABLE IF NOT EXISTS ai_prism.agent_contexts (
  session_id BIGINT NOT NULL REFERENCES ai_prism.chat_sessions(id) ON DELETE CASCADE,
  agent_key TEXT NOT NULL CHECK (agent_key ~ '^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$'),
  context_id TEXT NOT NULL CHECK (char_length(context_id) BETWEEN 1 AND 256),
  task_id TEXT CHECK (task_id IS NULL OR char_length(task_id) BETWEEN 1 AND 256),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, agent_key)
);

CREATE TABLE IF NOT EXISTS ai_prism.user_oauth_tokens (
  user_email TEXT NOT NULL CHECK (user_email = lower(user_email) AND user_email <> ''),
  provider_id TEXT NOT NULL CHECK (provider_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  -- the versioned envelope: 1 (format) + 12 (nonce) + >= 1 (ciphertext) + 16 (tag) bytes; anything else is not ciphertext of ours
  enc_access BYTEA NOT NULL CHECK (octet_length(enc_access) BETWEEN 30 AND 16384 AND get_byte(enc_access, 0) = 1),
  enc_refresh BYTEA CHECK (enc_refresh IS NULL OR (octet_length(enc_refresh) BETWEEN 30 AND 16384 AND get_byte(enc_refresh, 0) = 1)),
  expires_at TIMESTAMPTZ,
  scopes TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(scopes) <= 64 AND pg_column_size(scopes) <= 4096),
  subject_hash TEXT NOT NULL CHECK (subject_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_email, provider_id)
);

DO $up$
DECLARE
  me constant text := '(SELECT NULLIF(current_setting(''app.user_email'', true), ''''))';
  adm constant text := '((SELECT coalesce(current_setting(''app.is_admin'', true), '''') = ''on'') AND ' || me || ' IS NOT NULL)';
BEGIN
  -- the catalog: everyone reads, an admin acting as a named person writes
  EXECUTE 'DROP POLICY IF EXISTS aipag_catalog_read ON ai_prism.agent_catalog';
  EXECUTE 'CREATE POLICY aipag_catalog_read ON ai_prism.agent_catalog FOR SELECT USING (true)';
  EXECUTE 'DROP POLICY IF EXISTS aipag_catalog_insert ON ai_prism.agent_catalog';
  EXECUTE format('CREATE POLICY aipag_catalog_insert ON ai_prism.agent_catalog FOR INSERT WITH CHECK %s', adm);
  EXECUTE 'DROP POLICY IF EXISTS aipag_catalog_update ON ai_prism.agent_catalog';
  EXECUTE format('CREATE POLICY aipag_catalog_update ON ai_prism.agent_catalog FOR UPDATE USING %s WITH CHECK %s', adm, adm);
  EXECUTE 'DROP POLICY IF EXISTS aipag_catalog_delete ON ai_prism.agent_catalog';
  EXECUTE format('CREATE POLICY aipag_catalog_delete ON ai_prism.agent_catalog FOR DELETE USING %s', adm);

  -- owner-only tables
  EXECUTE 'DROP POLICY IF EXISTS aipag_state_owner ON ai_prism.user_agent_state';
  EXECUTE format('CREATE POLICY aipag_state_owner ON ai_prism.user_agent_state FOR ALL USING (user_email = %s) WITH CHECK (user_email = %s)', me, me);
  EXECUTE 'DROP POLICY IF EXISTS aipag_token_owner ON ai_prism.user_oauth_tokens';
  EXECUTE format('CREATE POLICY aipag_token_owner ON ai_prism.user_oauth_tokens FOR ALL USING (user_email = %s) WITH CHECK (user_email = %s)', me, me);
  -- the A2A context ids: through the owner of the chat session
  EXECUTE 'DROP POLICY IF EXISTS aipag_context_owner ON ai_prism.agent_contexts';
  EXECUTE format('CREATE POLICY aipag_context_owner ON ai_prism.agent_contexts FOR ALL '
       || 'USING (EXISTS (SELECT 1 FROM ai_prism.chat_sessions s WHERE s.id = agent_contexts.session_id AND s.user_email = %s)) '
       || 'WITH CHECK (EXISTS (SELECT 1 FROM ai_prism.chat_sessions s WHERE s.id = agent_contexts.session_id AND s.user_email = %s))', me, me);
END
$up$;

ALTER TABLE ai_prism.agent_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.agent_catalog FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.user_agent_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.user_agent_state FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.agent_contexts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.agent_contexts FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.user_oauth_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.user_oauth_tokens FORCE ROW LEVEL SECURITY;
