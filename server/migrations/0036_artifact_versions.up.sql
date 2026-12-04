-- 0036_artifact_versions (v2-scope versioning-v1, design-versioning.md §4.2-4.5): an artifact keeps ONE identity and a numbered, immutable history.
--
-- The head tables chat_decks, chat_spreadsheets and chat_documents keep the CURRENT content (every existing reader is untouched); ai_prism.artifact_versions
-- holds full snapshots of every version. The versions are written BY THE DATABASE, from triggers on the head row (the 0026 artifact.delete audit
-- pattern: SECURITY DEFINER plus a policy that admits only a trigger run by a definer function), so the head UPDATE's own policies are the only write
-- gate and there is no second copy of the access predicate to drift. This file only adds structure: no route, UI or write path reads or sets it yet
-- (versioning-v2 onwards); with `app.version_source` / `app.lease_gate` unset the heads behave exactly as before.
--
-- HEAD COLUMNS (ADD COLUMN IF NOT EXISTS, constant defaults: no rewrite):
--   version_no     latest version number; 0 = a LEGACY, unversioned row (every row that exists at the upgrade). Sealed lazily by its first versioned write.
--   head_dirty     the head has autosaved edits that no version holds yet (set by a content change without a bump, cleared by a bump)
--   version_phase  idle | generating | reviewing; only meaningful while the lease (tweak_claim, 0014/0021) is live, and forced back to idle when it is cleared
--   superseded_by  set only by the owner-run backfill (a legacy duplicate chain); hides the row from lists. Nothing here writes it.
--
-- TABLES
--   artifact_versions  one row per (artifact_kind, artifact_id, version_no); polymorphic (no FK to the head; the delete trigger cleans it), session_id
--                      cascades with the chat. sealed_at NULL = an OPEN version (being generated); at most one per artifact (partial unique index).
--   share_versions     the versions a `versions` share lists (by reference, design §3.3). A recipient reads exactly those rows.
--
-- TRIGGERS (all pinned search_path)
--   aipv_head_before  BEFORE INSERT OR UPDATE on the 3 heads: version_no rules (INSERT = 1; UPDATE stays or +1; a legacy 0 becomes 1 when its content is
--                     unchanged, or 2), head_dirty, the phase, and the LOCK: while the lease is live a content or version write that is not the holder's
--                     raises 55006 (object_in_use) with the phase in DETAIL. The lock is ON BY DEFAULT: a write path that forgot every helper is
--                     refused too (a backstop must guard the path that forgot). The holder is exempt: the transaction's `app.artifact_claim` equal
--                     to the live tweak_claim (server/artifactLease.ts withLeaseWrite, and the claim-fenced final write of the AI edits in db.ts).
--                     V1-ONLY OPT-OUT: a transaction that sets `app.lease_gate = 'legacy'` (server/artifactLease.ts markLegacyWrite) skips the lock;
--                     today's unclaimed manual save and autosave use it, so V1 changes no behaviour. versioning-v2 removes every caller and ships a
--                     migration that drops the branch from this function: a setting that switches the lock off must not outlive its last caller.
--   aipv_head_after   AFTER INSERT OR UPDATE, SECURITY DEFINER: INSERT writes v1 (sealed); a bump writes vN+1 (sealed, or OPEN while the lease phase is not
--                     idle); the holder's later content writes AMEND the open row; the phase going back to idle SEALS it; an open row whose lease lapsed
--                     is sealed review = 'incomplete' by the next write; a legacy row is sealed as v1 `legacy` first. The source comes from
--                     `app.version_source`, validated against the CHECK list (an unknown value is studio_save); the review outcome from `app.version_review`.
--   aipv_head_delete  BEFORE DELETE, SECURITY DEFINER: deletes the artifact's versions (share_versions cascades by FK), as aips_artifact_share_cleanup
--                     (0027) does for shares. BEFORE, not AFTER: a DELETE with a WHERE also needs the SELECT policies, and once the head row is gone
--                     aipv_parent_read_* can no longer see its versions, so an AFTER trigger would delete nothing. (A chat delete needs no trigger: the
--                     session_id foreign key cascades.)
--   aipv_version_guard BEFORE UPDATE on artifact_versions: a sealed row never changes, and identity columns never change.
--
-- RLS (ENABLE + FORCE on both tables; nine policies)
--   artifact_versions: aipv_parent_read_{deck,spreadsheet,document} (a version is readable exactly when its head row is, under the caller's own RLS on
--   the head: no second copy of artifactReadSql), aipv_share_read (InitPlan id set of the versions a valid share lists), and trigger-only INSERT, UPDATE
--   (open rows only) and DELETE (the 0026 policy: pg_trigger_depth() > 0 AND current_user <> session_user). Nobody else can write.
--   share_versions: aipsv_read (the sharer, and a valid recipient), aipsv_insert (the share is the caller's, snapshot v2, created IN THIS TRANSACTION so a
--   share's version set is immutable, and the version is a SEALED version of the share's own artifact that the caller can read). No UPDATE or DELETE
--   policy: rows go by cascade only.
--   Every share validity check goes through aip_share_valid (via aip_my_share_ids), so w1-share's NULL "never expires" (0031) is inherited.
--
-- aip_share_access(kind, mode, snapshot, role) names a share's grant in one place (design §4.5; item 28 and the API use it). IMMUTABLE, no table access.
-- Not here: the owner-run backfill (versioning-v7).
-- DDL only (after 0003 a migration never touches rows), idempotent (IF NOT EXISTS, CREATE OR REPLACE, drop + create). Down: 0036_artifact_versions.down.sql.

-- ---- head columns ----------------------------------------------------------------------

ALTER TABLE ai_prism.chat_decks ADD COLUMN IF NOT EXISTS version_no INT NOT NULL DEFAULT 0;
ALTER TABLE ai_prism.chat_decks ADD COLUMN IF NOT EXISTS head_dirty BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE ai_prism.chat_decks ADD COLUMN IF NOT EXISTS version_phase TEXT NOT NULL DEFAULT 'idle' CHECK (version_phase IN ('idle', 'generating', 'reviewing'));
ALTER TABLE ai_prism.chat_decks ADD COLUMN IF NOT EXISTS superseded_by BIGINT;
ALTER TABLE ai_prism.chat_spreadsheets ADD COLUMN IF NOT EXISTS version_no INT NOT NULL DEFAULT 0;
ALTER TABLE ai_prism.chat_spreadsheets ADD COLUMN IF NOT EXISTS head_dirty BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE ai_prism.chat_spreadsheets ADD COLUMN IF NOT EXISTS version_phase TEXT NOT NULL DEFAULT 'idle' CHECK (version_phase IN ('idle', 'generating', 'reviewing'));
ALTER TABLE ai_prism.chat_spreadsheets ADD COLUMN IF NOT EXISTS superseded_by BIGINT;
ALTER TABLE ai_prism.chat_documents ADD COLUMN IF NOT EXISTS version_no INT NOT NULL DEFAULT 0;
ALTER TABLE ai_prism.chat_documents ADD COLUMN IF NOT EXISTS head_dirty BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE ai_prism.chat_documents ADD COLUMN IF NOT EXISTS version_phase TEXT NOT NULL DEFAULT 'idle' CHECK (version_phase IN ('idle', 'generating', 'reviewing'));
ALTER TABLE ai_prism.chat_documents ADD COLUMN IF NOT EXISTS superseded_by BIGINT;

-- ---- tables ------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ai_prism.artifact_versions (
  id BIGSERIAL PRIMARY KEY,
  artifact_kind TEXT NOT NULL CHECK (artifact_kind IN ('deck', 'spreadsheet', 'document')),
  artifact_id BIGINT NOT NULL,
  -- the retention sweep and a chat delete cascade here
  session_id BIGINT NOT NULL REFERENCES ai_prism.chat_sessions(id) ON DELETE CASCADE,
  version_no INT NOT NULL CHECK (version_no >= 1),
  title TEXT NOT NULL CHECK (length(title) <= 300),
  -- deck {slides, meta}, spreadsheet {spec}, document {markdown}
  content JSONB NOT NULL,
  content_bytes INT NOT NULL,
  -- server-side only: makes a no-op version detectable
  content_sha256 TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('chat_create', 'chat_edit', 'studio_save', 'studio_ai', 'draft_seal', 'restore', 'legacy', 'backfill', 'fork')),
  base_version_no INT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- NULL = open (being generated)
  sealed_at TIMESTAMPTZ,
  review TEXT NOT NULL DEFAULT 'none' CHECK (review IN ('none', 'passed', 'fixed', 'incomplete')),
  UNIQUE (artifact_kind, artifact_id, version_no)
);
CREATE INDEX IF NOT EXISTS idx_artifact_versions_session ON ai_prism.artifact_versions (session_id);
-- at most one open version per artifact
CREATE UNIQUE INDEX IF NOT EXISTS idx_artifact_versions_open ON ai_prism.artifact_versions (artifact_kind, artifact_id) WHERE sealed_at IS NULL;

CREATE TABLE IF NOT EXISTS ai_prism.share_versions (
  share_id BIGINT NOT NULL REFERENCES ai_prism.shares(id) ON DELETE CASCADE,
  version_id BIGINT NOT NULL REFERENCES ai_prism.artifact_versions(id) ON DELETE CASCADE,
  PRIMARY KEY (share_id, version_id)
);
CREATE INDEX IF NOT EXISTS idx_share_versions_version ON ai_prism.share_versions (version_id);

-- ---- functions ---------------------------------------------------------------------------

-- the content a version holds, from the row as jsonb (to_jsonb(NEW)): one place that names the content columns of the three kinds
CREATE OR REPLACE FUNCTION ai_prism.aipv_body(k text, r jsonb) RETURNS jsonb
  LANGUAGE sql IMMUTABLE
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT CASE k
      WHEN 'deck' THEN jsonb_build_object('slides', CASE WHEN jsonb_typeof(r -> 'slides') = 'array' THEN r -> 'slides' ELSE '[]'::jsonb END,
                                          'meta', CASE WHEN jsonb_typeof(r -> 'meta') = 'object' THEN r -> 'meta' ELSE '{}'::jsonb END)
      WHEN 'spreadsheet' THEN jsonb_build_object('spec', CASE WHEN jsonb_typeof(r -> 'spec') = 'object' THEN r -> 'spec' ELSE '{}'::jsonb END)
      ELSE jsonb_build_object('markdown', coalesce(r -> 'markdown', '""'::jsonb))
    END
  $fn$;

CREATE OR REPLACE FUNCTION ai_prism.aipv_head_before() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ai_prism, pg_temp
  AS $fn$
DECLARE
  k text := TG_ARGV[0];
  live boolean;
  holder boolean;
  changed boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.version_no := 1;
    NEW.head_dirty := false;
    IF NEW.tweak_claim IS NULL OR NEW.tweak_claim_until IS NULL THEN NEW.version_phase := 'idle'; END IF;
    RETURN NEW;
  END IF;

  live := OLD.tweak_claim IS NOT NULL AND OLD.tweak_claim_until IS NOT NULL AND OLD.tweak_claim_until > now();
  holder := live AND coalesce(current_setting('app.artifact_claim', true), '') = OLD.tweak_claim::text;
  changed := (to_jsonb(OLD) ->> 'title') IS DISTINCT FROM (to_jsonb(NEW) ->> 'title')
          OR ai_prism.aipv_body(k, to_jsonb(OLD)) IS DISTINCT FROM ai_prism.aipv_body(k, to_jsonb(NEW));

  -- the lock: a content or version write under a live lease that is not the holder's. On by default; only the V1 legacy opt-out skips it (see the header).
  IF coalesce(current_setting('app.lease_gate', true), '') <> 'legacy' AND live AND NOT holder
     AND (changed OR NEW.version_no IS DISTINCT FROM OLD.version_no) THEN
    RAISE EXCEPTION 'the artifact is being edited' USING ERRCODE = '55006', DETAIL = OLD.version_phase;
  END IF;

  NEW.head_dirty := OLD.head_dirty;
  IF NEW.version_no IS DISTINCT FROM OLD.version_no THEN
    IF OLD.version_no = 0 THEN
      IF NEW.version_no = 1 THEN
        IF changed THEN RAISE EXCEPTION 'a legacy artifact is sealed with its content unchanged' USING ERRCODE = '23514'; END IF;
      ELSIF NEW.version_no <> 2 THEN
        RAISE EXCEPTION 'a legacy artifact moves to version 1 or 2' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.version_no <> OLD.version_no + 1 THEN
      RAISE EXCEPTION 'a version number only goes up by one' USING ERRCODE = '23514';
    END IF;
    NEW.head_dirty := false;
  ELSIF changed THEN
    IF OLD.version_no = 0 THEN
      -- a legacy row's first edit without a bump keeps its past: the AFTER trigger seals the OLD content as v1 `legacy`, the head is a draft on top of it
      NEW.version_no := 1;
      NEW.head_dirty := true;
    ELSIF holder AND OLD.version_phase <> 'idle'
          AND EXISTS (SELECT 1 FROM ai_prism.artifact_versions v WHERE v.artifact_kind = k AND v.artifact_id = OLD.id AND v.sealed_at IS NULL) THEN
      NULL; -- the holder amending its open version is not an unsaved draft
    ELSE
      NEW.head_dirty := true;
    END IF;
  END IF;

  -- the phase means something only while a lease is held
  IF NEW.tweak_claim IS NULL OR NEW.tweak_claim_until IS NULL THEN NEW.version_phase := 'idle'; END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION ai_prism.aipv_head_before() FROM PUBLIC;

CREATE OR REPLACE FUNCTION ai_prism.aipv_head_after() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
DECLARE
  k text := TG_ARGV[0];
  vn jsonb := to_jsonb(NEW);
  vo jsonb;
  body jsonb;
  obody jsonb;
  me text := lower(coalesce(nullif(current_setting('app.user_email', true), ''), NEW.updated_by, NEW.user_email));
  src text := coalesce(nullif(current_setting('app.version_source', true), ''), 'studio_save');
  rev text := nullif(current_setting('app.version_review', true), '');
  live boolean;
  holder boolean;
  changed boolean;
  open_no int;
BEGIN
  IF src <> ALL (ARRAY['chat_create', 'chat_edit', 'studio_save', 'studio_ai', 'draft_seal', 'restore', 'legacy', 'backfill', 'fork']) THEN src := 'studio_save'; END IF;
  IF rev IS NOT NULL AND rev <> ALL (ARRAY['passed', 'fixed']) THEN rev := NULL; END IF;

  IF TG_OP = 'INSERT' THEN
    body := ai_prism.aipv_body(k, vn);
    INSERT INTO ai_prism.artifact_versions (artifact_kind, artifact_id, session_id, version_no, title, content, content_bytes, content_sha256, source, created_by, sealed_at)
    VALUES (k, NEW.id, NEW.session_id, 1, left(NEW.title, 300), body, octet_length(body::text),
            encode(sha256(convert_to(NEW.title || E'\n' || body::text, 'UTF8')), 'hex'),
            CASE WHEN src = 'fork' THEN 'fork' ELSE 'chat_create' END, me, now());
    RETURN NULL;
  END IF;

  SELECT v.version_no INTO open_no FROM ai_prism.artifact_versions v WHERE v.artifact_kind = k AND v.artifact_id = OLD.id AND v.sealed_at IS NULL;
  IF open_no IS NULL AND NEW.version_no = OLD.version_no THEN RETURN NULL; END IF; -- the common case: nothing to record

  live := OLD.tweak_claim IS NOT NULL AND OLD.tweak_claim_until IS NOT NULL AND OLD.tweak_claim_until > now();
  holder := live AND coalesce(current_setting('app.artifact_claim', true), '') = OLD.tweak_claim::text;

  -- an open version nobody holds any more (the lease lapsed, or another holder took over): sealed incomplete, nothing is lost
  IF open_no IS NOT NULL AND NOT holder THEN
    UPDATE ai_prism.artifact_versions SET sealed_at = now(), review = 'incomplete' WHERE artifact_kind = k AND artifact_id = OLD.id AND version_no = open_no;
    open_no := NULL;
  END IF;

  -- a legacy row's first versioned write seals what it was as v1
  IF OLD.version_no = 0 AND NEW.version_no >= 1 THEN
    vo := to_jsonb(OLD);
    obody := ai_prism.aipv_body(k, vo);
    INSERT INTO ai_prism.artifact_versions (artifact_kind, artifact_id, session_id, version_no, title, content, content_bytes, content_sha256, source, created_by, sealed_at)
    VALUES (k, OLD.id, OLD.session_id, 1, left(OLD.title, 300), obody, octet_length(obody::text),
            encode(sha256(convert_to(OLD.title || E'\n' || obody::text, 'UTF8')), 'hex'), 'legacy', lower(OLD.user_email), now())
    ON CONFLICT (artifact_kind, artifact_id, version_no) DO NOTHING;
  END IF;

  IF NEW.version_no > OLD.version_no AND NEW.version_no >= 2 THEN
    IF open_no IS NOT NULL THEN
      UPDATE ai_prism.artifact_versions SET sealed_at = now(), review = coalesce(rev, 'incomplete') WHERE artifact_kind = k AND artifact_id = OLD.id AND version_no = open_no;
    END IF;
    body := ai_prism.aipv_body(k, vn);
    INSERT INTO ai_prism.artifact_versions (artifact_kind, artifact_id, session_id, version_no, title, content, content_bytes, content_sha256, source, base_version_no, created_by, sealed_at, review)
    VALUES (k, NEW.id, NEW.session_id, NEW.version_no, left(NEW.title, 300), body, octet_length(body::text),
            encode(sha256(convert_to(NEW.title || E'\n' || body::text, 'UTF8')), 'hex'), src, greatest(OLD.version_no, 1), me,
            CASE WHEN NEW.version_phase = 'idle' THEN now() END, coalesce(rev, 'none'));
  ELSIF NEW.version_no = OLD.version_no AND open_no IS NOT NULL THEN
    -- the holder amends its open version; the phase going back to idle seals it
    vo := to_jsonb(OLD);
    changed := (vo ->> 'title') IS DISTINCT FROM (vn ->> 'title') OR ai_prism.aipv_body(k, vo) IS DISTINCT FROM ai_prism.aipv_body(k, vn);
    IF changed OR rev IS NOT NULL OR NEW.version_phase = 'idle' THEN
      body := ai_prism.aipv_body(k, vn);
      UPDATE ai_prism.artifact_versions
         SET title = left(NEW.title, 300), content = body, content_bytes = octet_length(body::text),
             content_sha256 = encode(sha256(convert_to(NEW.title || E'\n' || body::text, 'UTF8')), 'hex'),
             review = coalesce(rev, review), sealed_at = CASE WHEN NEW.version_phase = 'idle' THEN now() END
       WHERE artifact_kind = k AND artifact_id = OLD.id AND version_no = open_no;
    END IF;
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION ai_prism.aipv_head_after() FROM PUBLIC;

CREATE OR REPLACE FUNCTION ai_prism.aipv_head_delete() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
BEGIN
  DELETE FROM ai_prism.artifact_versions WHERE artifact_kind = TG_ARGV[0] AND artifact_id = OLD.id;
  RETURN OLD;
END
$fn$;
REVOKE ALL ON FUNCTION ai_prism.aipv_head_delete() FROM PUBLIC;

CREATE OR REPLACE FUNCTION ai_prism.aipv_version_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ai_prism, pg_temp
  AS $fn$
BEGIN
  IF OLD.sealed_at IS NOT NULL THEN
    RAISE EXCEPTION 'a sealed version is immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW.artifact_kind IS DISTINCT FROM OLD.artifact_kind OR NEW.artifact_id IS DISTINCT FROM OLD.artifact_id OR NEW.session_id IS DISTINCT FROM OLD.session_id
     OR NEW.version_no IS DISTINCT FROM OLD.version_no OR NEW.source IS DISTINCT FROM OLD.source OR NEW.base_version_no IS DISTINCT FROM OLD.base_version_no
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'the identity of a version cannot change' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION ai_prism.aipv_version_guard() FROM PUBLIC;

-- the versions of the shares the caller is a valid recipient of ('{}' without identity); validity (revoked, expired, NULL = never, the admin switch) is
-- aip_share_valid's, through aip_my_share_ids. An InitPlan id set in aipv_share_read.
CREATE OR REPLACE FUNCTION ai_prism.aip_my_shared_version_ids() RETURNS bigint[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT coalesce(array_agg(DISTINCT sv.version_id ORDER BY sv.version_id), '{}'::bigint[])
      FROM ai_prism.share_versions sv
     WHERE sv.share_id = ANY (ai_prism.aip_my_share_ids())
  $fn$;

-- the name of a share's grant, from the columns of a share and the role of its recipient: chat_snapshot, chat_live_{view,edit,manage}, and for an artifact
-- all_versions (live, view), edit / manage (live), versions (a snapshot whose manifest is v2: the list is in share_versions) and legacy_snapshot (a content
-- copy, v1 or no manifest). NULL for anything that is not a grant. A snapshot recipient is always `view` (the role guard of 0027), so its role is not read.
CREATE OR REPLACE FUNCTION ai_prism.aip_share_access(p_kind text, p_mode text, p_snapshot jsonb, p_role text) RETURNS text
  LANGUAGE sql IMMUTABLE
  SET search_path = ai_prism, pg_temp
  AS $fn$
    SELECT CASE
      WHEN p_kind = 'chat' AND p_mode = 'snapshot' AND p_role IN ('view') THEN 'chat_snapshot'
      WHEN p_kind = 'chat' AND p_mode = 'live' AND p_role IN ('view', 'edit', 'manage') THEN 'chat_live_' || p_role
      WHEN p_kind = 'artifact' AND p_mode = 'live' AND p_role = 'view' THEN 'all_versions'
      WHEN p_kind = 'artifact' AND p_mode = 'live' AND p_role IN ('edit', 'manage') THEN p_role
      WHEN p_kind = 'artifact' AND p_mode = 'snapshot' AND coalesce(p_role, 'view') = 'view'
        THEN CASE WHEN p_snapshot ->> 'v' = '2' THEN 'versions' ELSE 'legacy_snapshot' END
      ELSE NULL
    END
  $fn$;

-- ---- triggers ---------------------------------------------------------------------------

DROP TRIGGER IF EXISTS aipv_version_guard ON ai_prism.artifact_versions;
CREATE TRIGGER aipv_version_guard BEFORE UPDATE ON ai_prism.artifact_versions FOR EACH ROW EXECUTE FUNCTION ai_prism.aipv_version_guard();

DO $trg$
DECLARE
  t text;
  k text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chat_decks', 'chat_spreadsheets', 'chat_documents'] LOOP
    k := CASE t WHEN 'chat_decks' THEN 'deck' WHEN 'chat_spreadsheets' THEN 'spreadsheet' ELSE 'document' END;
    EXECUTE format('DROP TRIGGER IF EXISTS aipv_head_before ON ai_prism.%I', t);
    EXECUTE format('CREATE TRIGGER aipv_head_before BEFORE INSERT OR UPDATE ON ai_prism.%I FOR EACH ROW EXECUTE FUNCTION ai_prism.aipv_head_before(%L)', t, k);
    EXECUTE format('DROP TRIGGER IF EXISTS aipv_head_after ON ai_prism.%I', t);
    EXECUTE format('CREATE TRIGGER aipv_head_after AFTER INSERT OR UPDATE ON ai_prism.%I FOR EACH ROW EXECUTE FUNCTION ai_prism.aipv_head_after(%L)', t, k);
    EXECUTE format('DROP TRIGGER IF EXISTS aipv_head_delete ON ai_prism.%I', t);
    EXECUTE format('CREATE TRIGGER aipv_head_delete BEFORE DELETE ON ai_prism.%I FOR EACH ROW EXECUTE FUNCTION ai_prism.aipv_head_delete(%L)', t, k);
  END LOOP;
END
$trg$;

-- ---- policies ----------------------------------------------------------------------------

ALTER TABLE ai_prism.artifact_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.artifact_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.share_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.share_versions FORCE ROW LEVEL SECURITY;

DO $up$
DECLARE
  me constant text := 'NULLIF(current_setting(''app.user_email'', true), '''')';
  trig constant text := 'pg_trigger_depth() > 0 AND current_user <> session_user';
  t text;
  k text;
BEGIN
  -- idempotent re-run: drop ONLY the policies this migration creates, by exact name
  EXECUTE 'DROP POLICY IF EXISTS aipv_parent_read_deck ON ai_prism.artifact_versions';
  EXECUTE 'DROP POLICY IF EXISTS aipv_parent_read_spreadsheet ON ai_prism.artifact_versions';
  EXECUTE 'DROP POLICY IF EXISTS aipv_parent_read_document ON ai_prism.artifact_versions';
  EXECUTE 'DROP POLICY IF EXISTS aipv_share_read ON ai_prism.artifact_versions';
  EXECUTE 'DROP POLICY IF EXISTS aipv_trigger_insert ON ai_prism.artifact_versions';
  EXECUTE 'DROP POLICY IF EXISTS aipv_trigger_update ON ai_prism.artifact_versions';
  EXECUTE 'DROP POLICY IF EXISTS aipv_trigger_delete ON ai_prism.artifact_versions';
  EXECUTE 'DROP POLICY IF EXISTS aipsv_read ON ai_prism.share_versions';
  EXECUTE 'DROP POLICY IF EXISTS aipsv_insert ON ai_prism.share_versions';

  -- a version is readable exactly when its head row is: the subquery runs under the caller's own RLS on the head table (owner, chat creator, project
  -- member, live recipient of the chat or the artifact). A primary-key probe per version row, not a definer call.
  FOREACH t IN ARRAY ARRAY['chat_decks', 'chat_spreadsheets', 'chat_documents'] LOOP
    k := CASE t WHEN 'chat_decks' THEN 'deck' WHEN 'chat_spreadsheets' THEN 'spreadsheet' ELSE 'document' END;
    EXECUTE format('CREATE POLICY %I ON ai_prism.artifact_versions FOR SELECT USING (artifact_kind = %L AND EXISTS (SELECT 1 FROM ai_prism.%I p WHERE p.id = artifact_versions.artifact_id))',
                   'aipv_parent_read_' || k, k, t);
  END LOOP;
  -- the versions a valid share lists (a `versions` recipient reads exactly these rows, never the head)
  EXECUTE 'CREATE POLICY aipv_share_read ON ai_prism.artifact_versions FOR SELECT USING (id = ANY ((SELECT ai_prism.aip_my_shared_version_ids())::bigint[]))';
  -- only the head trigger writes (the 0026 artifact.delete audit pattern): the app role owns no trigger and its current_user is its session_user
  EXECUTE 'CREATE POLICY aipv_trigger_insert ON ai_prism.artifact_versions FOR INSERT WITH CHECK (' || trig || ')';
  EXECUTE 'CREATE POLICY aipv_trigger_update ON ai_prism.artifact_versions FOR UPDATE USING (sealed_at IS NULL AND ' || trig || ') WITH CHECK (' || trig || ')';
  EXECUTE 'CREATE POLICY aipv_trigger_delete ON ai_prism.artifact_versions FOR DELETE USING (' || trig || ')';

  -- share_versions: the sharer and the valid recipients read
  EXECUTE 'CREATE POLICY aipsv_read ON ai_prism.share_versions FOR SELECT USING ('
    'EXISTS (SELECT 1 FROM ai_prism.shares s WHERE s.id = share_versions.share_id AND s.created_by = lower(' || me || ')) '
    'OR share_id = ANY ((SELECT ai_prism.aip_my_share_ids())::bigint[]))';
  -- the sharer fills her own snapshot-v2 artifact share IN THE SHARE'S OWN TRANSACTION (created_at = now()), so a share's version set is immutable; the
  -- version is a sealed one of that artifact and readable to her under RLS
  EXECUTE 'CREATE POLICY aipsv_insert ON ai_prism.share_versions FOR INSERT WITH CHECK (EXISTS ('
    'SELECT 1 FROM ai_prism.shares s JOIN ai_prism.artifact_versions v ON v.id = share_versions.version_id '
    'WHERE s.id = share_versions.share_id AND s.created_by = lower(' || me || ') AND s.kind = ''artifact'' AND s.mode = ''snapshot'' '
    'AND s.snapshot ->> ''v'' = ''2'' AND s.created_at = now() '
    'AND v.artifact_kind = s.artifact_kind AND v.artifact_id = s.artifact_id AND v.sealed_at IS NOT NULL))';
END
$up$;
