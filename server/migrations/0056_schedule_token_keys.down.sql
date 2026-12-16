-- 0056_schedule_token_keys (rollback): drops the key ring's metadata table with its policies. DATA LOSS is only the bookkeeping (key ids, created / retired times):
-- the keys are UC secrets and stay where they are; the next rotation leader (after the up file) records the secrets it finds. Nothing references the table.
-- Needs the table owner. Idempotent.
DROP TABLE IF EXISTS ai_prism.schedule_token_keys;
