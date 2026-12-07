-- 0044_agent_sharing (v2-scope agents-t1, design-agents §6.3, security §6.6, D12): sharing of Studio agents with every workspace or account user.
-- Sharing with named users or groups is the member table of 0043 (the owner's own decision). A share to EVERYONE needs curation: the owner
-- files a request for one published version; it changes nothing until an admin approves it; an approved request gives every user in its scope
-- a run-only rank (1) on THAT version. Sharing never shares data access: a run always uses the invoker's identity.
--
-- agent_share_requests   one row per request. Status: pending, approved, rejected, withdrawn, revoked, superseded.
--                        Partial unique (agent_id) WHERE pending: one open request per agent. Partial unique (agent_id, scope) WHERE approved: one live
--                        approval per scope. The trigger aip_agent_share_requests_guard owns the state machine for EVERY writer:
--                          pending -> approved | rejected | withdrawn;  approved -> revoked | superseded
--                        approving a newer version moves the previous approved one of that scope to superseded in the same statement;
--                        a decision needs reviewed_by_hash <> requested_by_hash (the owner never reviews her own request) and, for reject and
--                        revoke, a reason; on insert the stored version's hash must equal version_hash (a forged hash cannot be stored).
--                        The owner can only WITHDRAW her pending request (policy + trigger); no policy lets anyone else write: an admin decides only
--                        through aip_admin_decide_agent_share(), which locks the row, compares the hash the admin reviewed, refuses the owner,
--                        writes the decision, the admin_audit row and the notification in one transaction (ADR-0017 pattern).
-- user_notifications     inbox rows (kind, ids, the admin's reason; no chat content). Written ONLY by aip_notify() (definer, EXECUTE revoked from
--                        PUBLIC: nobody can notify anyone from SQL); the recipient reads, marks read (read_at only, trigger) and deletes.
-- aip_admin_requested_agent_ids()   the agents with a pending request, for an admin only: the admin reads the definition under review (and the
--                        pending version) to curate it. Never members, runs, outputs or chats (D6).
-- aip_my_agent_ids / aip_my_agent_version_ids are replaced to add the approved broad request: workspace scope = the caller is in the 'users'
-- group, account scope = any signed-in user; rank 1, and the version of the request (not whatever the owner published later).
--
-- agent_share_requests and user_notifications are ENABLE without FORCE row-level security: the definer functions read and write them as their owner.
-- Audit: nobody appends agent.share.* rows by hand. The request and withdraw rows are written by the AFTER trigger aipa_agent_share_audit (definer),
-- from the real state transition, and the policy aipa_agent_audit_insert admits only a row written from inside a trigger run by a SECURITY DEFINER
-- function (pg_trigger_depth() > 0 and current_user <> session_user: the 0026 pattern), so a direct INSERT by the app role is refused. The admin's
-- approve/reject/revoke rows are written by aip_admin_decide_agent_share (admin flag, 0007's policy). The ACTOR of every one of these rows is derived in
-- the database from app.user_email (first 12 hex of sha256(lower(btrim(e-mail))), the unkeyed scheme of audit.ts userHash, exactly as 0026): no caller
-- supplies a hash, so none can be forged. requested_by_hash is overwritten from the same source on insert. Known residual (as 0026): the actor is as
-- trustworthy as app.user_email, which the app sets on the shared role; the keyed HMAC of other audit rows cannot be computed here (the key is an app secret).
-- DDL only; idempotent. Down: 0044_agent_sharing.down.sql.

CREATE TABLE IF NOT EXISTS ai_prism.agent_share_requests (
  id BIGSERIAL PRIMARY KEY,
  agent_id BIGINT NOT NULL REFERENCES ai_prism.studio_agents(id) ON DELETE CASCADE,
  version INT NOT NULL,
  version_hash TEXT NOT NULL CHECK (char_length(version_hash) BETWEEN 1 AND 128),
  scope TEXT NOT NULL CHECK (scope IN ('workspace', 'account')),
  requested_by TEXT NOT NULL CHECK (requested_by = lower(requested_by) AND requested_by <> ''),
  requested_by_hash TEXT NOT NULL CHECK (char_length(requested_by_hash) BETWEEN 1 AND 128),
  note TEXT CHECK (note IS NULL OR char_length(note) <= 500),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn', 'revoked', 'superseded')),
  reviewed_by_hash TEXT CHECK (reviewed_by_hash IS NULL OR char_length(reviewed_by_hash) BETWEEN 1 AND 128),
  reviewed_at TIMESTAMPTZ,
  reason TEXT CHECK (reason IS NULL OR char_length(reason) <= 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (agent_id, version) REFERENCES ai_prism.studio_agent_versions (agent_id, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_share_one_pending ON ai_prism.agent_share_requests (agent_id) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS agent_share_one_approved ON ai_prism.agent_share_requests (agent_id, scope) WHERE status = 'approved';
CREATE INDEX IF NOT EXISTS idx_agent_share_requests_status ON ai_prism.agent_share_requests (status, id DESC);
CREATE INDEX IF NOT EXISTS idx_agent_share_requests_owner ON ai_prism.agent_share_requests (requested_by, id DESC);

CREATE TABLE IF NOT EXISTS ai_prism.user_notifications (
  id BIGSERIAL PRIMARY KEY,
  recipient_email TEXT NOT NULL CHECK (recipient_email = lower(recipient_email) AND recipient_email <> ''),
  kind TEXT NOT NULL CHECK (kind IN ('agent.share.approved', 'agent.share.rejected', 'agent.share.revoked')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object' AND pg_column_size(payload) <= 2048),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  read_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_user_notifications_recipient ON ai_prism.user_notifications (recipient_email, id DESC);

-- the actor of an audit row and the reviewer of a decision: derived from the transaction identity, never from an argument
CREATE OR REPLACE FUNCTION ai_prism.aip_actor_hash() RETURNS text
  LANGUAGE sql STABLE
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT CASE WHEN NULLIF(current_setting('app.user_email', true), '') IS NULL THEN NULL
                ELSE substr(encode(sha256(convert_to(lower(btrim(current_setting('app.user_email', true))), 'UTF8')), 'hex'), 1, 12) END
  $fn$;

-- ---- the state machine ---------------------------------------------------------------------------------------------------------------
-- SECURITY DEFINER: it reads the version (to check the hash) and moves the previous approved row, neither of which the writer may do.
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
DROP TRIGGER IF EXISTS aip_agent_share_requests_guard ON ai_prism.agent_share_requests;
CREATE TRIGGER aip_agent_share_requests_guard BEFORE INSERT OR UPDATE ON ai_prism.agent_share_requests
  FOR EACH ROW EXECUTE FUNCTION ai_prism.aip_agent_share_requests_guard();

-- The request and withdraw audit rows, written from the actual transition (AFTER, so the row exists and the transition passed the guard).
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
REVOKE ALL ON FUNCTION ai_prism.aipa_agent_share_audit() FROM PUBLIC;
DROP TRIGGER IF EXISTS aipa_agent_share_audit ON ai_prism.agent_share_requests;
CREATE TRIGGER aipa_agent_share_audit AFTER INSERT OR UPDATE ON ai_prism.agent_share_requests
  FOR EACH ROW EXECUTE FUNCTION ai_prism.aipa_agent_share_audit();

-- the inbox row may only be marked read
CREATE OR REPLACE FUNCTION ai_prism.aip_user_notifications_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ai_prism, pg_temp
  AS $fn$
  BEGIN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.recipient_email IS DISTINCT FROM OLD.recipient_email OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.payload IS DISTINCT FROM OLD.payload OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'user_notifications: only read_at may change (not allowed)' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $fn$;
DROP TRIGGER IF EXISTS aip_user_notifications_guard ON ai_prism.user_notifications;
CREATE TRIGGER aip_user_notifications_guard BEFORE UPDATE ON ai_prism.user_notifications
  FOR EACH ROW EXECUTE FUNCTION ai_prism.aip_user_notifications_guard();

-- ---- functions -----------------------------------------------------------------------------------------------------------------------
-- the ONLY way a notification is written; callable by the owner role (the decide function), not by the app role
CREATE OR REPLACE FUNCTION ai_prism.aip_notify(p_email text, p_kind text, p_payload jsonb) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
  BEGIN
    IF NULLIF(btrim(coalesce(p_email, '')), '') IS NULL THEN
      RAISE EXCEPTION 'aip_notify: recipient is required' USING ERRCODE = '22023';
    END IF;
    INSERT INTO ai_prism.user_notifications (recipient_email, kind, payload) VALUES (lower(btrim(p_email)), p_kind, coalesce(p_payload, '{}'::jsonb));
  END
  $fn$;
REVOKE ALL ON FUNCTION ai_prism.aip_notify(text, text, jsonb) FROM PUBLIC;

-- the agents with a pending request, for an admin acting as a named person; nobody else gets any
CREATE OR REPLACE FUNCTION ai_prism.aip_admin_requested_agent_ids() RETURNS bigint[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT CASE WHEN coalesce(current_setting('app.is_admin', true), '') = 'on' AND NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
                THEN coalesce((SELECT array_agg(DISTINCT r.agent_id ORDER BY r.agent_id) FROM ai_prism.agent_share_requests r WHERE r.status = 'pending'), '{}'::bigint[])
                ELSE '{}'::bigint[] END
  $fn$;

CREATE OR REPLACE FUNCTION ai_prism.aip_my_agent_ids(min_rank int) RETURNS bigint[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    WITH me AS (SELECT lower(NULLIF(current_setting('app.user_email', true), '')) AS e, ai_prism.aip_my_groups() AS gs),
    ranked AS (
      SELECT a.id, 3 AS r FROM ai_prism.studio_agents a, me WHERE me.e IS NOT NULL AND a.owner_email = me.e
      UNION ALL
      SELECT m.agent_id, CASE m.role WHEN 'editor' THEN 2 ELSE 1 END
        FROM ai_prism.studio_agent_members m, me
       WHERE me.e IS NOT NULL AND ((m.kind = 'user' AND m.principal = me.e) OR (m.kind = 'group' AND m.principal = ANY (me.gs)))
      UNION ALL
      SELECT q.agent_id, 1
        FROM ai_prism.agent_share_requests q, me
       WHERE me.e IS NOT NULL AND q.status = 'approved' AND (q.scope = 'account' OR (q.scope = 'workspace' AND 'users' = ANY (me.gs)))
    )
    SELECT coalesce(array_agg(id ORDER BY id), '{}'::bigint[]) FROM (SELECT id FROM ranked GROUP BY id HAVING max(r) >= min_rank) x
  $fn$;

CREATE OR REPLACE FUNCTION ai_prism.aip_my_agent_version_ids() RETURNS bigint[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    WITH me AS (SELECT lower(NULLIF(current_setting('app.user_email', true), '')) AS e, ai_prism.aip_my_groups() AS gs)
    SELECT coalesce(array_agg(id ORDER BY id), '{}'::bigint[]) FROM (
      -- editors and the owner: every version
      SELECT v.id FROM ai_prism.studio_agent_versions v WHERE v.agent_id = ANY (ai_prism.aip_my_agent_ids(2))
      UNION
      -- a run-only member: the published version of an agent she is a member of
      SELECT v.id FROM ai_prism.studio_agent_versions v
        JOIN ai_prism.studio_agents a ON a.id = v.agent_id AND v.version = a.published_version
        JOIN ai_prism.studio_agent_members m ON m.agent_id = a.id, me
       WHERE me.e IS NOT NULL AND ((m.kind = 'user' AND m.principal = me.e) OR (m.kind = 'group' AND m.principal = ANY (me.gs)))
      UNION
      -- a broad approval: exactly the approved version
      SELECT v.id FROM ai_prism.studio_agent_versions v
        JOIN ai_prism.agent_share_requests q ON q.agent_id = v.agent_id AND q.version = v.version AND q.status = 'approved', me
       WHERE me.e IS NOT NULL AND (q.scope = 'account' OR (q.scope = 'workspace' AND 'users' = ANY (me.gs)))
    ) x
  $fn$;

-- The admin's decision; the reviewer is the authenticated admin (aip_actor_hash), not an argument. Returns approved | rejected | revoked | stale | not_found | self_review. A caller that is not an admin acting as a
-- named person gets an error (42501), never a value. Everything below is one transaction: the decision (and so the state machine), the audit
-- row and the notification commit together or not at all.
CREATE OR REPLACE FUNCTION ai_prism.aip_admin_decide_agent_share(p_id bigint, p_decision text, p_expected_hash text, p_reason text) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
  DECLARE
    me text := lower(NULLIF(current_setting('app.user_email', true), ''));
    rsn text := NULLIF(btrim(coalesce(p_reason, '')), '');
    reviewer text := ai_prism.aip_actor_hash();
    r ai_prism.agent_share_requests%ROWTYPE;
    agent_owner text;
    new_status text;
    need_status text;
    payload jsonb;
  BEGIN
    IF coalesce(current_setting('app.is_admin', true), '') <> 'on' OR me IS NULL THEN
      RAISE EXCEPTION 'aip_admin_decide_agent_share: admin only' USING ERRCODE = '42501';
    END IF;
    IF p_decision NOT IN ('approve', 'reject', 'revoke') THEN
      RAISE EXCEPTION 'aip_admin_decide_agent_share: unknown decision' USING ERRCODE = '22023';
    END IF;
    IF p_decision <> 'approve' AND rsn IS NULL THEN
      RAISE EXCEPTION 'aip_admin_decide_agent_share: a reason is required' USING ERRCODE = '22023';
    END IF;
    IF char_length(coalesce(rsn, '')) > 500 THEN
      RAISE EXCEPTION 'aip_admin_decide_agent_share: reason is too long' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO r FROM ai_prism.agent_share_requests WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN 'not_found';
    END IF;
    SELECT a.owner_email INTO agent_owner FROM ai_prism.studio_agents a WHERE a.id = r.agent_id;
    IF me = agent_owner OR reviewer = r.requested_by_hash THEN
      RETURN 'self_review';
    END IF;

    need_status := CASE p_decision WHEN 'revoke' THEN 'approved' ELSE 'pending' END;
    IF r.status <> need_status OR p_expected_hash IS DISTINCT FROM r.version_hash THEN
      RETURN 'stale';
    END IF;

    new_status := CASE p_decision WHEN 'approve' THEN 'approved' WHEN 'reject' THEN 'rejected' ELSE 'revoked' END;
    UPDATE ai_prism.agent_share_requests
       SET status = new_status, reviewed_by_hash = reviewer, reviewed_at = now(), reason = rsn
     WHERE id = r.id;

    INSERT INTO ai_prism.admin_audit (actor_hash, action, target, details)
    VALUES (reviewer, 'agent.share.' || p_decision, 'agent:' || r.agent_id,
            jsonb_build_object('request', r.id, 'version', r.version, 'scope', r.scope, 'hash', r.version_hash));

    payload := jsonb_build_object('agentId', r.agent_id, 'requestId', r.id, 'version', r.version, 'scope', r.scope);
    IF rsn IS NOT NULL THEN
      payload := payload || jsonb_build_object('reason', rsn);
    END IF;
    PERFORM ai_prism.aip_notify(r.requested_by, 'agent.share.' || new_status, payload);
    RETURN new_status;
  END
  $fn$;

-- ---- policies ------------------------------------------------------------------------------------------------------------------------
DO $up$
DECLARE
  me constant text := '(SELECT lower(NULLIF(current_setting(''app.user_email'', true), '''')))';
  adm constant text := '((SELECT coalesce(current_setting(''app.is_admin'', true), '''') = ''on'') AND ' || me || ' IS NOT NULL)';
BEGIN
  -- 0043's two admin-aware reads, replaced in place: an admin also reads the agent under review and the version it names (D6: nothing else)
  EXECUTE 'DROP POLICY IF EXISTS aipsa_agent_read ON ai_prism.studio_agents';
  EXECUTE format('CREATE POLICY aipsa_agent_read ON ai_prism.studio_agents FOR SELECT USING (owner_email = %s OR id = ANY ((SELECT ai_prism.aip_my_agent_ids(1))::bigint[]) '
       || 'OR (%s AND id = ANY ((SELECT ai_prism.aip_admin_requested_agent_ids())::bigint[])))', me, adm);
  EXECUTE 'DROP POLICY IF EXISTS aipsa_version_read ON ai_prism.studio_agent_versions';
  EXECUTE format('CREATE POLICY aipsa_version_read ON ai_prism.studio_agent_versions FOR SELECT USING (id = ANY ((SELECT ai_prism.aip_my_agent_version_ids())::bigint[]) '
       || 'OR (%s AND agent_id = ANY ((SELECT ai_prism.aip_admin_requested_agent_ids())::bigint[]) '
       || 'AND EXISTS (SELECT 1 FROM ai_prism.agent_share_requests q WHERE q.agent_id = studio_agent_versions.agent_id AND q.version = studio_agent_versions.version AND q.status = ''pending'')))', adm);

  -- agent_share_requests: the owner reads, files and withdraws hers; an admin reads the queue; every decision goes through the definer function
  EXECUTE 'DROP POLICY IF EXISTS aipas_request_owner_read ON ai_prism.agent_share_requests';
  EXECUTE format('CREATE POLICY aipas_request_owner_read ON ai_prism.agent_share_requests FOR SELECT USING (requested_by = %s)', me);
  EXECUTE 'DROP POLICY IF EXISTS aipas_request_admin_read ON ai_prism.agent_share_requests';
  EXECUTE format('CREATE POLICY aipas_request_admin_read ON ai_prism.agent_share_requests FOR SELECT USING (%s)', adm);
  EXECUTE 'DROP POLICY IF EXISTS aipas_request_insert ON ai_prism.agent_share_requests';
  EXECUTE format('CREATE POLICY aipas_request_insert ON ai_prism.agent_share_requests FOR INSERT WITH CHECK '
       || '(requested_by = %s AND status = ''pending'' AND agent_id = ANY ((SELECT ai_prism.aip_my_agent_ids(3))::bigint[]))', me);
  EXECUTE 'DROP POLICY IF EXISTS aipas_request_withdraw ON ai_prism.agent_share_requests';
  EXECUTE format('CREATE POLICY aipas_request_withdraw ON ai_prism.agent_share_requests FOR UPDATE '
       || 'USING (requested_by = %s AND status = ''pending'' AND agent_id = ANY ((SELECT ai_prism.aip_my_agent_ids(3))::bigint[])) '
       || 'WITH CHECK (requested_by = %s AND status = ''withdrawn'')', me, me);

  -- user_notifications: the recipient only; there is no insert policy (aip_notify writes as the owner)
  EXECUTE 'DROP POLICY IF EXISTS aipas_notification_read ON ai_prism.user_notifications';
  EXECUTE format('CREATE POLICY aipas_notification_read ON ai_prism.user_notifications FOR SELECT USING (recipient_email = %s)', me);
  EXECUTE 'DROP POLICY IF EXISTS aipas_notification_update ON ai_prism.user_notifications';
  EXECUTE format('CREATE POLICY aipas_notification_update ON ai_prism.user_notifications FOR UPDATE USING (recipient_email = %s) WITH CHECK (recipient_email = %s)', me, me);
  EXECUTE 'DROP POLICY IF EXISTS aipas_notification_delete ON ai_prism.user_notifications';
  EXECUTE format('CREATE POLICY aipas_notification_delete ON ai_prism.user_notifications FOR DELETE USING (recipient_email = %s)', me);

  -- the request / withdraw audit rows: only from the AFTER trigger above (a SECURITY DEFINER function), never a direct INSERT
  EXECUTE 'DROP POLICY IF EXISTS aipa_agent_audit_insert ON ai_prism.admin_audit';
  EXECUTE 'CREATE POLICY aipa_agent_audit_insert ON ai_prism.admin_audit FOR INSERT WITH CHECK ('
       || 'action IN (''agent.share.request'', ''agent.share.withdraw'') AND pg_trigger_depth() > 0 AND current_user <> session_user '
       || 'AND target ~ ''^agent:[0-9]{1,18}$'' AND pg_column_size(details) <= 2048)';
END
$up$;

ALTER TABLE ai_prism.agent_share_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.user_notifications ENABLE ROW LEVEL SECURITY;
