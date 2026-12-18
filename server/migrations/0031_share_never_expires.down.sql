-- 0031_share_never_expires down: gives aip_share_valid, aip_admin_list_shares and aipj_session_guard their previous bodies back (the NULL branch
-- removed), stamps a finite expiry on every share that has none (now() + the admin's maxExpiryDays, 90 when unset or invalid; a revoked share
-- gets it too: it stays revoked), then restores NOT NULL. Idempotent. Order: the bodies first, then the data, then the constraint.
DO $mig$
DECLARE
  f record;
  def text;
BEGIN
  FOR f IN
    SELECT p.oid
      FROM pg_proc p
     WHERE p.pronamespace = 'ai_prism'::regnamespace
       AND p.proname IN ('aip_share_valid', 'aip_admin_list_shares', 'aipj_session_guard')
  LOOP
    def := pg_get_functiondef(f.oid);
    IF def !~ 'expires_at IS NULL OR' THEN CONTINUE; END IF;
    def := regexp_replace(def, '\(([a-z]+\.)?expires_at IS NULL OR ([a-z]+\.)?expires_at > now\(\)\)', '\2expires_at > now()', 'g');
    EXECUTE def;
  END LOOP;
END
$mig$;

UPDATE ai_prism.shares
   SET expires_at = now() + make_interval(days => coalesce(
         (SELECT CASE WHEN jsonb_typeof(value -> 'maxExpiryDays') = 'number' AND (value ->> 'maxExpiryDays') ~ '^[0-9]{1,3}$'
                       AND (value ->> 'maxExpiryDays')::int BETWEEN 1 AND 365 THEN (value ->> 'maxExpiryDays')::int END
            FROM ai_prism.app_settings WHERE key = 'sharing'), 90))
 WHERE expires_at IS NULL;

ALTER TABLE ai_prism.shares ALTER COLUMN expires_at SET NOT NULL;
