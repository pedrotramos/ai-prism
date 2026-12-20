// C-06: the client side of the approval a write MCP call waits for. The turn's `tool_approval` event (shared/contracts/turnEvents.ts) becomes
// `approval` on its tool call; the card answers with POST /api/tool-approvals/:id/decision. The arguments arrive as TEXT and are only ever rendered as text.
import { postJSON } from '../api.ts'

export interface ToolApproval {
  approvalId: string
  /** the one-time proof the decision must carry; never rendered */
  nonce: string
  server: string
  tool: string
  /** pretty, truncated JSON text */
  args?: string
  argsTruncated?: boolean
  /** ISO instant after which the server treats the call as denied */
  expiresAt?: string
}

export type ApprovalDecision = 'approve' | 'deny'

/** the server answers 404 for anything but a live approval of the caller; the card shows its "could not send" line */
export function decideToolApproval(a: Pick<ToolApproval, 'approvalId' | 'nonce'>, decision: ApprovalDecision): Promise<unknown> {
  return postJSON(`/api/tool-approvals/${encodeURIComponent(a.approvalId)}/decision`, { nonce: a.nonce, decision })
}

/** the approvals still waiting for an answer: a tool call that carries one and has no result yet */
export function pendingApprovals<T extends { id?: string | number; status?: string; approval?: ToolApproval | null }>(toolCalls: T[] | undefined): (T & { approval: ToolApproval })[] {
  return (toolCalls || []).filter((tc): tc is T & { approval: ToolApproval } => !!tc.approval && (tc.status === undefined || tc.status === 'running'))
}
