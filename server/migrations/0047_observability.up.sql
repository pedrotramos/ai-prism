-- 0047_observability: the metadata-only admin reads of the Observability Center (item 28, O2; ADR-obs-1, ADR-obs-3; D6).
--
-- D6: admins see what is done on the platform (counts, kinds, e-mails, dates), never a chat or an artifact. Row-level security cannot hide a
-- column, so an admin-flag SELECT policy on chat_sessions / chat_messages would hand a flag-holder every title and message. Instead:
--   * aipo_definer_read (the policy 0046 put on admin_audit and usage_ledger) now sits on chat_sessions, chat_messages, chat_tool_calls,
--     artifact_versions and share_versions: it admits a statement only inside a SECURITY DEFINER function (current_user <> session_user) with
--     the admin flag on. A plain app-role statement has current_user = session_user, so the flag alone still reads no row of these tables.
--   * the only functions that name those tables are the aip_admin_* ones below, and none returns a content column (no title, content,
--     system_prompt, arguments, result, snapshot, token or data_sources). The tests assert both.
-- +5 policies. The aipo_ prefix stays clear of the 0003 'aip\_%', 0005 'aipj\_%', 0026 'aipa_' and 0027 'aips_' drop loops.
--
-- Functions (SECURITY DEFINER, search_path = ai_prism, pg_temp, statement_timeout = 10s; each body requires the admin flag AND an identity;
-- without them: empty / false):
--   aip_admin_activity_days(from, to, user)        per UTC day and user: chats, turns, artifacts, images, tool calls, model calls, tokens, cost
--   aip_admin_activity_breakdown(from, to, dim, user)  per kind | model | tool | artifact_kind: calls, errors, cost, users
--   aip_admin_first_artifact_version()             the oldest user-made version (for the 'before versioning' note)
--   aip_admin_list_shares_v2(limit, before_at, before_id, status, owner)   every share with recipients, grant, versions and last view
--   aip_admin_revoke_share_v2(id, reason, actor, details)  revokes, writes the audit row and notifies the owner, all in the caller's tx
-- The readers are plpgsql with an insufficient_privilege handler (QA O1 r1): if the function owner cannot read a table (an ownership
-- transfer after the migration), they return no rows instead of an error. The revoke stays loud: it is a mutation.
--
-- 0029's aip_admin_list_shares / aip_admin_revoke_share are dropped: the routes move to v2 (the 0031 body rewrite has already run).
-- user_notifications.kind learns 'share.revoked' (the owner's bell). Down leaves the widened CHECK in place (it never touches rows).
-- Idempotent: DROP POLICY IF EXISTS + CREATE, CREATE OR REPLACE, CREATE INDEX IF NOT EXISTS. No row is touched.

-- Each arm of a permissive policy set must offer the planner an indexable column condition, or the whole OR cannot be a BitmapOr and a
-- query that names no owner (a plain `SELECT … ORDER BY updated_at`) falls to a seq scan: server/rls.test.js 'EXPLAIN' guards it. So the
-- definer-only predicate also carries `<first primary-key column> > 0`: always true (ids are positive), indexable, and no part of the access rule.
DO $pol$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES ('chat_sessions', 'id'), ('chat_messages', 'id'), ('chat_tool_calls', 'id'),
                                 ('artifact_versions', 'id'), ('share_versions', 'share_id')) AS v(t, pk) LOOP
    EXECUTE format('DROP POLICY IF EXISTS aipo_definer_read ON ai_prism.%I', r.t);
    EXECUTE format($f$CREATE POLICY aipo_definer_read ON ai_prism.%I FOR SELECT
      USING (current_user <> session_user AND coalesce(current_setting('app.is_admin', true), '') = 'on' AND %I > 0)$f$, r.t, r.pk);
  END LOOP;
END
$pol$;

-- period scans of the activity functions; plain builds like 0010's (they block writes for the seconds the build takes: deploy in a quiet window)
CREATE INDEX IF NOT EXISTS idx_chat_sessions_created_at ON ai_prism.chat_sessions (created_at);
CREATE INDEX IF NOT EXISTS idx_chat_messages_created_at ON ai_prism.chat_messages (created_at) WHERE role = 'assistant';
CREATE INDEX IF NOT EXISTS idx_chat_tool_calls_created_at ON ai_prism.chat_tool_calls (created_at);
CREATE INDEX IF NOT EXISTS idx_artifact_versions_created_at ON ai_prism.artifact_versions (created_at);
CREATE INDEX IF NOT EXISTS idx_admin_audit_action_target ON ai_prism.admin_audit (action, target, at DESC);

-- the owner's bell gets the admin revoke
ALTER TABLE ai_prism.user_notifications DROP CONSTRAINT IF EXISTS user_notifications_kind_check;
ALTER TABLE ai_prism.user_notifications ADD CONSTRAINT user_notifications_kind_check
  CHECK (kind IN ('agent.share.approved', 'agent.share.rejected', 'agent.share.revoked', 'share.revoked'));

-- ---- activity ---------------------------------------------------------------------------------------------------------------------------
-- One row per (UTC day, user). Sources: chat_sessions.created_at (chats created); chat_messages role 'assistant' (turns); artifact_versions by
-- created_by (source 'chat_create' = created, any other user source = edited; 'backfill' and 'legacy' are not user actions); usage_ledger
-- (distinct chat sessions with a 'chat' row, images, model calls = every ledger row but images, tokens, cost, rows with no price);
-- chat_tool_calls through its message and session. Only counts, ids and timestamps are read.
CREATE OR REPLACE FUNCTION ai_prism.aip_admin_activity_days(p_from date, p_to date, p_user text)
  RETURNS TABLE (day date, user_email text, chats_created int, chats_active int, turns int, artifacts_created int, artifact_edits int,
                 images int, tool_calls int, tool_errors int, model_calls int, prompt_tokens bigint, completion_tokens bigint,
                 cost_usd numeric, unpriced int, last_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  SET statement_timeout = '10s'
  AS $fn$
  #variable_conflict use_column
  DECLARE
    t0 timestamptz;
    t1 timestamptz;
  BEGIN
    IF NOT (coalesce(current_setting('app.is_admin', true), '') = 'on' AND NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
            AND p_from IS NOT NULL AND p_to IS NOT NULL AND p_from <= p_to AND p_to - p_from + 1 <= 90) THEN
      RETURN;
    END IF;
    t0 := p_from::timestamp AT TIME ZONE 'UTC';
    t1 := (p_to + 1)::timestamp AT TIME ZONE 'UTC';
    RETURN QUERY
    WITH ev AS (
      SELECT s.created_at AS ts, s.user_email AS u, 1 AS c_created, NULL::bigint AS sid, 0 AS turns, 0 AS a_created, 0 AS a_edits, 0 AS images,
             0 AS t_calls, 0 AS t_err, 0 AS m_calls, 0::bigint AS ptok, 0::bigint AS ctok, 0::numeric AS cost, 0 AS unp
        FROM ai_prism.chat_sessions s
       WHERE s.created_at >= t0 AND s.created_at < t1 AND (p_user IS NULL OR s.user_email = p_user)
      UNION ALL
      SELECT m.created_at, s.user_email, 0, NULL, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
        FROM ai_prism.chat_messages m JOIN ai_prism.chat_sessions s ON s.id = m.session_id
       WHERE m.role = 'assistant' AND m.created_at >= t0 AND m.created_at < t1 AND (p_user IS NULL OR s.user_email = p_user)
      UNION ALL
      SELECT v.created_at, v.created_by, 0, NULL, 0, (v.source = 'chat_create')::int, (v.source <> 'chat_create')::int, 0, 0, 0, 0, 0, 0, 0, 0
        FROM ai_prism.artifact_versions v
       WHERE v.created_at >= t0 AND v.created_at < t1 AND v.source NOT IN ('backfill', 'legacy') AND (p_user IS NULL OR v.created_by = p_user)
      UNION ALL
      SELECT l.created_at, l.user_email, 0, CASE WHEN l.kind = 'chat' THEN l.session_id END, 0, 0, 0, (l.kind = 'image')::int, 0, 0,
             (l.kind <> 'image')::int, coalesce(l.prompt_tokens, 0)::bigint, coalesce(l.completion_tokens, 0)::bigint, coalesce(l.cost_usd, 0),
             (l.cost_usd IS NULL)::int
        FROM ai_prism.usage_ledger l
       WHERE l.created_at >= t0 AND l.created_at < t1 AND (p_user IS NULL OR l.user_email = p_user)
      UNION ALL
      SELECT c.created_at, s.user_email, 0, NULL, 0, 0, 0, 0, 1, (c.status IN ('error', 'failed'))::int, 0, 0, 0, 0, 0
        FROM ai_prism.chat_tool_calls c
        JOIN ai_prism.chat_messages m ON m.id = c.message_id JOIN ai_prism.chat_sessions s ON s.id = m.session_id
       WHERE c.created_at >= t0 AND c.created_at < t1 AND (p_user IS NULL OR s.user_email = p_user)
    )
    SELECT (e.ts AT TIME ZONE 'UTC')::date, e.u,
           sum(e.c_created)::int, count(DISTINCT e.sid)::int, sum(e.turns)::int, sum(e.a_created)::int, sum(e.a_edits)::int, sum(e.images)::int,
           sum(e.t_calls)::int, sum(e.t_err)::int, sum(e.m_calls)::int, sum(e.ptok)::bigint, sum(e.ctok)::bigint, sum(e.cost), sum(e.unp)::int,
           max(e.ts)
      FROM ev e
     GROUP BY 1, 2
     ORDER BY 1, 2;
  EXCEPTION WHEN insufficient_privilege THEN
    RETURN; -- the function's owner cannot read a table (it was handed to another role): no access, no rows, no error
  END
  $fn$;

-- One row per key of the dimension: 'kind' and 'model' (usage_ledger), 'tool' (chat_tool_calls.tool_name, cut at 128), 'artifact_kind'
-- (artifact_versions). Any other dimension returns nothing. Top-N and the (other) bucket are the caller's.
CREATE OR REPLACE FUNCTION ai_prism.aip_admin_activity_breakdown(p_from date, p_to date, p_dim text, p_user text)
  RETURNS TABLE (key text, calls int, errors int, cost_usd numeric, unpriced int, users int)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  SET statement_timeout = '10s'
  AS $fn$
  #variable_conflict use_column
  DECLARE
    t0 timestamptz;
    t1 timestamptz;
  BEGIN
    IF NOT (coalesce(current_setting('app.is_admin', true), '') = 'on' AND NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
            AND p_from IS NOT NULL AND p_to IS NOT NULL AND p_from <= p_to AND p_to - p_from + 1 <= 90
            AND p_dim IN ('kind', 'model', 'tool', 'artifact_kind')) THEN
      RETURN;
    END IF;
    t0 := p_from::timestamp AT TIME ZONE 'UTC';
    t1 := (p_to + 1)::timestamp AT TIME ZONE 'UTC';
    IF p_dim IN ('kind', 'model') THEN
      RETURN QUERY
      SELECT CASE WHEN p_dim = 'kind' THEN l.kind ELSE coalesce(l.model, '(unknown)') END,
             count(*)::int, 0, coalesce(sum(l.cost_usd), 0), (count(*) FILTER (WHERE l.cost_usd IS NULL))::int, count(DISTINCT l.user_email)::int
        FROM ai_prism.usage_ledger l
       WHERE l.created_at >= t0 AND l.created_at < t1 AND (p_user IS NULL OR l.user_email = p_user)
       GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 500;
    ELSIF p_dim = 'tool' THEN
      RETURN QUERY
      SELECT left(c.tool_name, 128), count(*)::int, (count(*) FILTER (WHERE c.status IN ('error', 'failed')))::int, 0::numeric, 0, count(DISTINCT s.user_email)::int
        FROM ai_prism.chat_tool_calls c
        JOIN ai_prism.chat_messages m ON m.id = c.message_id JOIN ai_prism.chat_sessions s ON s.id = m.session_id
       WHERE c.created_at >= t0 AND c.created_at < t1 AND (p_user IS NULL OR s.user_email = p_user)
       GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 500;
    ELSE
      RETURN QUERY
      SELECT v.artifact_kind, count(*)::int, 0, 0::numeric, 0, count(DISTINCT v.created_by)::int
        FROM ai_prism.artifact_versions v
       WHERE v.created_at >= t0 AND v.created_at < t1 AND v.source NOT IN ('backfill', 'legacy') AND (p_user IS NULL OR v.created_by = p_user)
       GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 500;
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    RETURN;
  END
  $fn$;

-- The oldest artifact version: when it is later than the period's start, the page says artifacts made before versioning are not counted.
CREATE OR REPLACE FUNCTION ai_prism.aip_admin_first_artifact_version() RETURNS timestamptz
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  SET statement_timeout = '10s'
  AS $fn$
  DECLARE
    t timestamptz;
  BEGIN
    IF NOT (coalesce(current_setting('app.is_admin', true), '') = 'on' AND NULLIF(current_setting('app.user_email', true), '') IS NOT NULL) THEN
      RETURN NULL;
    END IF;
    SELECT min(v.created_at) INTO t FROM ai_prism.artifact_versions v WHERE v.source NOT IN ('backfill', 'legacy');
    RETURN t;
  EXCEPTION WHEN insufficient_privilege THEN
    RETURN NULL;
  END
  $fn$;

-- ---- shares -----------------------------------------------------------------------------------------------------------------------------
-- Every share of every user, as metadata. NEVER selected: token, title, snapshot, data_sources. `snapshot` is read inside only for the
-- manifest test (->> 'v') that names the grant. status: revoked > expired (expires_at <= now(); NULL = never) > active. p_status is
-- 'active' (the default), 'expired', 'revoked' or 'all'; p_owner an exact lowercase e-mail. A keyset page of at most 101 rows.
CREATE OR REPLACE FUNCTION ai_prism.aip_admin_list_shares_v2(p_limit int, p_before_at timestamptz, p_before_id bigint, p_status text, p_owner text)
  RETURNS TABLE (id bigint, mode text, kind text, artifact_kind text, artifact_id bigint, created_by text, created_at timestamptz,
                 expires_at timestamptz, revoked_at timestamptz, status text, recipients jsonb, recipients_total int, version_nos int[],
                 last_viewed_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  SET statement_timeout = '10s'
  AS $fn$
  #variable_conflict use_column
  BEGIN
    IF NOT (coalesce(current_setting('app.is_admin', true), '') = 'on' AND NULLIF(current_setting('app.user_email', true), '') IS NOT NULL
            AND coalesce(p_status, 'active') IN ('active', 'expired', 'revoked', 'all')) THEN
      RETURN;
    END IF;
    RETURN QUERY
    SELECT s.id, s.mode, s.kind, s.artifact_kind, s.artifact_id, s.created_by, s.created_at, s.expires_at, s.revoked_at, x.st,
           (SELECT coalesce(jsonb_agg(r.j ORDER BY r.k, r.p), '[]'::jsonb)
              FROM (SELECT sr.kind AS k, sr.principal AS p,
                           jsonb_build_object('kind', sr.kind, 'principal', sr.principal, 'role', sr.role,
                                              'access', ai_prism.aip_share_access(s.kind, s.mode, s.snapshot, sr.role)) AS j
                      FROM ai_prism.share_recipients sr WHERE sr.share_id = s.id ORDER BY sr.kind, sr.principal LIMIT 50) r),
           (SELECT count(*)::int FROM ai_prism.share_recipients sr WHERE sr.share_id = s.id),
           CASE WHEN s.kind = 'artifact' AND s.mode = 'snapshot' AND s.snapshot ->> 'v' = '2'
                THEN (SELECT array_agg(av.version_no ORDER BY av.version_no)
                        FROM ai_prism.share_versions sv JOIN ai_prism.artifact_versions av ON av.id = sv.version_id WHERE sv.share_id = s.id) END,
           (SELECT max(a.at) FROM ai_prism.admin_audit a WHERE a.action = 'share.view' AND a.target = 'share:' || s.id)
      FROM ai_prism.shares s
     CROSS JOIN LATERAL (SELECT CASE WHEN s.revoked_at IS NOT NULL THEN 'revoked'
                                     WHEN s.expires_at IS NOT NULL AND s.expires_at <= now() THEN 'expired'
                                     ELSE 'active' END AS st) x
     WHERE (coalesce(p_status, 'active') = 'all' OR x.st = coalesce(p_status, 'active'))
       AND (p_owner IS NULL OR s.created_by = p_owner)
       AND (p_before_at IS NULL OR p_before_id IS NULL OR (s.created_at, s.id) < (p_before_at, p_before_id))
     ORDER BY s.created_at DESC, s.id DESC
     LIMIT least(greatest(coalesce(p_limit, 25), 1), 101);
  EXCEPTION WHEN insufficient_privilege THEN
    RETURN;
  END
  $fn$;

-- Revokes one ACTIVE share, tells its owner and writes its audit row, in the caller's transaction (aips_share_guard keeps the revoke one-way):
-- the audit row is part of the function, so no caller can revoke without it (QA r1: the app wrapper alone was skippable). p_reason is 1..500
-- characters after trimming; NULL only for the transitional DELETE route. p_actor_hash is the app's keyed actor hash and p_details its redacted
-- details (the app owns the key and the redaction); without them the audit row carries aip_actor_hash() and {by, reason}. Always one result row:
-- revoked = false (nothing written) for an unknown or inactive share, or without the flag and an identity. The owner is not notified of a
-- revoke of her own share. The payload's reason is cut at 375 characters when over 1500 bytes, so the notification (2048-byte cap) can never
-- refuse a valid revoke. Trust model (D98): the flag and identity are the trusted server's assertions, as for every policy since 0003.
DROP FUNCTION IF EXISTS ai_prism.aip_admin_revoke_share_v2(bigint, text);
CREATE OR REPLACE FUNCTION ai_prism.aip_admin_revoke_share_v2(p_id bigint, p_reason text, p_actor_hash text DEFAULT NULL, p_details jsonb DEFAULT NULL)
  RETURNS TABLE (revoked boolean, owner text, kind text, artifact_kind text, artifact_id bigint)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
  #variable_conflict use_column
  DECLARE
    v_reason text := btrim(p_reason);
    r record;
  BEGIN
    IF p_reason IS NOT NULL AND length(v_reason) NOT BETWEEN 1 AND 500 THEN
      RAISE EXCEPTION 'reason must be 1 to 500 characters' USING ERRCODE = '22023';
    END IF;
    IF NOT (coalesce(current_setting('app.is_admin', true), '') = 'on' AND NULLIF(current_setting('app.user_email', true), '') IS NOT NULL) THEN
      RETURN QUERY SELECT false, NULL::text, NULL::text, NULL::text, NULL::bigint;
      RETURN;
    END IF;
    UPDATE ai_prism.shares s SET revoked_at = now()
     WHERE s.id = p_id AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > now())
    RETURNING s.id, s.created_by, s.kind, s.artifact_kind, s.artifact_id INTO r;
    IF NOT FOUND THEN
      RETURN QUERY SELECT false, NULL::text, NULL::text, NULL::text, NULL::bigint;
      RETURN;
    END IF;
    INSERT INTO ai_prism.admin_audit (actor_hash, action, target, details)
    VALUES (coalesce(NULLIF(p_actor_hash, ''), ai_prism.aip_actor_hash(), 'unknown'), 'share.revoke', 'share:' || r.id,
            coalesce(p_details, CASE WHEN v_reason IS NULL THEN jsonb_build_object('by', 'admin') ELSE jsonb_build_object('by', 'admin', 'reason', v_reason) END));
    IF r.created_by IS DISTINCT FROM lower(current_setting('app.user_email', true)) THEN
      PERFORM ai_prism.aip_notify(r.created_by, 'share.revoked', jsonb_build_object(
        'shareId', r.id::text, 'kind', r.kind, 'artifactKind', r.artifact_kind, 'artifactId', r.artifact_id::text,
        'reason', CASE WHEN octet_length(v_reason) > 1500 THEN left(v_reason, 375) ELSE v_reason END, 'at', now()));
    END IF;
    RETURN QUERY SELECT true, r.created_by, r.kind, r.artifact_kind, r.artifact_id;
  END
  $fn$;

DROP FUNCTION IF EXISTS ai_prism.aip_admin_list_shares(integer, timestamptz, bigint);
DROP FUNCTION IF EXISTS ai_prism.aip_admin_revoke_share(bigint);
