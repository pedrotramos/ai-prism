-- 0049_agent_share_owner_unshare (v2-scope agents-t4b, D101, design-agents §6.2 route table + §6.10 timings).
-- 1. The creator controls her own shares: she can end an APPROVED broad share herself. The terminal state is `withdrawn`, the same word and the
--    same route (DELETE .../broad-share-requests/:rid: "withdraw (pending) or unshare (approved)") as her withdrawal of a pending request. `revoked`
--    stays the admin's word: the state machine requires a reviewer other than the owner and a reason for it, which an owner act is not.
--    The guard (aip_agent_share_requests_guard, replaced below) now admits approved -> withdrawn, with no review columns, like pending -> withdrawn.
--    The owner has no UPDATE policy on an approved row (aipas_request_withdraw is pending-only), so the move happens only inside
--    aip_owner_unshare_agent_share(): SECURITY DEFINER, the caller must be the request's requester AND the agent's owner (derived from
--    app.user_email); a stranger, an editor, an admin who is not the owner and a missing id all get the same 'not_found'. The audit row
--    (agent.share.unshare, actor derived from the identity) is written by the AFTER trigger aipa_agent_share_audit (replaced below) from the real
--    approved -> withdrawn transition, in the same transaction, so it cannot be skipped and cannot be forged; the policy that admits trigger-written
--    audit rows lists the new action. Nobody is notified: the only person it concerns is the actor.
-- 2. aip_run_steps_ok admits activeMs and waitMs (integers 0..86400000) on a step, next to node, status, ms, code (design §6.10 meters).
-- Idempotent (CREATE OR REPLACE, DROP POLICY IF EXISTS). Down: 0049_agent_share_owner_unshare.down.sql.

CREATE OR REPLACE FUNCTION ai_prism.aip_run_steps_ok(steps jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) <= 200 AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(steps) e
       WHERE jsonb_typeof(e) <> 'object'
          OR EXISTS (SELECT 1 FROM jsonb_object_keys(e) k WHERE k NOT IN ('node', 'status', 'ms', 'code', 'activeMs', 'waitMs'))
          OR (e ? 'node' AND (jsonb_typeof(e->'node') <> 'string' OR char_length(e->>'node') > 64))
          OR (e ? 'status' AND (jsonb_typeof(e->'status') <> 'string' OR (e->>'status') !~ '^[a-z_]{1,32}$'))
          OR (e ? 'ms' AND (jsonb_typeof(e->'ms') <> 'number' OR (e->>'ms')::numeric < 0 OR (e->>'ms')::numeric > 86400000))
          OR (e ? 'activeMs' AND (jsonb_typeof(e->'activeMs') <> 'number' OR (e->>'activeMs') !~ '^[0-9]{1,8}$' OR (e->>'activeMs')::numeric > 86400000))
          OR (e ? 'waitMs' AND (jsonb_typeof(e->'waitMs') <> 'number' OR (e->>'waitMs') !~ '^[0-9]{1,8}$' OR (e->>'waitMs')::numeric > 86400000))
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
         OR (OLD.status = 'approved' AND NEW.status IN ('revoked', 'superseded', 'withdrawn'))) THEN
      RAISE EXCEPTION 'agent_share_requests: % -> % is not a valid move', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    IF NEW.status IN ('approved', 'rejected', 'revoked') THEN
      IF NEW.reviewed_by_hash IS NULL OR NEW.reviewed_by_hash = NEW.requested_by_hash THEN
        RAISE EXCEPTION 'agent_share_requests: permission denied, a decision needs a reviewer other than the owner' USING ERRCODE = '42501';
      END IF;
      IF NEW.status IN ('rejected', 'revoked') AND NULLIF(btrim(coalesce(NEW.reason, '')), '') IS NULL THEN
        RAISE EXCEPTION 'agent_share_requests: a reason is required' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.status = 'withdrawn' AND (NEW.reviewed_by_hash IS DISTINCT FROM OLD.reviewed_by_hash OR NEW.reason IS DISTINCT FROM OLD.reason) THEN
      -- the owner's own act (a pending withdrawal, an unshare of an approved one) adds no review: the approval's own record stays as the admin wrote it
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

-- Returns 'unshared' | 'not_approved' (the caller's own request, but not approved: a pending one is withdrawn by the plain UPDATE) | 'not_found'
-- (missing, someone else's, or the caller is not the agent's owner: one answer for all).
CREATE OR REPLACE FUNCTION ai_prism.aip_owner_unshare_agent_share(p_id bigint) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
  DECLARE
    me text := lower(NULLIF(current_setting('app.user_email', true), ''));
    r ai_prism.agent_share_requests%ROWTYPE;
  BEGIN
    IF me IS NULL OR ai_prism.aip_actor_hash() IS NULL THEN
      RETURN 'not_found';
    END IF;
    SELECT q.* INTO r FROM ai_prism.agent_share_requests q
      JOIN ai_prism.studio_agents a ON a.id = q.agent_id AND a.owner_email = me
     WHERE q.id = p_id AND q.requested_by = me
       FOR UPDATE OF q;
    IF NOT FOUND THEN
      RETURN 'not_found';
    END IF;
    IF r.status <> 'approved' THEN
      RETURN 'not_approved';
    END IF;
    UPDATE ai_prism.agent_share_requests SET status = 'withdrawn' WHERE id = r.id;
    RETURN 'unshared';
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
    ELSIF OLD.status = 'approved' AND NEW.status = 'withdrawn' THEN
      INSERT INTO ai_prism.admin_audit (actor_hash, action, target, details)
      VALUES (act, 'agent.share.unshare', 'agent:' || NEW.agent_id, jsonb_build_object('request', NEW.id, 'version', NEW.version, 'scope', NEW.scope));
    END IF;
    RETURN NULL;
  END
  $fn$;

DROP POLICY IF EXISTS aipa_agent_audit_insert ON ai_prism.admin_audit;
CREATE POLICY aipa_agent_audit_insert ON ai_prism.admin_audit FOR INSERT WITH CHECK (
  action IN ('agent.share.request', 'agent.share.withdraw', 'agent.share.unshare') AND pg_trigger_depth() > 0 AND current_user <> session_user
  AND target ~ '^agent:[0-9]{1,18}$' AND pg_column_size(details) <= 2048);
