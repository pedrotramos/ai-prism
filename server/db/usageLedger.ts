import { artifactReadSql } from '../domains/artifacts/artifactAccess.ts'
import type { ArtifactKind } from '../domains/artifacts/artifactAccess.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import type { Id, Row } from './_internal.ts'

// ---- usage ledger (taxímetro) -----------------------------------------------
export async function insertUsageLedger(
  userEmail: Ident,
  userToken: Ident,
  row: {
    sessionId?: Id | null
    kind: string
    model?: string | null
    promptTokens?: number | null
    completionTokens?: number | null
    cacheReadTokens?: number | null
    cacheWriteTokens?: number | null
    estimated?: unknown
    costUsd?: number | null
    // the request (turn) that spent it (0058): the answer it produced carries the same id, so a footer can show the whole turn
    turnId?: string | null
    // 'smoke' (the deploy check) | 'scheduled' (an unattended run) | null (0058)
    context?: string | null
  }
) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `INSERT INTO usage_ledger (user_email, session_id, kind, model, prompt_tokens, completion_tokens,
                                 cache_read_tokens, cache_write_tokens, estimated, cost_usd, turn_id, context, session_ref)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $2)`,
      [
        userEmail,
        row.sessionId ?? null,
        row.kind,
        row.model || null,
        row.promptTokens ?? null,
        row.completionTokens ?? null,
        row.cacheReadTokens ?? null,
        row.cacheWriteTokens ?? null,
        !!row.estimated,
        row.costUsd ?? null,
        row.turnId ?? null,
        row.context ?? null,
      ]
    )
  })
}

// Spend totals for the meter. Always scoped to the caller (user_email) — a
// sessionId the caller doesn't own simply sums to zero. `since` is the start of
// the billing month (computed by usage.js in the configured time zone).
//
// cost-reconcile: the month is cut into buckets that cover every ledger row of the window exactly once (first match
// wins): the open chat, deploy checks (context 'smoke'), scheduled runs, other chats that still exist, deleted
// chats (session_id went NULL but session_ref survives) and what never had a chat. Σ buckets = month.usd.
export type UsageBucketKey = 'thisChat' | 'otherChats' | 'deleted' | 'scheduled' | 'deploy' | 'other'
export const USAGE_BUCKET_KEYS: readonly UsageBucketKey[] = ['thisChat', 'otherChats', 'deleted', 'scheduled', 'deploy', 'other']
type UnpricedItem = { kind: string; model: string | null; calls: number }

export async function usageTotals(userEmail: Ident, userToken: Ident, { since, sessionId }: { since: Date | string; sessionId?: Id | null }) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const month = await c.query(
      `SELECT COALESCE(SUM(cost_usd), 0)::float8 AS usd,
              COALESCE(BOOL_OR(estimated), false) AS estimated,
              COALESCE(BOOL_OR(cost_usd IS NULL), false) AS unpriced,
              COALESCE(SUM(cost_usd) FILTER (WHERE kind = 'chat'), 0)::float8 AS answers_usd,
              COALESCE(SUM(cost_usd) FILTER (WHERE session_id IS NULL), 0)::float8 AS unattributed_usd
         FROM usage_ledger WHERE user_email = $1 AND created_at >= $2`,
      [userEmail, since]
    )
    const bucketRows = await c.query(
      `SELECT bucket, COALESCE(SUM(cost_usd), 0)::float8 AS usd, COUNT(*)::int AS calls,
              COUNT(DISTINCT COALESCE(session_id, session_ref))::int AS chats
         FROM (
           SELECT cost_usd, session_id, session_ref,
                  CASE WHEN $3::bigint IS NOT NULL AND session_id = $3::bigint THEN 'thisChat'
                       WHEN context = 'smoke' THEN 'deploy'
                       WHEN context = 'scheduled' OR kind = 'scheduled' THEN 'scheduled'
                       WHEN session_id IS NOT NULL THEN 'otherChats'
                       WHEN session_ref IS NOT NULL THEN 'deleted'
                       ELSE 'other' END AS bucket
             FROM usage_ledger WHERE user_email = $1 AND created_at >= $2
         ) r GROUP BY bucket`,
      [userEmail, since, sessionId ?? null]
    )
    const byBucket = new Map<string, { usd: number; calls: number; chats: number }>(bucketRows.rows.map((x: Row): [string, { usd: number; calls: number; chats: number }] => [x.bucket, x as { usd: number; calls: number; chats: number }]))
    const buckets = USAGE_BUCKET_KEYS.map((key) => {
      const b = byBucket.get(key)
      return { key, usd: b?.usd ?? 0, calls: b?.calls ?? 0, ...(key === 'otherChats' || key === 'deleted' ? { chats: b?.chats ?? 0 } : {}) }
    })
    const unpricedOf = async (extra: string, params: unknown[]): Promise<UnpricedItem[]> =>
      (
        await c.query(
          `SELECT kind, model, COUNT(*)::int AS calls FROM usage_ledger
            WHERE user_email = $1 AND cost_usd IS NULL AND ${extra} GROUP BY kind, model ORDER BY calls DESC, kind, model`,
          [userEmail, ...params]
        )
      ).rows.map((x: Row) => ({ kind: x.kind, model: x.model ?? null, calls: x.calls }))
    const monthUnpriced = await unpricedOf('created_at >= $2', [since])
    let session: {
      usd: number
      monthUsd: number
      answersUsd: number
      overheadUsd: number
      outsideTurnsUsd: number
      /** the smallest visible footer of the chat (null = none): the chat's table precision covers it */
      minFooterUsd: number | null
      byKind: Record<string, { usd: number; calls: number; unpricedCalls: number }>
      unpricedItems: UnpricedItem[]
      estimated: boolean
      unpriced: boolean
    } | null = null
    if (sessionId) {
      const r = await c.query(
        `SELECT kind, COALESCE(SUM(cost_usd), 0)::float8 AS usd, COUNT(*)::int AS calls,
                COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= $3), 0)::float8 AS month_usd,
                COUNT(*) FILTER (WHERE cost_usd IS NULL)::int AS unpriced_calls,
                COALESCE(BOOL_OR(estimated), false) AS estimated,
                COALESCE(BOOL_OR(cost_usd IS NULL), false) AS unpriced
           FROM usage_ledger WHERE user_email = $1 AND session_id = $2 GROUP BY kind`,
        [userEmail, sessionId, since]
      )
      const byKind: Record<string, { usd: number; calls: number; unpricedCalls: number }> = {}
      let usd = 0
      let monthUsd = 0
      let estimated = false
      let unpriced = false
      for (const x of r.rows) {
        byKind[x.kind] = { usd: x.usd, calls: x.calls, unpricedCalls: x.unpriced_calls }
        usd += x.usd
        monthUsd += x.month_usd
        estimated ||= x.estimated
        unpriced ||= x.unpriced
      }
      const answersUsd = byKind.chat?.usd ?? 0
      // What the VISIBLE footers carry: every active answer shows its turn's ledger rows (answer + that turn's overhead), or its own
      // stored figure when the turn has no rows (a legacy answer). Same rule as listMessages' turn_cost_usd / cost_usd fallback, so
      // footers + outside = the chat total: a legacy answer with a fallback footer is not "outside"; an inactive (regenerated-away)
      // answer has no footer, so its spend is.
      const carried = await c.query(
        `SELECT COALESCE(SUM(COALESCE(t.turn_usd, m.cost_usd)), 0)::float8 AS usd,
                MIN(NULLIF(COALESCE(t.turn_usd, m.cost_usd), 0))::float8 AS min_usd
           FROM chat_messages m
           JOIN chat_sessions s ON s.id = m.session_id AND s.user_email = $1
           LEFT JOIN (SELECT turn_id, SUM(cost_usd) AS turn_usd FROM usage_ledger
                       WHERE user_email = $1 AND session_id = $2 AND turn_id IS NOT NULL GROUP BY turn_id) t ON t.turn_id = m.turn_id
          WHERE m.session_id = $2 AND m.role = 'assistant' AND m.active`,
        [userEmail, sessionId]
      )
      const minFooterUsd: number | null = carried.rows[0].min_usd != null ? Number(carried.rows[0].min_usd) : null
      const outsideTurnsUsd = Math.max(0, Math.round((usd - Number(carried.rows[0].usd)) * 1e6) / 1e6)
      // usd = the chat's whole life (every row of the chat); monthUsd = the part of it inside the sidebar's month window
      // (same `since`, same time zone), so Σ chats' monthUsd + the month's unattributedUsd = the sidebar total
      session = {
        usd,
        monthUsd,
        answersUsd,
        overheadUsd: usd - answersUsd,
        outsideTurnsUsd,
        minFooterUsd,
        byKind,
        unpricedItems: await unpricedOf('session_id = $2', [sessionId]),
        estimated,
        unpriced,
      }
    }
    const m = month.rows[0]
    // answers = the model calls that wrote the chats' answers (kind 'chat'); overhead = everything else the ledger holds
    // (intent, titles, embeddings, media, images, studio tweaks, web search); unattributed = rows with no chat (a failed
    // first turn, a deleted chat: SET NULL keeps the spend), already inside usd
    return {
      month: {
        usd: m.usd,
        estimated: m.estimated,
        unpriced: m.unpriced,
        answersUsd: m.answers_usd,
        overheadUsd: m.usd - m.answers_usd,
        unattributedUsd: m.unattributed_usd,
        buckets,
        unpricedItems: monthUnpriced,
      },
      session,
    }
  })
}

// The one-time reconstruction of the ledger from pre-ledger history is a data
// migration run by the owner (server/db/backfillUsage.js, `node scripts/migrate.mjs
// backfill-usage`): it reads every user's messages, which the app role cannot.

// session a studio artifact belongs to — lets a tweak's cost land on the
// conversation it came from. Owner-scoped like every artifact read.
export async function artifactSessionId(userEmail: Ident, userToken: Ident, kind: string, id: Id) {
  const table = (({ deck: 'chat_decks', spreadsheet: 'chat_spreadsheets', document: 'chat_documents' }) as Record<string, string>)[kind]
  if (!table) return null
  return withTx(userEmail, userToken, async (c: DbClient) => {
    // the chat the artifact belongs to, for any artifact the caller may read (her own, a project member's, a live-shared one)
    const r = await c.query(`SELECT a.session_id FROM ${table} a WHERE a.id = $1 AND ${artifactReadSql('a', '$2', kind as ArtifactKind)}`, [id, userEmail])
    return r.rows[0]?.session_id != null ? String(r.rows[0].session_id) : null
  })
}
