// Sharing of Studio agents (design-agents §6.3, migration 0044). A share to every workspace or account user is a REQUEST that has no
// effect until an admin approves it through ai_prism.aip_admin_decide_agent_share(): the one writer of a decision (the table has no admin
// write policy), which locks the row, compares the hash the admin reviewed, refuses the owner as reviewer, and writes the decision, the
// audit row and the notification in one transaction. The owner can only withdraw her own pending request.
import type { DbClient } from './pool.ts'

export type ShareScope = 'workspace' | 'account'
export type ShareStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'revoked' | 'superseded'
export type ShareDecision = 'approve' | 'reject' | 'revoke'
/** What the decide function reports; a refusal that names no right (not an admin) is an error, never a value. */
export type DecideOutcome = 'approved' | 'rejected' | 'revoked' | 'stale' | 'not_found' | 'self_review'

export interface ShareRequest {
  id: number
  agentId: number
  version: number
  versionHash: string
  scope: ShareScope
  requestedBy: string
  note: string | null
  status: ShareStatus
  reviewedAt: number | null
  reason: string | null
  createdAt: number
}
export interface UserNotification {
  id: number
  kind: string
  payload: Record<string, any>
  createdAt: number
  readAt: number | null
}

const ms = (v: unknown): number | null => (v ? new Date(v as string).getTime() : null)
function shape(r: any): ShareRequest {
  return {
    id: Number(r.id),
    agentId: Number(r.agent_id),
    version: r.version,
    versionHash: r.version_hash,
    scope: r.scope,
    requestedBy: r.requested_by,
    note: r.note ?? null,
    status: r.status,
    reviewedAt: ms(r.reviewed_at),
    reason: r.reason ?? null,
    createdAt: ms(r.created_at) ?? 0,
  }
}

/** The owner's request for one published version. The hash is read from that version: a forged or stale one cannot be stored (trigger). */
export async function requestShare(
  c: DbClient,
  r: { agentId: number; version: number; scope: ShareScope; requestedBy: string; /** ignored: the database derives the requester's hash from the transaction identity */ requestedByHash?: string; note?: string | null }
): Promise<ShareRequest> {
  const v = await c.query(`SELECT graph_hash FROM studio_agent_versions WHERE agent_id = $1 AND version = $2`, [r.agentId, r.version])
  if (!v.rows[0]) throw new Error('permission denied or version not found')
  const q = await c.query(
    `INSERT INTO agent_share_requests (agent_id, version, version_hash, scope, requested_by, note) VALUES ($1, $2, $3, $4, lower($5), $6) RETURNING *`,
    [r.agentId, r.version, v.rows[0].graph_hash, r.scope, r.requestedBy, r.note ?? null]
  )
  return shape(q.rows[0])
}

/** True when the caller's own pending request was withdrawn. */
export async function withdrawShare(c: DbClient, id: number): Promise<boolean> {
  // the agent.share.withdraw audit row is written by the database trigger from this very transition
  const q = await c.query(`UPDATE agent_share_requests SET status = 'withdrawn' WHERE id = $1 AND status = 'pending'`, [id])
  return (q.rowCount ?? 0) > 0
}

/**
 * The owner ends her own APPROVED broad share (D101). One definer function checks the owner, moves the request to `withdrawn`, writes the
 * agent.share.unshare audit row and nothing else (nobody is notified of the owner's own act). `not_found` is every refusal a stranger can get.
 */
export async function unshareApprovedShare(c: DbClient, id: number): Promise<'unshared' | 'not_approved' | 'not_found'> {
  const q = await c.query(`SELECT ai_prism.aip_owner_unshare_agent_share($1) AS r`, [id])
  return q.rows[0]?.r === 'unshared' ? 'unshared' : q.rows[0]?.r === 'not_approved' ? 'not_approved' : 'not_found'
}

/** What the caller may read: her own requests; an admin reads the requests to decide. */
export async function listShareRequests(c: DbClient, status?: ShareStatus): Promise<ShareRequest[]> {
  const q = status ? await c.query(`SELECT * FROM agent_share_requests WHERE status = $1 ORDER BY id DESC`, [status]) : await c.query(`SELECT * FROM agent_share_requests ORDER BY id DESC`)
  return q.rows.map(shape)
}

/** Admin only (the function refuses anyone else). `expectedHash` is the hash of the version the admin looked at. */
export async function decideShare(
  c: DbClient,
  d: { id: number; decision: ShareDecision; expectedHash: string; /** ignored: the reviewer is the authenticated admin, derived by the database */ reviewerHash?: string; reason?: string | null }
): Promise<DecideOutcome> {
  const q = await c.query(`SELECT ai_prism.aip_admin_decide_agent_share($1, $2, $3, $4) AS outcome`, [d.id, d.decision, d.expectedHash, d.reason ?? null])
  return q.rows[0].outcome as DecideOutcome
}

/**
 * The caller's notifications. With `recipient` (the routes always pass it) the query carries the application's own scope; the policies are the
 * second line, and the only one for a caller that names no recipient (the policy tests).
 */
export async function listNotifications(c: DbClient, { recipient, unreadOnly = false }: { recipient?: string; unreadOnly?: boolean } = {}): Promise<UserNotification[]> {
  const where = [recipient === undefined ? '' : 'recipient_email = lower($1)', unreadOnly ? 'read_at IS NULL' : ''].filter(Boolean).join(' AND ')
  const q = await c.query(`SELECT id, kind, payload, created_at, read_at FROM user_notifications ${where ? `WHERE ${where}` : ''} ORDER BY id DESC LIMIT 200`, recipient === undefined ? [] : [recipient])
  return q.rows.map((r) => ({ id: Number(r.id), kind: r.kind, payload: r.payload, createdAt: ms(r.created_at) ?? 0, readAt: ms(r.read_at) }))
}

export async function markNotificationRead(c: DbClient, id: number, recipient?: string): Promise<boolean> {
  const q =
    recipient === undefined
      ? await c.query(`UPDATE user_notifications SET read_at = coalesce(read_at, now()) WHERE id = $1`, [id])
      : await c.query(`UPDATE user_notifications SET read_at = coalesce(read_at, now()) WHERE id = $1 AND recipient_email = lower($2)`, [id, recipient])
  return (q.rowCount ?? 0) > 0
}
