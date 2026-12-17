-- 0057_schedule_token_keys_backend (v2-scope sched-k-secret-scope, design-schedules-jobs.md §15.20.5): each key of the token key ring records WHERE it is stored, so the ring can
-- live in Unity Catalog secrets OR in a workspace secret scope the app SP created (D-7': a metastore on UC privilege model 1.0 cannot grant CREATE SECRET), and so a deploy
-- may switch from one to the other later without losing any stored grant.
--
--   backend    'uc' | 'secret_scope' (default 'uc': every row that exists before this migration is a UC key)
--   store_ref  the FULL address of the key: `<catalog>.<schema>.schedules_token_key_k<N>` (uc) or `<scope>/schedules_token_key_k<N>_<12 hex>` (secret_scope).
--              NULL is allowed only for backend 'uc' (a row from before this migration: the name is derived from today's location, and the leader backfills the ref on its
--              first tick). A scope row MUST carry its ref: the name is unique per create because `secrets/put` overwrites, and the row says which name is the key.
--              The CHECK ties the ref to the row's own key id and to its backend's shape, so a ref never names another key and never carries anything else.
--
-- The refs are ADDRESSES, never key material. aip_token_key_refs() is the one read of them for the provider: a SECURITY DEFINER function (the definer-only policy
-- aistk_definer_read of 0056 admits it, nothing else) that returns (key_id, backend, store_ref, live) to every identity and nothing else: no created_at, no grant data.
-- No policy is added: the RLS policy total does not move.
--
-- Encrypt with the configured backend, decrypt with the backend each row names (Grafana's provider split, design §15.20.1): the composite provider reads each row's ref
-- from its own backend; the leader rotates in the configured backend. A backend switch is one forced rotation that drains through the existing fence and carriers.
-- DDL only (after 0003 a migration never writes rows). Idempotent. Down: 0057_schedule_token_keys_backend.down.sql (REFUSES while any secret_scope row exists).

ALTER TABLE ai_prism.schedule_token_keys ADD COLUMN IF NOT EXISTS backend TEXT NOT NULL DEFAULT 'uc';
ALTER TABLE ai_prism.schedule_token_keys ADD COLUMN IF NOT EXISTS store_ref TEXT;

ALTER TABLE ai_prism.schedule_token_keys DROP CONSTRAINT IF EXISTS schedule_token_keys_backend_check;
ALTER TABLE ai_prism.schedule_token_keys ADD CONSTRAINT schedule_token_keys_backend_check CHECK (backend IN ('uc', 'secret_scope'));

ALTER TABLE ai_prism.schedule_token_keys DROP CONSTRAINT IF EXISTS schedule_token_keys_ref_shape;
ALTER TABLE ai_prism.schedule_token_keys ADD CONSTRAINT schedule_token_keys_ref_shape CHECK (
  (backend = 'uc' AND (
    store_ref IS NULL
    OR (store_ref ~ '^[A-Za-z0-9_]{1,255}\.[A-Za-z0-9_]{1,255}\.schedules_token_key_k[0-9]{1,3}$'
        AND substring(store_ref from '\.schedules_token_key_(k[0-9]{1,3})$') = key_id)))
  OR (backend = 'secret_scope'
      AND store_ref IS NOT NULL
      AND store_ref ~ '^[A-Za-z0-9_.@-]{1,128}/schedules_token_key_k[0-9]{1,3}_[0-9a-f]{12}$'
      AND substring(store_ref from '/schedules_token_key_(k[0-9]{1,3})_[0-9a-f]{12}$') = key_id)
);

CREATE OR REPLACE FUNCTION ai_prism.aip_token_key_refs() RETURNS TABLE (key_id text, backend text, store_ref text, live boolean)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = ai_prism, pg_temp
  AS $fn$
  SELECT k.key_id, k.backend, k.store_ref, k.retired_at IS NULL
    FROM ai_prism.schedule_token_keys k
   ORDER BY substring(k.key_id from 2)::int
$fn$;
