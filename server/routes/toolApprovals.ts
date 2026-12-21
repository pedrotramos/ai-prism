// C-06: the owner's answer to a write MCP call a turn is waiting on.
//   POST /api/tool-approvals/:id/decision   { nonce, decision: 'approve' | 'deny' }   200 {ok, decision}; 404 {error:'approval_not_found'} otherwise
// Same guards as the other turn routes: `auth` (the signed-in user), the global CSRF guard on every state-changing /api call, the small JSON body class.
// Owner-scoped in SQL (row-level security + owner_email): another user's id, a wrong or reused nonce, an expired or decided approval are ALL the same
// 404, so the route is no oracle for which approvals exist.
import type { Express, RequestHandler } from 'express'
import { authed } from './authed.ts'
import { auth } from '../middleware/auth.ts'
import { ensureReady } from '../middleware/ensureReady.ts'
import { toolApprovalDecisionBody } from '../../shared/contracts/toolApprovals.ts'
import { dbApprovalStore } from '../db/mcpApprovals.ts'
import type { ApprovalStore } from '../domains/mcp/mcpApproval.ts'
import { logger } from '../log.ts'

export default function registerToolApprovalRoutes(app: Express, deps: { store?: ApprovalStore; auth?: RequestHandler; ready?: typeof ensureReady } = {}) {
  const store = deps.store ?? dbApprovalStore()
  const ready = deps.ready ?? ensureReady
  app.post('/api/tool-approvals/:id/decision', deps.auth ?? auth, async (req, res) => {
    try {
      const parsed = toolApprovalDecisionBody.safeParse(req.body)
      if (!parsed.success) return res.status(400).json({ error: 'invalid_body' })
      const { email, token } = authed(req)
      await ready(authed(req))
      const ok = await store.decide(email, token, String(req.params.id), parsed.data.nonce, parsed.data.decision)
      if (!ok) return res.status(404).json({ error: 'approval_not_found' })
      return res.json({ ok: true, decision: parsed.data.decision })
    } catch (e) {
      logger.warn('tool approval decision failed', { err: e })
      res.status(500).json({ error: 'tool_approval_failed' })
    }
  })
}
