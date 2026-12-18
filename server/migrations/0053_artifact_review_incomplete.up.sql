-- 0053_artifact_review_incomplete (v2-scope slides T7, design-slides.md §4.5 / design-versioning.md): a visual review that left a finding, or checked nothing, is
-- recorded on the version as `incomplete`.
--
-- 0036's trigger (ai_prism.aipv_head_after) accepted only `passed` and `fixed` from the `app.version_review` setting and turned anything else into "no outcome",
-- so a review outcome of `incomplete` fell back to `none` ("never reviewed") and the version lost the difference between an unreviewed version and one whose
-- review found something. The column's CHECK already allows `incomplete` (0036 uses it for a lapsed lease); only the whitelist in the function changes.
--
-- Only ai_prism.aipv_head_after is replaced (CREATE OR REPLACE: same signature, same triggers, same SECURITY DEFINER and search_path). DDL only, idempotent,
-- no row is touched. Down: 0053_artifact_review_incomplete.down.sql restores the 0036 body.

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
  IF rev IS NOT NULL AND rev <> ALL (ARRAY['passed', 'fixed', 'incomplete']) THEN rev := NULL; END IF;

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
