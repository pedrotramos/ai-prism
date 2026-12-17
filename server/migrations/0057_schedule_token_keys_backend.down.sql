-- 0057_schedule_token_keys_backend (rollback): drops aip_token_key_refs, the two CHECKs and the two columns. It REFUSES while any key row is in a secret scope: the address
-- of a scope key lives only in store_ref, and without it the key (still holding grants) could never be found again. Move the keys back to Unity Catalog first (deploy with
-- SCHEDULES_KEY_STORE=uc, let the rotation drain the scope), or accept the loss by hand. With only Unity Catalog rows nothing is lost: their name is derived from the location.
-- The guard counts through the SECURITY DEFINER function, which the migration runner (the owner role, or a superuser) sees through; a role that could not see the rows at all
-- (the table owner connected directly, with FORCE row-level security) is refused too, because "no rows seen" would otherwise read as "no scope rows". Idempotent.
DO $guard$
DECLARE
  n bigint;
  can_see boolean;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name = 'schedule_token_keys' AND column_name = 'backend') THEN
    SELECT current_user <> session_user OR coalesce((SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user), false) INTO can_see;
    IF NOT can_see THEN
      RAISE EXCEPTION '0057 down refused: this role cannot see the key rows, so it cannot tell whether any key is stored in a secret scope' USING ERRCODE = '55000';
    END IF;
    EXECUTE 'SELECT count(*) FROM ai_prism.aip_token_key_refs() WHERE backend = ''secret_scope''' INTO n;
    IF n > 0 THEN
      RAISE EXCEPTION '0057 down refused: % key(s) are stored in a secret scope; drain them to Unity Catalog first (SCHEDULES_KEY_STORE=uc) or remove their rows by hand', n USING ERRCODE = '55000';
    END IF;
  END IF;
END
$guard$;

DROP FUNCTION IF EXISTS ai_prism.aip_token_key_refs();
ALTER TABLE ai_prism.schedule_token_keys DROP CONSTRAINT IF EXISTS schedule_token_keys_ref_shape;
ALTER TABLE ai_prism.schedule_token_keys DROP CONSTRAINT IF EXISTS schedule_token_keys_backend_check;
ALTER TABLE ai_prism.schedule_token_keys DROP COLUMN IF EXISTS store_ref;
ALTER TABLE ai_prism.schedule_token_keys DROP COLUMN IF EXISTS backend;
