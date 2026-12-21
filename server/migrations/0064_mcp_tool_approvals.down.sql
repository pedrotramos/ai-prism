-- 0064_mcp_tool_approvals (rollback): drops the approvals table (transient: a pending one only ever held a turn that is gone) and the admin's per-tool
-- class overrides (the tools go back to the annotation rule, fail closed: unannotated = write). Idempotent.
DROP TABLE IF EXISTS ai_prism.mcp_tool_approvals;
ALTER TABLE ai_prism.app_mcp_catalog DROP COLUMN IF EXISTS tool_classes;
