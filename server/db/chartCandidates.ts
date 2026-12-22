import { updateOwnedChartCandidates, sessionAccessSql } from '../ownerScopedWrites.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import type { Id } from './_internal.ts'

export async function getSessionChartCandidates(userEmail: Ident, userToken: Ident, sessionId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`SELECT chart_candidates FROM chat_sessions s WHERE s.id = $1 AND ${sessionAccessSql('s', '$2')}`, [
      sessionId,
      userEmail,
    ])
    const state = r.rows[0]?.chart_candidates
    return { nextId: state?.nextId || 1, items: Array.isArray(state?.items) ? state.items : [] }
  })
}

// The SQL of the answer's writes lives in ownerScopedWrites.js (W2-14): a turn
// writes them in ONE transaction (server/db/turnCommit.js); these wrappers are
// the same statements, each in its own.
// @public: no caller today; kept exported so the db export surface equals the old barrel's (RS-15)
/** @public */
export async function saveSessionChartCandidates(userEmail: Ident, userToken: Ident, sessionId: Id, state: { nextId: unknown; items: unknown[] }) {
  await withTx(userEmail, userToken, (c: DbClient) => updateOwnedChartCandidates(c, userEmail, sessionId, state))
}
