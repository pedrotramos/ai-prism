-- 0055_schedule_grants (v2-scope sched-g-t1, design-schedules-jobs.md §15.4, §15.6): the offline grant. One row per user who confirmed a schedule: the user's
-- OAuth refresh token as an AES-256-GCM envelope, so a scheduled turn can run as that user while the user is offline. No route, no scheduler and no job reads or
-- writes it yet (sched-g-t2 onward). Structure and policy only.
--
--   enc_refresh        the envelope of server/db/scheduleGrants.ts, written by encryptToken: byte 0 = format (1), 12-byte nonce, ciphertext, 16-byte tag. The CHECK
--                      bounds the size (30 = the smallest possible envelope, 16384) and the format byte, so a plaintext or any other value is refused by the database.
--                      The additional authenticated data is `schedule_grant:v1:<owner>:<client_id_hash>`: an envelope copied to another row, or kept after the
--                      integration changed, fails to decrypt.
--   key_id             which key of AI_PRISM_TOKEN_KEYS sealed it (k0 .. k999): the first key encrypts, all decrypt.
--   client_id_hash     sha256 hex of the integration's client id: a new integration means a mismatch, the grant is invalid and the user authorizes again.
--   subject_hash       sha256 hex of the lowercased subject the identity check bound at the callback. Never the subject itself.
--   state / code       active | invalid, and the GrantCode of an invalid one (a lowercase slug).
--   version            compare-and-set for every rotation, invalidation and expiry (two processes never both win). It comes from the SEQUENCE
--                      ai_prism.schedule_grant_version on insert and on every write, so a number is never used twice: a "Desativar" followed by a re-authorize
--                      within one mint cannot give the old family's version back (no ABA), and the old family's compare-and-set loses (design §15.19.3 hole 2).
--   refresh_started_at the in-flight marker (design §15.19.3 hole 1): set when a mint is about to present the refresh token, cleared by the write that persists
--                      the rotated one. Single-use tokens revoke the whole family on reuse (live T0 Q-k), so a second holder must not present the same token
--                      within the in-flight window. The mint's logic is sched-g-t2's; every write of the row here clears it.
--   granted_at / refreshed_at / session_expires_at   issued, last rotated, the absolute end of the session. NOT NULL: the platform REQUIRES an absolute session
--                      lifetime for single-use refresh tokens (max 365 d, D-6'), and the app computes the end at the callback (state issue time + the lifetime).
--
-- Who may do what (FORCE ROW LEVEL SECURITY, one policy): the OWNER (app.user_email) does everything on its own row. There is no admin policy (an admin sees no
-- content: D48; the admin's view is counts through a health function in a later task) and no scheduler policy: the scheduler sets app.user_email to the claimed
-- dispatch's owner inside mint's transaction, the same server-trusted pattern as the claim, and then it is the owner.
-- DDL only (after 0003 a migration never writes rows). Idempotent. Down: 0055_schedule_grants.down.sql. The migration is unmerged and holds no real rows, so the
-- columns are edited in place (no ALTER). The app role reaches the sequence through applyAppGrants (USAGE on all sequences of the schema, and the default privileges).

CREATE SEQUENCE IF NOT EXISTS ai_prism.schedule_grant_version;

CREATE TABLE IF NOT EXISTS ai_prism.schedule_grants (
  owner_email TEXT PRIMARY KEY CHECK (owner_email <> '' AND owner_email = lower(owner_email)),
  client_id_hash TEXT NOT NULL CHECK (client_id_hash ~ '^[0-9a-f]{64}$'),
  key_id TEXT NOT NULL CHECK (key_id ~ '^k[0-9]{1,3}$'),
  enc_refresh BYTEA NOT NULL CHECK (octet_length(enc_refresh) BETWEEN 30 AND 16384 AND get_byte(enc_refresh, 0) = 1),
  scopes TEXT[] NOT NULL CHECK (cardinality(scopes) <= 32),
  subject_hash TEXT NOT NULL CHECK (subject_hash ~ '^[0-9a-f]{64}$'),
  state TEXT NOT NULL CHECK (state IN ('active', 'invalid')),
  code TEXT CHECK (code ~ '^[a-z_]{1,48}$'),
  version BIGINT NOT NULL DEFAULT nextval('ai_prism.schedule_grant_version'),
  granted_at TIMESTAMPTZ NOT NULL,
  refreshed_at TIMESTAMPTZ,
  session_expires_at TIMESTAMPTZ NOT NULL,
  refresh_started_at TIMESTAMPTZ
);

ALTER TABLE ai_prism.schedule_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.schedule_grants FORCE ROW LEVEL SECURITY;

DO $up$
DECLARE
  me constant text := '(SELECT NULLIF(current_setting(''app.user_email'', true), ''''))';
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS aisg_owner ON ai_prism.schedule_grants';
  EXECUTE format('CREATE POLICY aisg_owner ON ai_prism.schedule_grants FOR ALL USING (owner_email = %s) WITH CHECK (owner_email = %s)', me, me);
END
$up$;
