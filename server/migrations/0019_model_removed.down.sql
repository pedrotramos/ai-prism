-- 0019_model_removed (rollback): drops model_catalog_overrides.removed.
-- DATA LOSS: which curated models an admin had removed. After the rollback they are back in the Add-model list (never enabled), so
-- nothing is offered to users that was not already enabled. Idempotent.
ALTER TABLE IF EXISTS ai_prism.model_catalog_overrides DROP COLUMN IF EXISTS removed;
