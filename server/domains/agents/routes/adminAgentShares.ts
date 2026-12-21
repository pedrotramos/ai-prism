// The admin queue of broad Studio-agent shares (D3, design-agents §6.2). Item 28 puts its screen in the Observability center; this is the API.
//
//   GET  /api/admin/agent-share-requests?status=pending   { requests } what the admin decides on: agent, owner, version, hash, scope, note and the
//                                                         connectors the graph can send to (`status` defaults to pending)
//   GET  /api/admin/agent-share-requests/:id              the item plus the `graph` of THAT version: the definition, never a run, a chat or an output (D6)
//   POST /api/admin/agent-share-requests/:id/approve      { expectedHash, reason? } (reason optional, 1..500: audited and sent to the creator) the hash the admin reviewed → { status } | 409 hash_mismatch | 403 own_request
//   POST /api/admin/agent-share-requests/:id/reject       { reason } (1..500) → { status }
//   POST /api/admin/agent-share-requests/:id/revoke       { reason } (1..500) → { status }  (an approved share, closed)
//
// Every route sits behind auth + requireAdmin. The reviewer is the authenticated admin, derived by the database from the transaction identity;
// no field of a body names one. A decision is ONE call to aip_admin_decide_agent_share, which writes the decision, the audit row (agent.share.*)
// and the owner's notification together. A request that does not exist is 404; the owner cannot decide her own request (403 own_request).
import { authed } from '../../../routes/authed.ts'
import type { Express, Request, RequestHandler, Response } from 'express'
import { auth as realAuth } from '../../../middleware/auth.ts'
import { requireAdmin as realRequireAdmin } from '../../../middleware/requireAdmin.ts'
import { ensureReady as realEnsureReady } from '../../../middleware/ensureReady.ts'
import { outwardSends } from '../../../../shared/agentGraph.ts'
import { cleanAdminReason } from '../../../../shared/observability.ts'
import { createAdminShareStore } from '../../../db/studioAgentsApi.ts'
import type { AdminShareRow, AdminShareStore } from '../../../db/studioAgentsApi.ts'
import type { ShareStatus } from '../../../db/agentSharing.ts'
import { logger } from '../../../log.ts'

export interface AdminAgentShareRouteDeps {
  auth?: RequestHandler
  requireAdmin?: RequestHandler
  ensureReady?: typeof realEnsureReady
  store?: AdminShareStore
}

const STATUSES: readonly string[] = ['pending', 'approved', 'rejected', 'withdrawn', 'revoked', 'superseded']
const HASH = /^[0-9a-f]{64}$/
const code = (res: Response, status: number, c: string) => res.status(status).json({ error: c, code: c })
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function item(r: AdminShareRow) {
  const graph = isObj(r.graph) && Array.isArray(r.graph.nodes) ? (r.graph as { nodes: { id: string; type: string; config?: Record<string, unknown> }[] }) : null
  return {
    id: r.id,
    agentId: r.agentId,
    agentName: r.agentName ?? `#${r.agentId}`,
    ownerLabel: r.ownerLabel,
    version: r.version,
    versionHash: r.versionHash,
    scope: r.scope,
    note: r.note,
    createdAt: r.createdAt,
    connectors: graph ? outwardSends(graph).map(({ kind, target, sends }) => ({ kind, target, sends })) : [],
  }
}

export default function registerAdminAgentShareRoutes(app: Express, deps: AdminAgentShareRouteDeps = {}) {
  const auth = deps.auth ?? realAuth
  const requireAdmin = deps.requireAdmin ?? realRequireAdmin
  const ensureReady = deps.ensureReady ?? realEnsureReady
  const store = deps.store ?? createAdminShareStore()
  const who = (req: Request) => ({ email: authed(req).email, token: authed(req).token })

  const guarded =
    (what: string, fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
    async (req, res) => {
      try {
        await ensureReady(authed(req))
        // agent_broad_share_enabled off turns the whole queue off (design-agents §6.8); a non-admin never gets this far
        if (!(await store.broadShareEnabled(who(req)))) return code(res, 404, 'agents_disabled')
        await fn(req, res)
      } catch (e) {
        logger.warn(`admin agent shares: ${what} failed`, { err: e })
        if (!res.headersSent) code(res, 500, 'internal_error')
      }
    }
  const idOf = (req: Request) => (/^[0-9]{1,15}$/.test(String(req.params.id)) ? Number(req.params.id) : null)

  app.get('/api/admin/agent-share-requests', auth, requireAdmin, guarded('list', async (req, res) => {
    const status = req.query.status === undefined ? 'pending' : req.query.status
    if (typeof status !== 'string' || !STATUSES.includes(status)) return code(res, 400, 'invalid_status')
    const rows = await store.listShareRequests(who(req), status as ShareStatus)
    res.setHeader('Cache-Control', 'private, no-store')
    res.json({ requests: rows.map(item) })
  }))

  app.get('/api/admin/agent-share-requests/:id', auth, requireAdmin, guarded('detail', async (req, res) => {
    const id = idOf(req)
    if (id === null) return code(res, 400, 'invalid_id')
    const row = await store.getShareRequest(who(req), id)
    if (!row) return code(res, 404, 'not_found')
    res.setHeader('Cache-Control', 'private, no-store')
    res.json({ ...item(row), status: row.status, graph: row.graph })
  }))

  async function decide(req: Request, res: Response, decision: 'approve' | 'reject' | 'revoke', expectedHash: string, reason: string | null) {
    const out = await store.decideShare(who(req), { id: idOf(req)!, decision, expectedHash, reason })
    if (out === 'approved' || out === 'rejected' || out === 'revoked') return res.json({ status: out })
    if (out === 'self_review') return code(res, 403, 'own_request')
    if (out === 'not_found') return code(res, 404, 'not_found')
    return code(res, 409, 'hash_mismatch') // 'stale': the version the admin reviewed is not the request's, or the request is no longer in the state the decision needs
  }

  app.post('/api/admin/agent-share-requests/:id/approve', auth, requireAdmin, guarded('approve', async (req, res) => {
    if (idOf(req) === null) return code(res, 400, 'invalid_id')
    const h = isObj(req.body) ? req.body.expectedHash : undefined
    if (typeof h !== 'string' || !HASH.test(h)) return code(res, 400, 'expected_hash_required')
    // an approval's reason is optional: blank is none, a typed one is recorded and notified like a rejection's (the SQL stores it, the bell shows it)
    const reason = cleanAdminReason(isObj(req.body) ? req.body.reason : undefined)
    if (reason === 'too_long') return code(res, 400, 'reason_too_long')
    await decide(req, res, 'approve', h, reason)
  }))

  for (const decision of ['reject', 'revoke'] as const) {
    app.post(`/api/admin/agent-share-requests/:id/${decision}`, auth, requireAdmin, guarded(decision, async (req, res) => {
      if (idOf(req) === null) return code(res, 400, 'invalid_id')
      const reason = cleanAdminReason(isObj(req.body) ? req.body.reason : undefined)
      if (reason === 'too_long') return code(res, 400, 'reason_too_long')
      if (reason === null) return code(res, 400, 'reason_required')
      // the database compares the hash on every decision: it is the one of the request the admin is looking at
      const row = await store.getShareRequest(who(req), idOf(req)!)
      if (!row) return code(res, 404, 'not_found')
      await decide(req, res, decision, row.versionHash, reason)
    }))
  }
}
