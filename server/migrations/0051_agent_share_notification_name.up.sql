-- 0051_agent_share_notification_name (v2-scope agents-t8). The notification of a share decision (agent.share.approved | rejected | revoked) now
-- carries `agentName`, so the creator's bell names the agent instead of "agent #12". Only aip_admin_decide_agent_share changes (CREATE OR REPLACE:
-- its grants, owner and search_path are kept); the state machine, the hash guard, the self-review ban, the audit row and the other payload keys are
-- exactly 0044's. The name is read inside the same transaction and cleaned (control characters to spaces, at most 80 characters); the bell renders it
-- as text. Idempotent. Down: 0051_agent_share_notification_name.down.sql puts 0044's function back.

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
    agent_name text;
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
    SELECT a.owner_email, a.name INTO agent_owner, agent_name FROM ai_prism.studio_agents a WHERE a.id = r.agent_id;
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
    -- the agent's name as it is NOW, plain text: control characters become spaces and runs of spaces one, at most 80 characters (the column's own limit). A snapshot: a later
    -- rename does not change a decision that was already told. Rows written before this migration have no name and the bell falls back to the id.
    IF NULLIF(btrim(coalesce(agent_name, '')), '') IS NOT NULL THEN
      payload := payload || jsonb_build_object('agentName', left(btrim(regexp_replace(regexp_replace(agent_name, '[[:cntrl:]]', ' ', 'g'), ' {2,}', ' ', 'g')), 80));
    END IF;
    IF rsn IS NOT NULL THEN
      payload := payload || jsonb_build_object('reason', rsn);
    END IF;
    PERFORM ai_prism.aip_notify(r.requested_by, 'agent.share.' || new_status, payload);
    RETURN new_status;
  END
  $fn$;
