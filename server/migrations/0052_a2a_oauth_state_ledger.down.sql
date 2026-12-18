-- 0052_a2a_oauth_state_ledger (rollback): drops the ledger (its policies go with it). A flow in progress fails its callback and the user starts again;
-- nothing else is lost. Idempotent.
DROP TABLE IF EXISTS ai_prism.a2a_oauth_states;
