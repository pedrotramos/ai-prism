// C-06: the Postgres store of the approvals a turn waits on (migration 0064, mcp_tool_approvals). Same contract as memoryApprovalStore
// (server/domains/mcp/mcpApproval.ts). Every statement runs under the owner's identity (row-level security) AND names owner_email: one user can never read,
// decide or even see another's approval, and the decision is ONE conditional UPDATE (pending, unexpired, nonce hash matches), so a nonce works
// once and a reused or forged one changes nothing.
//
// The wait polls the row (the decision may be written by ANOTHER instance: the same reason a turn cancel is a row). A decision made on this
// instance wakes the waiter at once; the poll is the cross-instance path. The clock is the database's.
import { withTx } from './pool.ts'
import { approvalTimeoutMs, hashNonce, newNonce } from '../domains/mcp/mcpApproval.ts'
import type { ApprovalOutcome, ApprovalStore } from '../domains/mcp/mcpApproval.ts'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const POLL_MS = 400
/** The statements, exported so the RLS test runs exactly these under the app role. $1 id, $2 owner, $3 nonce hash, $4 new state. */
export const DECIDE_SQL = `UPDATE mcp_tool_approvals SET state = $4, decided_at = now()
            WHERE id = $1 AND owner_email = $2 AND nonce_hash = $3 AND state = 'pending' AND expires_at > now() RETURNING 1`
const wake = new Map<string, Set<() => void>>() // same-instance fast path, by approval id

export function dbApprovalStore({ timeoutMs = approvalTimeoutMs(), pollMs = POLL_MS }: { timeoutMs?: number; pollMs?: number } = {}): ApprovalStore {
  return {
    async create(owner, token, rec) {
      const nonce = newNonce()
      const sessionId = rec.sessionId != null && /^[0-9]{1,18}$/.test(String(rec.sessionId)) ? String(rec.sessionId) : null
      const row = await withTx(owner, token, async (c) => {
        const r = await c.query(
          `INSERT INTO mcp_tool_approvals (owner_email, session_id, tool_call_id, server, tool, nonce_hash, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, now() + ($7::int * interval '1 millisecond')) RETURNING id, expires_at`,
          [owner, sessionId, String(rec.toolCallId).slice(0, 200), String(rec.server).slice(0, 200), String(rec.tool).slice(0, 200), hashNonce(nonce), timeoutMs]
        )
        return r.rows[0]
      })
      return { id: String(row.id), nonce, expiresAt: new Date(row.expires_at).toISOString() }
    },

    async decide(owner, token, id, nonce, decision) {
      if (!UUID_RE.test(String(id)) || typeof nonce !== 'string' || !nonce || nonce.length > 200) return false
      const ok = await withTx(owner, token, async (c) => {
        const r = await c.query(
          DECIDE_SQL,
          [id, owner, hashNonce(nonce), decision === 'approve' ? 'approved' : 'denied']
        )
        return (r.rowCount as number) > 0
      })
      if (ok) for (const w of wake.get(id) ?? []) w()
      return ok
    },

    async wait(owner, token, id, { signal }) {
      if (!UUID_RE.test(String(id))) return 'denied'
      const read = async (): Promise<ApprovalOutcome | null> => {
        const state: string | null = await withTx(owner, token, async (c) => {
          // a pending row past its deadline is closed here, once: expired is what a timeout leaves behind
          await c.query(`UPDATE mcp_tool_approvals SET state = 'expired', decided_at = now() WHERE id = $1 AND owner_email = $2 AND state = 'pending' AND expires_at <= now()`, [id, owner])
          const r = await c.query(`SELECT state FROM mcp_tool_approvals WHERE id = $1 AND owner_email = $2`, [id, owner])
          return r.rows[0]?.state ?? null
        })
        if (state === 'approved') return 'approved'
        if (state === 'pending') return null
        return state === 'expired' ? 'timeout' : 'denied' // denied, or no such row: never an approval
      }
      const abortErr = () => signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
      for (;;) {
        if (signal?.aborted) throw abortErr()
        const out = await read()
        if (out) return out
        await new Promise<void>((resolve) => {
          const set = wake.get(id) ?? new Set<() => void>()
          wake.set(id, set)
          const t = setTimeout(done, pollMs)
          function done() { clearTimeout(t); set.delete(done); if (!set.size) wake.delete(id); signal?.removeEventListener('abort', done); resolve() }
          set.add(done)
          signal?.addEventListener('abort', done, { once: true })
        })
      }
    },
  }
}

/** Housekeeping: approvals are transient; rows older than a day go (called by the retention sweep). */
export async function sweepOldApprovals(c: { query: (sql: string, args?: unknown[]) => Promise<{ rowCount: number | null }> }): Promise<number> {
  const r = await c.query(`DELETE FROM mcp_tool_approvals WHERE created_at < now() - interval '1 day'`)
  return r.rowCount ?? 0
}
