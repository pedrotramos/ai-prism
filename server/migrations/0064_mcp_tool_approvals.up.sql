-- 0064_mcp_tool_approvals (SEC-D, C-06): server-side approval of model-issued WRITE MCP calls, and the admin's per-tool class override.
--
-- app_mcp_catalog.tool_classes   { "<tool name>": "read" | "write" }: what an admin decided for a tool of that service, over what the MCP server
--                                declares in its annotations (server/mcpToolClass.ts). Global like the rest of the catalog; writes are admin-only at the
--                                route and audited in admin_audit (mcp_catalog.tool_class). Absent = the annotations decide, and no annotation = write.
-- mcp_tool_approvals             one row per approval a turn asks for: the turn waits on it, the owner decides it ONCE with the nonce the SSE event carried.
--                                Only the sha256 of the nonce is stored. No arguments and no result are stored here, only the server and tool NAMES
--                                (the card the user sees travels in the turn's own event stream). The row lives in Postgres, not in memory, because the
--                                decision request may reach another instance than the one running the turn (the same reason a turn cancel is a row).
--
-- RLS: ENABLE + FORCE, one owner policy in the InitPlan form (prefix aimw_, outside 0003's `aip\_%` drop loop). Nobody reads another user's approval,
-- and WITH CHECK pins every write to the caller's own e-mail.
--
-- DDL only, idempotent. Down: 0064_mcp_tool_approvals.down.sql.

ALTER TABLE ai_prism.app_mcp_catalog ADD COLUMN IF NOT EXISTS tool_classes JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS ai_prism.mcp_tool_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_email TEXT NOT NULL,
  session_id BIGINT,
  tool_call_id TEXT NOT NULL,
  server TEXT NOT NULL,
  tool TEXT NOT NULL,
  nonce_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'denied', 'expired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS mcp_tool_approvals_owner ON ai_prism.mcp_tool_approvals (owner_email, created_at DESC);
CREATE INDEX IF NOT EXISTS mcp_tool_approvals_old ON ai_prism.mcp_tool_approvals (created_at);

ALTER TABLE ai_prism.mcp_tool_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_prism.mcp_tool_approvals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aimw_approvals_owner ON ai_prism.mcp_tool_approvals;
CREATE POLICY aimw_approvals_owner ON ai_prism.mcp_tool_approvals FOR ALL
  USING (owner_email = (SELECT NULLIF(current_setting('app.user_email', true), '')))
  WITH CHECK (owner_email = (SELECT NULLIF(current_setting('app.user_email', true), '')));
