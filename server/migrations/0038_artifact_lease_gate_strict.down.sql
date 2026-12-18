-- 0038_artifact_lease_gate_strict (rollback): restores the 0036 body of ai_prism.aipv_head_before, including the V1-only `legacy` opt-out
-- (a transaction that sets `app.lease_gate = 'legacy'` skips the lock). Only the function changes; idempotent.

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
