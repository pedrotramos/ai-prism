// C-06: the body of POST /api/tool-approvals/:id/decision and its answers. The decision is a separate authenticated request from the turn's owner,
// carrying the one-time nonce the `tool_approval` event delivered; nothing the model writes can produce it.
import { z } from 'zod'

export const toolApprovalDecisionBody = z.object({
  nonce: z.string().min(16).max(200),
  decision: z.enum(['approve', 'deny']),
}).strict()
export type ToolApprovalDecisionBody = z.infer<typeof toolApprovalDecisionBody>

/** 200 {ok:true,decision}; 404 {error:'approval_not_found'} for every other case (not yours, wrong nonce, already decided, expired: indistinguishable). */
export const toolApprovalDecisionResponse = z.object({ ok: z.literal(true), decision: z.enum(['approve', 'deny']) })
export type ToolApprovalDecisionResponse = z.infer<typeof toolApprovalDecisionResponse>

/** PUT /api/admin/mcp-catalog/:name/tool-classes/:tool: the class an admin gives one tool; null clears it back to the annotation rule. */
export const mcpToolClassBody = z.object({ class: z.enum(['read', 'write']).nullable() }).strict()
export type McpToolClassBody = z.infer<typeof mcpToolClassBody>
