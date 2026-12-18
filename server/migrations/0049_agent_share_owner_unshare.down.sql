-- 0049_agent_share_owner_unshare (rollback): drops the owner-unshare function and puts back 0044's guard (no approved -> withdrawn), audit trigger and audit policy (no agent.share.unshare) and 0043's
-- narrow step check (node, status, ms, code). Rows already moved to withdrawn stay as they are (a state is not re-validated); stored activeMs/waitMs
-- stay in the JSON (a CHECK is not re-run on existing rows). Idempotent.
DROP FUNCTION IF EXISTS ai_prism.aip_owner_unshare_agent_share(bigint);

CREATE OR REPLACE FUNCTION ai_prism.aip_run_steps_ok(steps jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) <= 200 AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(steps) e
       WHERE jsonb_typeof(e) <> 'object'
          OR EXISTS (SELECT 1 FROM jsonb_object_keys(e) k WHERE k NOT IN ('node', 'status', 'ms', 'code'))
          OR (e ? 'node' AND (jsonb_typeof(e->'node') <> 'string' OR char_length(e->>'node') > 64))
          OR (e ? 'status' AND (jsonb_typeof(e->'status') <> 'string' OR (e->>'status') !~ '^[a-z_]{1,32}$'))
          OR (e ? 'ms' AND (jsonb_typeof(e->'ms') <> 'number' OR (e->>'ms')::numeric < 0 OR (e->>'ms')::numeric > 86400000))
          OR (e ? 'code' AND (jsonb_typeof(e->'code') <> 'string' OR (e->>'code') !~ '^[a-z_0-9.]{1,64}$'))
    )
  $fn$;

CREATE OR REPLACE FUNCTION ai_prism.aip_agent_share_requests_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
  DECLARE
    stored text;
    owner text;
  BEGIN
    IF TG_OP = 'INSERT' THEN
      IF NEW.status <> 'pending' OR NEW.reviewed_by_hash IS NOT NULL OR NEW.reviewed_at IS NOT NULL OR NEW.reason IS NOT NULL THEN
        RAISE EXCEPTION 'agent_share_requests: a request starts pending and unreviewed' USING ERRCODE = '23514';
      END IF;
      SELECT v.graph_hash INTO stored FROM ai_prism.studio_agent_versions v WHERE v.agent_id = NEW.agent_id AND v.version = NEW.version;
      IF stored IS NULL OR stored <> NEW.version_hash THEN
        RAISE EXCEPTION 'agent_share_requests: version_hash is not the hash of that version' USING ERRCODE = '23514';
      END IF;
      SELECT a.owner_email INTO owner FROM ai_prism.studio_agents a WHERE a.id = NEW.agent_id;
      IF owner IS NULL OR owner <> NEW.requested_by THEN
        RAISE EXCEPTION 'agent_share_requests: permission denied, only the owner requests a share' USING ERRCODE = '42501';
      END IF;
      -- the requester's hash is derived from the transaction identity, never taken from the caller
      NEW.requested_by_hash := ai_prism.aip_actor_hash();
      RETURN NEW;
    END IF;

    -- UPDATE: the request itself never changes; only the decision columns do
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.agent_id IS DISTINCT FROM OLD.agent_id OR NEW.version IS DISTINCT FROM OLD.version
       OR NEW.version_hash IS DISTINCT FROM OLD.version_hash OR NEW.scope IS DISTINCT FROM OLD.scope
       OR NEW.requested_by IS DISTINCT FROM OLD.requested_by OR NEW.requested_by_hash IS DISTINCT FROM OLD.requested_by_hash
       OR NEW.note IS DISTINCT FROM OLD.note OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'agent_share_requests: the request is immutable, only its decision changes' USING ERRCODE = '42501';
    END IF;
    IF NEW.status = OLD.status THEN
      IF NEW.reviewed_by_hash IS DISTINCT FROM OLD.reviewed_by_hash OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at OR NEW.reason IS DISTINCT FROM OLD.reason THEN
        RAISE EXCEPTION 'agent_share_requests: a decision is final' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF NOT ((OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected', 'withdrawn'))
         OR (OLD.status = 'approved' AND NEW.status IN ('revoked', 'superseded'))) THEN
      RAISE EXCEPTION 'agent_share_requests: % -> % is not a valid move', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    IF NEW.status IN ('approved', 'rejected', 'revoked') THEN
      IF NEW.reviewed_by_hash IS NULL OR NEW.reviewed_by_hash = NEW.requested_by_hash THEN
        RAISE EXCEPTION 'agent_share_requests: permission denied, a decision needs a reviewer other than the owner' USING ERRCODE = '42501';
      END IF;
      IF NEW.status IN ('rejected', 'revoked') AND NULLIF(btrim(coalesce(NEW.reason, '')), '') IS NULL THEN
        RAISE EXCEPTION 'agent_share_requests: a reason is required' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.status = 'withdrawn' AND (NEW.reviewed_by_hash IS NOT NULL OR NEW.reason IS NOT NULL) THEN
      RAISE EXCEPTION 'agent_share_requests: a withdrawal carries no review' USING ERRCODE = '23514';
    END IF;
    NEW.reviewed_at := coalesce(NEW.reviewed_at, now());
    IF NEW.status = 'approved' THEN
      -- one live approval per (agent, scope): the previous one is superseded before this row becomes approved
      UPDATE ai_prism.agent_share_requests SET status = 'superseded', reviewed_at = now()
       WHERE agent_id = NEW.agent_id AND scope = NEW.scope AND status = 'approved' AND id <> NEW.id;
    END IF;
    RETURN NEW;
  END
  $fn$;


CREATE OR REPLACE FUNCTION ai_prism.aipa_agent_share_audit() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
  DECLARE
    act text := ai_prism.aip_actor_hash();
  BEGIN
    IF act IS NULL THEN
      RETURN NULL;
    END IF;
    IF TG_OP = 'INSERT' THEN
      INSERT INTO ai_prism.admin_audit (actor_hash, action, target, details)
      VALUES (act, 'agent.share.request', 'agent:' || NEW.agent_id, jsonb_build_object('request', NEW.id, 'version', NEW.version, 'scope', NEW.scope));
    ELSIF OLD.status = 'pending' AND NEW.status = 'withdrawn' THEN
      INSERT INTO ai_prism.admin_audit (actor_hash, action, target, details)
      VALUES (act, 'agent.share.withdraw', 'agent:' || NEW.agent_id, jsonb_build_object('request', NEW.id));
    END IF;
    RETURN NULL;
  END
  $fn$;

DROP POLICY IF EXISTS aipa_agent_audit_insert ON ai_prism.admin_audit;
CREATE POLICY aipa_agent_audit_insert ON ai_prism.admin_audit FOR INSERT WITH CHECK (
  action IN ('agent.share.request', 'agent.share.withdraw') AND pg_trigger_depth() > 0 AND current_user <> session_user
  AND target ~ '^agent:[0-9]{1,18}$' AND pg_column_size(details) <= 2048);
