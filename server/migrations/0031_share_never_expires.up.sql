-- 0031_share_never_expires (w1-share): a share may have NO expiry date. shares.expires_at becomes nullable, and NULL means "never expires".
--
-- Every liveness check of a share read `expires_at > now()`, which is NULL (not true) for a NULL date: the checks are rewritten to
-- `(expires_at IS NULL OR expires_at > now())`. The functions are rewritten from their CURRENT body (pg_get_functiondef), so this file
-- repeats none of the 0027/0029/0030 text and a later body change is not lost:
--   aip_share_valid        (0027)  what every policy, aip_share_rank and aip_my_share_ids call
--   aip_admin_list_shares  (0029)  the admin metadata list
--   aipj_session_guard     (0030)  a chat with a valid live share is not filed under a project
-- No policy is added, dropped or edited; the policies call aip_share_valid. The retention policies (0027) compare `expires_at < now() - 7 days`,
-- which is NULL for a NULL date: a share without an expiry is never swept (a revoked one still is, by revoked_at).
-- The up body is idempotent: a function that already has the NULL branch is left as it is.
ALTER TABLE ai_prism.shares ALTER COLUMN expires_at DROP NOT NULL;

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
    IF def ~ 'expires_at IS NULL OR' THEN CONTINUE; END IF;
    def := regexp_replace(def, '\m([a-z]+\.)?expires_at > now\(\)', '(\1expires_at IS NULL OR \1expires_at > now())', 'g');
    EXECUTE def;
  END LOOP;
END
$mig$;
