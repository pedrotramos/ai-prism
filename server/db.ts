import { GENIE_CLAIM_LEASE_SECONDS } from './genie.ts'
import { createFifoLimiter } from './fifoLimiter.ts'
import { clearUcResolveCache } from './ucResolveCache.ts'
import { sanitizeDsHtml } from './sanitizeDsHtml.ts'
import { attachDsStylesheet } from './dsStylesheet.ts'
import {
  activateOwnedVariantGroup,
  getOwnedGenieConversationId,
  claimGenieSeed as claimOwnedGenieSeed,
  renewGenieSeedClaim as renewOwnedGenieSeedClaim,
  releaseGenieSeedClaim as releaseOwnedGenieSeedClaim,
  hasPriorGenieUse as hasOwnedPriorGenieUse,
  insertOwnedDeck,
  insertOwnedDocument,
  insertOwnedImage,
  insertOwnedMessage,
  insertOwnedSpreadsheet,
  insertOwnedToolCalls,
  setOwnedGenieConversation,
  setOwnedMessageModelRoute,
  setOwnedSkillEmbedding,
  updateOwnedChartCandidates,
  upsertOwnedMessageEmbedding,
  historyWriteSql,
  liveSessionIdsSql,
  ownSessionSql,
  sessionAccessSql,
  sessionPostSql,
  sessionSettingsSql,
  memberOfProjectSql,
} from './ownerScopedWrites.ts'
import { persistableAgentMeta } from './agents/agentMeta.ts'
import { artifactReadSql, artifactWriteSql, liveSharedArtifactSql } from './artifactAccess.ts'
import { claimArtifact, readArtifactBusy, releaseArtifact, withLeaseWrite } from './artifactLease.ts'
import type { VersionedKind } from '../shared/artifactVersions.ts'
import type { ArtifactKind } from './artifactAccess.ts'
import { runInIdentityTx, withSchemaClient, withTx } from './db/pool.ts'
import type { DbClient, Ident } from './db/pool.ts'
import type { DeckTemplate } from '../shared/deckTheme.js'
import { legacyLogosFromMarks } from '../shared/logoMarks.ts'
import type { LogoMark, LogoMarkInput } from '../shared/logoMarks.ts'

type Id = unknown // ids reach here as strings, numbers or untyped route params
// any: a row of an ad-hoc query; each shaper reads its named columns
type Row = Record<string, any>
import { migrateUp } from './db/migrate.ts'
import { actorHash, principalTarget, recordAdminAction, recordBootstrapAdminSeeds } from './audit.ts'
import { logger } from './log.ts'
import { MODEL_CATALOG_REMOVE_LOCK_NAME } from './lockKeys.ts'
import { authorOfMessage, payloadHiddenFor } from './domains/chat/toolPayloads.ts'
import { recordEphemeralStarted } from './db/ephemeral.ts'
import { summarizeRefs, genieFullExportEnabled } from './genieExport.ts'

// Connection identity, pooling, TLS, the search path and the SQL entry points
// live in server/db/pool.js; re-exported here so every importer keeps its names.
// New feature queries go in server/db/<feature>.js using withTx: every query
// runs in a transaction that carries the caller's identity for row-level
// security (app.user_email; app.is_admin only when an admin route passes
// { admin: true }). See server/migrations/0003_rls.up.sql.
// Admin mutations (admins, MCP catalog, tool policy, template scope, global
// templates and skills, model overrides) write their admin_audit row inside
// the same transaction (recordAdminAction, server/audit.js; W2-5), only when
// the mutation changed something.
// The SP's grants are no longer applied per request (W1-5): the deploying
// identity runs `node scripts/migrate.mjs grants` (server/db/grants.js).
export {
  APP_SCHEMA,
  APP_SEARCH_PATH,
  appServiceToken,
  PG_POOL_IDLE_TIMEOUT_DEFAULT_MS,
  pgPoolIdleTimeoutMs,
  pgSslOptions,
  rememberGrantsCaller,
  runAppGrantsFromApp,
  withSchemaClient,
  withTx,
} from './db/pool.ts'

// Embedding writes (one per message, plus backfills) go through a FIFO with two
// slots: a backfill of a long history must not open a burst of connections that
// starves the chat turn's own queries of pool slots (max 8).
const embeddingWriteLimiter = createFifoLimiter(2)

// Keep-alive for scale to zero: a visible tab pings GET /api/keepalive every few
// minutes, and this runs one `SELECT 1` so the endpoint doesn't suspend under a
// user who is still looking at the app. Throttled per process: at most one query
// per DB_KEEPALIVE_MIN_INTERVAL_MS however many tabs ping. Returns whether a
// query ran. Uses the same pool/identity as every other query (token rotation
// semantics unchanged); a failure resets the throttle so the next ping retries.
export const DB_KEEPALIVE_MIN_INTERVAL_MS = 3 * 60 * 1000
let lastKeepAliveAt = 0
export async function touchDatabase(userEmail: Ident, userToken: Ident, { now = Date.now(), minIntervalMs = DB_KEEPALIVE_MIN_INTERVAL_MS } = {}) {
  if (now - lastKeepAliveAt < minIntervalMs) return false
  lastKeepAliveAt = now
  try {
    await withTx(userEmail, userToken, (c: DbClient) => c.query('SELECT 1'))
  } catch (e) {
    lastKeepAliveAt = 0
    throw e
  }
  return true
}

// Schema: versioned SQL migrations (server/migrations/NNNN_<name>.{up,down}.sql)
// applied by server/db/migrate.js under a Postgres advisory lock, recorded in
// schema_migrations. Steady state is two cheap SELECTs and no lock. A database
// with the complete 1.4 schema is recorded as version 1 without re-running DDL.
// Never add DDL here: write a new migration file instead (docs/operations.md).
// Returns migrateUp's result; `deferred` non-empty = retry later (ensureReady).
// After the migrations: the audit row of the deploy's first-admin seed (W2-17,
// server/audit.js recordBootstrapAdminSeeds), which bundle/auto_config.py
// cannot write (it runs before 0007 exists). Admin flag, no user identity; a
// failure is logged and never fails the schema step (the next boot retries).
export async function ensureSchema(userEmail: Ident, userToken: Ident) {
  return withSchemaClient(userEmail, userToken, async (c: DbClient) => {
    const result = await migrateUp(c)
    try {
      const n = await runInIdentityTx(c, '', { admin: true }, (tc: DbClient) => recordBootstrapAdminSeeds(tc))
      if (n) logger.info(`admin audit: recorded ${n} first-admin seed grant(s) of the deploy`)
    } catch (e) {
      logger.warn('admin audit: could not record the first-admin seed grant (retried at the next boot)', { err: e })
    }
    return result
  })
}

// Genie conversations are per (session, space): both read and write are gated on
// the caller owning the session (a guessed session id must not expose or extend
// another user's Genie thread).
export async function getGenieConversationId(userEmail: Ident, userToken: Ident, sessionId: Id, spaceId: string) {
  return withTx(userEmail, userToken, async (c: DbClient) => getOwnedGenieConversationId(c, userEmail, sessionId, spaceId))
}

export async function setGenieConversationId(
  userEmail: Ident,
  userToken: Ident,
  sessionId: Id,
  spaceId: string,
  conversationId: string,
  seed?: { source: string; chars: number } | null,
  opts?: { claimToken?: string | null; replaces?: string | null }
) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await setOwnedGenieConversation(c, userEmail, sessionId, spaceId, conversationId, seed, opts)
  })
}

export async function claimGenieSeed(userEmail: Ident, userToken: Ident, sessionId: Id, spaceId: string, opts: { claimToken: string }): Promise<boolean> {
  return withTx(userEmail, userToken, (c: DbClient) => claimOwnedGenieSeed(c, userEmail, sessionId, spaceId, { claimToken: opts.claimToken, leaseSeconds: GENIE_CLAIM_LEASE_SECONDS }))
}
export async function renewGenieSeedClaim(userEmail: Ident, userToken: Ident, sessionId: Id, spaceId: string, claimToken: string): Promise<boolean> {
  return withTx(userEmail, userToken, (c: DbClient) => renewOwnedGenieSeedClaim(c, userEmail, sessionId, spaceId, claimToken))
}
export async function releaseGenieSeedClaim(userEmail: Ident, userToken: Ident, sessionId: Id, spaceId: string, claimToken: string): Promise<void> {
  await withTx(userEmail, userToken, (c: DbClient) => releaseOwnedGenieSeedClaim(c, userEmail, sessionId, spaceId, claimToken))
}

// SH2 (the Genie context seed): did the chat already use Genie, and the thread the seed may be built from.
export async function hasPriorGenieUse(userEmail: Ident, userToken: Ident, sessionId: Id): Promise<boolean> {
  return withTx(userEmail, userToken, (c: DbClient) => hasOwnedPriorGenieUse(c, userEmail, sessionId))
}

/**
 * The thread as the Genie seed may see it: role, content, blocks (for the labels) and the author, nothing else. No tool call, no
 * chart candidates, no sources, no reasoning, no attachments are selected or returned. A message with no author (before 0009) is
 * the chat creator's. A chat the caller may not use reads empty.
 */
export async function listSeedThread(userEmail: Ident, userToken: Ident, sessionId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT m.id, m.role, m.content, m.blocks, m.variant_group, m.active, m.sent_by, s.user_email AS session_owner
         FROM chat_messages m
         JOIN chat_sessions s ON s.id = m.session_id AND ${sessionAccessSql('s', '$2')}
        WHERE m.session_id = $1 AND m.active ORDER BY COALESCE(m.variant_group, m.id) ASC, m.id ASC`,
      [sessionId, userEmail]
    )
    return r.rows.map((x: Row) => ({
      id: String(x.id),
      role: x.role,
      content: x.content,
      blocks: x.blocks || null,
      sent_by: String(x.sent_by ?? x.session_owner).trim().toLowerCase(),
    }))
  })
}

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
export async function saveSessionChartCandidates(userEmail: Ident, userToken: Ident, sessionId: Id, state: { nextId: unknown; items: unknown[] }) {
  await withTx(userEmail, userToken, (c: DbClient) => updateOwnedChartCandidates(c, userEmail, sessionId, state))
}

// projectId: a new chat inside that project (W2-3). Row-level security refuses
// it unless the caller is a member (aipj_project_gate); the turn route checks first.
// ephemeral (W3-6): a temporary chat, fixed at creation (never in a project);
// its start is counted in the same transaction (server/db/ephemeral.js).
export async function createSession(
  userEmail: Ident,
  userToken: Ident,
  title: string,
  model: string,
  systemPrompt?: string | null,
  enabledTools: unknown[] = [],
  projectId: Id | null = null,
  ephemeral = false
) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `INSERT INTO chat_sessions (user_email, title, model, system_prompt, enabled_tools, project_id, ephemeral)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [userEmail, title, model, systemPrompt || null, JSON.stringify(enabledTools || []), projectId, ephemeral === true]
    )
    if (ephemeral === true) await recordEphemeralStarted(c)
    return r.rows[0].id
  })
}

const MAX_ATTACHMENT_NAMES_PER_SESSION = 6

export async function listSessions(userEmail: Ident, userToken: Ident, limit = 100) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT s.id, s.title, s.model, s.system_prompt, s.enabled_tools, s.created_at, s.updated_at, s.project_id, s.ephemeral,
              COALESCE(att.names, ARRAY[]::text[]) AS attachment_names
       FROM chat_sessions s
       LEFT JOIN LATERAL (
         SELECT array_agg(DISTINCT n.name) AS names
         FROM chat_messages m
         CROSS JOIN LATERAL jsonb_array_elements(m.attachments::jsonb) AS elem
         CROSS JOIN LATERAL (SELECT CASE jsonb_typeof(elem) WHEN 'string' THEN elem #>> '{}' WHEN 'object' THEN elem ->> 'name' END AS name) n
         WHERE m.session_id = s.id AND m.attachments IS NOT NULL AND n.name IS NOT NULL
       ) att ON true
       WHERE ${ownSessionSql('s', '$1')}
       ORDER BY s.updated_at DESC LIMIT $2`,
      [userEmail, limit]
    )
    return r.rows.map((x: Row) => ({
      id: String(x.id),
      title: x.title,
      model: x.model,
      system_prompt: x.system_prompt,
      enabled_tools: x.enabled_tools || [],
      created_at: x.created_at,
      updated_at: x.updated_at,
      project_id: x.project_id != null ? String(x.project_id) : null,
      ephemeral: x.ephemeral === true,
      attachment_names: (x.attachment_names || []).slice(0, MAX_ATTACHMENT_NAMES_PER_SESSION),
    }))
  })
}

// One chat the caller can use: her own personal chat, or a project chat of a
// project she is a member of (W2-3). `project_id` / `owner_email` (the creator)
// / `role` (the caller's project role) are null for a personal chat.
// SH7: a chat shared LIVE with her is usable too. `share` is null for a chat nobody shares; for a live
// recipient { mode: 'live', myRole: 'view'|'edit'|'manage', owner }; for the creator { mode: 'live',
// myRole: 'owner', recipients: N } while a valid live share of the chat has people on it. `rank` is
// what the turn routes admit by: 1 view, 2 edit, 3 manage (live recipient), 4 the creator of a
// personal chat; null in a project chat (membership decides there).
const LIVE_ROLES = ['view', 'edit', 'manage'] as const
export async function getSession(userEmail: Ident, userToken: Ident, sessionId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT s.id, s.title, s.model, s.system_prompt, s.enabled_tools, s.skill_modes, s.project_id, s.user_email, s.ephemeral,
              CASE WHEN s.project_id IS NOT NULL THEN ai_prism.aip_project_rank(s.project_id) END AS rank,
              CASE WHEN s.project_id IS NULL AND lower(s.user_email) <> lower($2::text) THEN
                CASE WHEN s.id = ANY (${liveSessionIdsSql(3)}) THEN 3 WHEN s.id = ANY (${liveSessionIdsSql(2)}) THEN 2 WHEN s.id = ANY (${liveSessionIdsSql(1)}) THEN 1 END
              END AS live_rank,
              CASE WHEN s.project_id IS NULL AND lower(s.user_email) = lower($2::text) AND ai_prism.aip_sharing_on('live', 'chat') THEN
                (SELECT count(DISTINCT r.kind || ':' || r.principal)::int FROM shares sh JOIN share_recipients r ON r.share_id = sh.id
                  WHERE sh.session_id = s.id AND sh.kind = 'chat' AND sh.mode = 'live' AND sh.revoked_at IS NULL AND (sh.expires_at IS NULL OR sh.expires_at > now())
                    AND sh.created_by = lower($2::text))
              END AS live_people
         FROM chat_sessions s
        WHERE s.id = $1 AND ${sessionAccessSql('s', '$2')}`,
      [sessionId, userEmail]
    )
    if (!r.rows.length) return null
    const x = r.rows[0]
    const inProject = x.project_id != null
    const liveRank = x.live_rank != null ? Number(x.live_rank) : null
    const people = x.live_people != null ? Number(x.live_people) : 0
    const share = liveRank
      ? { mode: 'live' as const, myRole: LIVE_ROLES[liveRank - 1] as (typeof LIVE_ROLES)[number], owner: x.user_email as string }
      : people > 0
        ? { mode: 'live' as const, myRole: 'owner' as const, recipients: people }
        : null
    return {
      share,
      rank: inProject ? null : (liveRank ?? 4),
      id: String(x.id),
      title: x.title,
      model: x.model,
      system_prompt: x.system_prompt,
      enabled_tools: x.enabled_tools || [],
      skill_modes: x.skill_modes || {},
      project_id: inProject ? String(x.project_id) : null,
      ephemeral: x.ephemeral === true,
      owner_email: inProject ? x.user_email : null,
      role: inProject ? ['view', 'manage', 'owner'][Number(x.rank) - 1] || null : null,
    }
  })
}

export async function updateSession(userEmail: Ident, userToken: Ident, sessionId: Id, fields: Record<string, unknown>) {
  const sets: string[] = []
  const vals: unknown[] = []
  let i = 1
  for (const [k, v] of Object.entries(fields)) {
    sets.push(`${k} = $${i++}`)
    vals.push(k === 'enabled_tools' ? JSON.stringify(v || []) : k === 'skill_modes' ? JSON.stringify(v || {}) : v)
  }
  if (!sets.length) return 0
  sets.push(`updated_at = NOW()`)
  vals.push(sessionId, userEmail)
  // the creator, or (SH7) a live recipient with manage: the settings are rank 3. Returns the rows changed (0 when the caller may not)
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `UPDATE chat_sessions SET ${sets.join(', ')} WHERE id = $${i++} AND ${sessionSettingsSql('chat_sessions', `$${i}`)}`,
      vals
    )
    return r.rowCount || 0
  })
}

export async function touchSession(userEmail: Ident, userToken: Ident, sessionId: Id) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(`UPDATE chat_sessions SET updated_at = NOW() WHERE id = $1 AND ${sessionPostSql('chat_sessions', '$2')}`, [
      sessionId,
      userEmail,
    ])
  })
}

/** Deletes the chat when the caller is its creator (D83: only the owner deletes). Returns the rows deleted: 0 for anybody else, a live manager included. */
export async function deleteSession(userEmail: Ident, userToken: Ident, sessionId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`DELETE FROM chat_sessions WHERE id = $1 AND ${ownSessionSql('chat_sessions', '$2')}`, [
      sessionId,
      userEmail,
    ])
    return r.rowCount || 0
  })
}

export async function setSessionEmbedding(userEmail: Ident, userToken: Ident, sessionId: Id, vec: unknown) {
  await embeddingWriteLimiter.run(() =>
    withTx(userEmail, userToken, async (c: DbClient) => {
      await c.query(
        `UPDATE chat_sessions SET embedding = $1 WHERE id = $2 AND NOT ephemeral AND ${ownSessionSql('chat_sessions', '$3')}`,
        [vec, sessionId, userEmail]
      )
    })
  )
}

// Returns every session with its stored embedding and a concatenated text doc
// (title + message contents) used to (re)build embeddings for semantic search.
export async function listSessionsForSearch(userEmail: Ident, userToken: Ident) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT s.id, s.title, s.embedding,
              COALESCE(string_agg(m.content, ' ' ORDER BY m.id) FILTER (WHERE m.role = 'user'), s.title) AS doc
       FROM chat_sessions s
       LEFT JOIN chat_messages m ON m.session_id = s.id
       WHERE ${ownSessionSql('s', '$1')}
       GROUP BY s.id, s.title, s.embedding, s.updated_at
       ORDER BY s.updated_at DESC`,
      [userEmail]
    )
    return r.rows.map((x: Row) => ({
      id: String(x.id),
      title: x.title,
      embedding: x.embedding,
      doc: x.doc || x.title,
    }))
  })
}

// pgvector's wire format over node-postgres is a string literal like
// '[0.1,0.2,...]' (there's no array type parser registered), both for INSERT
// params and for the `<=>` distance operator's right-hand side.
function toVectorLiteral(vec: number[]): string {
  return `[${vec.join(',')}]`
}

// Upserts the embedding for one message. Best-effort caller (tail of a turn);
// session_id is stored so retrieval can filter per session without a JOIN on
// the hot path of the ANN scan. ON CONFLICT keeps it idempotent under retries.
export async function setMessageEmbedding(userEmail: Ident, userToken: Ident, sessionId: Id, messageId: Id, vec: number[]) {
  // owner re-checked in the statement: a message outside the caller's sessions writes nothing
  await embeddingWriteLimiter.run(() =>
    withTx(userEmail, userToken, async (c: DbClient) => {
      await upsertOwnedMessageEmbedding(c, userEmail, sessionId, messageId, toVectorLiteral(vec))
    })
  )
}

// Semantic retrieval of the most relevant messages from ONE session, EXCLUDING
// the most recent `excludeRecent` messages (those are already replayed verbatim
// by the recency window — no point retrieving them too). Ownership is enforced
// by joining back to chat_sessions on user_email. Returns oldest-first so the
// caller can splice them into the prompt in chronological order. `<=>` is
// cosine distance (0 = identical); we convert to a similarity floor.
export async function retrieveRelevantMessages(
  userEmail: Ident,
  userToken: Ident,
  sessionId: Id,
  queryVec: number[],
  { topN = 6, excludeRecent = 6, minSimilarity = 0.35 } = {}
) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `WITH scoped AS (
         SELECT m.id, m.role, m.content, m.created_at,
                1 - (e.embedding <=> $2::vector) AS similarity,
                ROW_NUMBER() OVER (ORDER BY m.id DESC) AS recency_rank
           FROM chat_message_embeddings e
           JOIN chat_messages m ON m.id = e.message_id
           JOIN chat_sessions s ON s.id = m.session_id AND ${sessionAccessSql('s', '$3')}
          WHERE e.session_id = $1 AND m.active = true
       )
       SELECT id, role, content, similarity
         FROM scoped
        WHERE recency_rank > $4 AND similarity >= $5
        ORDER BY similarity DESC
        LIMIT $6`,
      [sessionId, toVectorLiteral(queryVec), userEmail, excludeRecent, minSimilarity, topN]
    )
    // return oldest-first (by id) for chronological splicing into the prompt
    return r.rows
      .map((x: Row) => ({ id: String(x.id), role: x.role, content: x.content, similarity: x.similarity }))
      .sort((a, b) => Number(a.id) - Number(b.id))
  })
}

// Session-level semantic search (sidebar) via pgvector: aggregates each
// session's message vectors to its best match against the query, so the search
// reflects any turn in the conversation, not just a single session-level
// embedding. Runs the ranking IN the database (indexed) instead of pulling all
// vectors into Node. Ownership scoped by user_email.
//
// Two paths. The default is the exact scan (below), which reads every vector of
// the caller's sessions and costs ~0.7 s at 100k vectors under RLS. With
// SEARCH_VECTOR_ANN=on (read once at import, default off) the ranking starts
// from the HNSW index instead: see searchSessionsByVectorAnn.
export const Q5_EXACT_SQL = `SELECT s.id, s.title, MAX(1 - (e.embedding <=> $1::vector)) AS score
         FROM chat_message_embeddings e
         JOIN chat_sessions s ON s.id = e.session_id AND NOT s.ephemeral AND ${ownSessionSql('s', '$2')}
        GROUP BY s.id, s.title
       HAVING MAX(1 - (e.embedding <=> $1::vector)) >= $3
        ORDER BY score DESC
        LIMIT $4`

const SEARCH_VECTOR_ANN = process.env.SEARCH_VECTOR_ANN === 'on'
// candidate messages per round: scales with the page so a larger `limit` still fills up
const ANN_MIN_CANDIDATES = 400
const ANN_CANDIDATES_PER_LIMIT = 20
// pgvector caps hnsw.ef_search at 1000
const ANN_MAX_EF_SEARCH = 1000
// every round drops the sessions already found, so a few huge sessions cost one extra round each time
const ANN_MAX_ROUNDS = 8

// One round of the HNSW path: the K messages nearest to the query among the
// caller's sessions (same scoping as the exact query, minus the sessions found
// in earlier rounds), grouped by session. The floor (minSimilarity) is applied in
// JS, because the round must also see the sessions below it to know the stream
// has passed it. Params: $1 query vector, $2 caller, $3 session ids already
// found, $4 K.
export const Q5_ANN_ROUND_SQL = `WITH nn AS (
         SELECT e.session_id, 1 - (e.embedding <=> $1::vector) AS sim
           FROM chat_message_embeddings e
          WHERE e.session_id IN (SELECT s.id FROM chat_sessions s WHERE NOT s.ephemeral AND ${ownSessionSql('s', '$2')})
            AND e.session_id <> ALL ($3::bigint[])
          ORDER BY e.embedding <=> $1::vector
          LIMIT $4)
       SELECT s.id, s.title, MAX(nn.sim) AS score, MIN(nn.sim) AS floor_sim, COUNT(*)::int AS n
         FROM nn
         JOIN chat_sessions s ON s.id = nn.session_id
        GROUP BY s.id, s.title`

// iterative scans need pgvector >= 0.8; the version is checked once per process
let pgvectorHasIterativeScan: boolean | null = null
/** What the vector search reads of its connection: rows only (the tests hand over stubs). */
type RowsClient = { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> } // any: pg rows are untyped

async function iterativeScanAvailable(c: RowsClient): Promise<boolean> {
  if (pgvectorHasIterativeScan !== null) return pgvectorHasIterativeScan
  const r = await c.query(`SELECT extversion FROM pg_extension WHERE extname = 'vector'`)
  const [maj = 0, min = 0] = String(r.rows[0]?.extversion || '0.0').split('.').map((x) => parseInt(x, 10) || 0)
  pgvectorHasIterativeScan = maj > 0 || min >= 8
  if (!pgvectorHasIterativeScan) {
    logger.warn(`SEARCH_VECTOR_ANN=on needs pgvector 0.8 or newer (found ${r.rows[0]?.extversion || 'none'}): session search keeps the exact query`)
  }
  return pgvectorHasIterativeScan
}

// Which path a call takes for this caller: 'ann' only with the flag on AND pgvector >= 0.8.
export async function searchVectorPath(userEmail: Ident, userToken: Ident) {
  if (!SEARCH_VECTOR_ANN) return 'exact'
  return withTx(userEmail, userToken, async (c: DbClient) => ((await iterativeScanAvailable(c)) ? 'ann' : 'exact'))
}

// HNSW path. A session's score is the similarity of its FIRST message in the
// nearest-first stream, so reading that stream until `limit` distinct sessions
// (or the floor) gives the exact answer when completeness is proven; when the
// rounds cannot prove it (round cap, empty or short round) the path falls back
// to Q5_EXACT_SQL instead of returning a partial list. Rounds of K messages read it; a round
// that came back full with too few sessions (a few huge sessions ate the K) is
// followed by another that excludes the sessions already found, so diversity
// does not depend on session size. SET LOCAL stays inside this transaction.
//
// An HNSW scan is approximate: a round can return fewer than K rows while
// eligible rows remain, so a short round is NEVER proof that the stream ended.
// The path only answers by itself when it has `limit` sessions above the floor,
// or a FULL round shows the stream fell below the floor. Anything else (any short
// or empty round, or the round cap with fewer than `limit` sessions) returns null
// and the caller answers with the exact query, so the call never ends with
// fewer sessions than the exact path would give.
async function searchSessionsByVectorAnn(
  c: RowsClient,
  userEmail: Ident,
  vec: string,
  limit: number,
  minSimilarity: number,
  { candidates, maxRounds = ANN_MAX_ROUNDS }: { candidates?: number; maxRounds?: number } = {}
): Promise<{ id: string; title: string; score: number }[] | null> {
  const k = candidates || Math.max(ANN_MIN_CANDIDATES, limit * ANN_CANDIDATES_PER_LIMIT)
  await c.query(`SELECT set_config('hnsw.ef_search', $1, true), set_config('hnsw.iterative_scan', 'relaxed_order', true)`, [
    String(Math.min(k, ANN_MAX_EF_SEARCH)),
  ])
  const found = new Map<string, { id: string; title: string; score: number }>()
  const seen: unknown[] = []
  let incomplete = 'round cap'
  for (let round = 0; round < maxRounds; round++) {
    const r: { rows: Row[] } = await c.query(Q5_ANN_ROUND_SQL, [vec, userEmail, seen, k])
    let messages = 0
    let floor = 1
    for (const x of r.rows) {
      if (x.score >= minSimilarity) found.set(String(x.id), { id: String(x.id), title: x.title, score: x.score })
      seen.push(x.id)
      messages += x.n
      floor = Math.min(floor, x.floor_sim)
    }
    // A short round proves nothing, whatever it holds (limit sessions, a floor crossing): the scan is
    // approximate and may have skipped eligible rows. Only a FULL round may prove `limit` or the floor.
    if (messages < k) {
      incomplete = messages === 0 ? 'empty round' : 'short round'
      break
    }
    if (found.size >= limit || floor < minSimilarity) {
      return [...found.values()].sort((a, b) => b.score - a.score).slice(0, limit)
    }
  }
  logger.debug(`session vector search: HNSW rounds cannot prove completeness (${incomplete}), using the exact query`)
  return null
}

// The search on an open identity transaction `c`; `ann` picks the path. Exported so
// scripts/bench/q5-ann.mjs runs the shipped code (both paths) on its own client.
// `candidates` / `maxRounds` override the HNSW path's K and round cap (bench sweeps only).
export async function runSessionVectorSearch(
  c: RowsClient,
  ann: boolean,
  userEmail: Ident,
  queryVec: number[],
  { limit = 20, minSimilarity = 0.3, candidates, maxRounds }: { limit?: number; minSimilarity?: number; candidates?: number; maxRounds?: number } = {}
) {
  if (ann && (await iterativeScanAvailable(c))) {
    const viaIndex = await searchSessionsByVectorAnn(c, userEmail, toVectorLiteral(queryVec), limit, minSimilarity, { candidates, maxRounds })
    if (viaIndex) return viaIndex
  }
  const r = await c.query(Q5_EXACT_SQL, [toVectorLiteral(queryVec), userEmail, minSimilarity, limit])
  return r.rows.map((x: Row) => ({ id: String(x.id), title: x.title, score: x.score }))
}

export async function searchSessionsByVector(userEmail: Ident, userToken: Ident, queryVec: number[], opts: { limit?: number; minSimilarity?: number; candidates?: number; maxRounds?: number } = {}): Promise<{ id: string; title: string; score: number }[]> {
  return withTx(userEmail, userToken, (c: DbClient) => runSessionVectorSearch(c, SEARCH_VECTOR_ANN, userEmail, queryVec, opts))
}

// Messages in a session missing a per-message embedding (lazy backfill target).
// Only user/assistant text is worth embedding; empty rows are skipped.
export async function listMessagesMissingEmbedding(userEmail: Ident, userToken: Ident, sessionId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT m.id, m.role, m.content
         FROM chat_messages m
         JOIN chat_sessions s ON s.id = m.session_id AND NOT s.ephemeral AND ${sessionAccessSql('s', '$2')}
         LEFT JOIN chat_message_embeddings e ON e.message_id = m.id
        WHERE m.session_id = $1 AND e.message_id IS NULL
          AND m.content IS NOT NULL AND length(trim(m.content)) > 0
        ORDER BY m.id ASC`,
      [sessionId, userEmail]
    )
    return r.rows.map((x: Row) => ({ id: String(x.id), role: x.role, content: x.content }))
  })
}

// Un-embedded messages across ALL of the user's sessions, newest-first, capped.
// Powers the migration backfill so search/retrieval work on history that predates
// this feature — the newest sessions (most likely searched) index first.
export async function listUserMessagesMissingEmbedding(userEmail: Ident, userToken: Ident, limit = 200) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT m.id, m.session_id, m.role, m.content
         FROM chat_messages m
         JOIN chat_sessions s ON s.id = m.session_id AND NOT s.ephemeral AND ${ownSessionSql('s', '$1')}
         LEFT JOIN chat_message_embeddings e ON e.message_id = m.id
        WHERE e.message_id IS NULL
          AND m.content IS NOT NULL AND length(trim(m.content)) > 0
        ORDER BY m.id DESC
        LIMIT $2`,
      [userEmail, limit]
    )
    return r.rows.map((x: Row) => ({ id: String(x.id), sessionId: String(x.session_id), role: x.role, content: x.content }))
  })
}

/**
 * Inserts a message. Pass `variantGroup` (the original message's id) to add a
 * regenerated variant to an existing slot — the new row becomes the active
 * one and every sibling in that group is deactivated. Omit it for a normal
 * new message, which becomes its own single-variant group.
 */
export async function addMessage(userEmail: Ident, userToken: Ident, msg: Parameters<typeof insertOwnedMessage>[2]) {
  // ownership is inherited from the session: see insertOwnedMessage
  return withTx(userEmail, userToken, (c: DbClient) => insertOwnedMessage(c, userEmail, msg))
}

/** The routing record of a message the caller owns, written after its commit (a shadow router that answered late). */
export async function setMessageModelRoute(userEmail: Ident, userToken: Ident, messageId: Id, route: unknown): Promise<number> {
  return withTx(userEmail, userToken, (c: DbClient) => setOwnedMessageModelRoute(c, userEmail, messageId, route))
}

// Raw row lookup for a single message — used by the edit endpoint to verify
// role/ownership and to carry over the variant_group + attachment tail.
export async function getMessageRaw(userEmail: Ident, userToken: Ident, messageId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT m.session_id, m.role, m.content, m.attachments, m.variant_group FROM chat_messages m
       JOIN chat_sessions s ON s.id = m.session_id AND ${sessionAccessSql('s', '$2')}
       WHERE m.id = $1`,
      [messageId, userEmail]
    )
    if (!r.rows.length) return null
    const x = r.rows[0]
    return {
      sessionId: String(x.session_id),
      role: x.role,
      content: x.content,
      attachments: x.attachments,
      variantGroup: String(x.variant_group),
    }
  })
}

// Returns the parsed blocks array stored on a message (or null).
export async function getMessageBlocks(userEmail: Ident, userToken: Ident, messageId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT m.blocks FROM chat_messages m
       JOIN chat_sessions s ON s.id = m.session_id AND ${sessionAccessSql('s', '$2')}
       WHERE m.id = $1`,
      [messageId, userEmail]
    )
    return r.rows.length ? r.rows[0].blocks || null : null
  })
}

// Persists answers into a `deck-questions` block stored on a message's blocks
// JSONB. Answers are stamped onto the first deck-questions block found (there's
// only ever one per message). Returns the updated blocks array, or null if the
// message has no such block. `answersMap` is already sanitized by the caller.
export async function setDeckQuestionsAnswers(userEmail: Ident, userToken: Ident, messageId: Id, answersMap: unknown, answeredAt: unknown) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    // only read/write a message whose session belongs to the caller
    const r = await c.query(
      `SELECT m.blocks FROM chat_messages m
       JOIN chat_sessions s ON s.id = m.session_id AND ${historyWriteSql('s', '$2')}
       WHERE m.id = $1`,
      [messageId, userEmail]
    )
    if (!r.rows.length || !r.rows[0].blocks) return null
    const blocks = r.rows[0].blocks
    let touched = false
    for (const b of blocks) {
      if (b && b.type === 'deck-questions') {
        b.answers = answersMap
        b.answeredAt = answeredAt
        touched = true
        break
      }
    }
    if (!touched) return null
    // the WHERE still re-checks ownership so a concurrent session move can't slip
    // the write onto another user's row between the SELECT and the UPDATE
    await c.query(
      `UPDATE chat_messages m SET blocks = $2
       FROM chat_sessions s
       WHERE m.id = $1 AND s.id = m.session_id AND ${historyWriteSql('s', '$3')}`,
      [messageId, JSON.stringify(blocks), userEmail]
    )
    return blocks
  })
}

// Marks one specific variant as the active one for its slot — used when the
// user navigates the version carousel to a message other than the latest.
export async function activateVariant(userEmail: Ident, userToken: Ident, messageId: Id) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    // resolve the variant group only for a message in the caller's own session,
    // so the subsequent UPDATE can't flip the active variant in someone else's
    // thread by targeting a guessed message id
    const r = await c.query(
      `SELECT m.variant_group FROM chat_messages m
       JOIN chat_sessions s ON s.id = m.session_id AND ${historyWriteSql('s', '$2')}
       WHERE m.id = $1`,
      [messageId, userEmail]
    )
    if (!r.rows.length) return
    await activateOwnedVariantGroup(c, userEmail, messageId, r.rows[0].variant_group)
  })
}

// Shared by listMessages (full thread) and listMessagesBeforeMessage (history
// for a regeneration): fetches every row, attaches tool-call traces, then
// keeps only the active variant per slot — optionally cut off before a given
// slot — ordered by slot position rather than row id (see note below).
export async function fetchActiveMessages(c: DbClient, sessionId: Id, userEmail: Ident, { beforeVariantGroup }: { beforeVariantGroup?: unknown } = {}) {
  // ownership is enforced by joining chat_messages back to its parent session:
  // rows surface only when the session belongs to userEmail. Without this an
  // authenticated user could read another user's thread (messages + tool
  // traces) by passing a guessed session id — chat_messages carries no
  // user_email column of its own, and every user shares one PG identity.
  const r = await c.query(
    `SELECT m.id, m.role, m.content, m.attachments, m.model, m.prompt_tokens, m.completion_tokens, m.blocks, m.variant_group, m.active, m.created_at, m.media_processing, m.intent_classify, m.reasoning, m.sources, m.uc_skills, m.sent_by, m.cost_usd, m.model_route,
            s.user_email AS session_owner, s.project_id AS session_project,
            t.turn_usd, t.overhead_usd, t.unpriced_calls
     FROM chat_messages m
     JOIN chat_sessions s ON s.id = m.session_id AND ${sessionAccessSql('s', '$2')}
     -- the whole turn of an answer (0058): its model calls plus that turn's overhead, from the CALLER's own ledger rows
     -- (a live-share viewer or a project member has none of the owner's: the footer then falls back to cost_usd)
     LEFT JOIN (
       SELECT turn_id, SUM(cost_usd)::float8 AS turn_usd,
              COALESCE(SUM(cost_usd) FILTER (WHERE kind NOT IN ('chat', 'scheduled')), 0)::float8 AS overhead_usd,
              COUNT(*) FILTER (WHERE cost_usd IS NULL)::int AS unpriced_calls
         FROM usage_ledger WHERE session_id = $1 AND user_email = $2 AND turn_id IS NOT NULL GROUP BY turn_id
     ) t ON t.turn_id = m.turn_id AND m.role = 'assistant'
     WHERE m.session_id = $1 ORDER BY m.id ASC`,
    [sessionId, userEmail]
  )
  const ids = r.rows.map((x: Row) => x.id)
  const toolsByMessage = new Map<unknown, unknown[]>()
  // D84 (author-only, server/domains/chat/toolPayloads.ts): the raw payload (arguments and result) of a tool call is returned only for the
  // turns the CALLER sent; the call itself (name, label, status) is still listed.
  const authorOf = new Map<unknown, string>(r.rows.map((x: Row) => [x.id, authorOfMessage(x)]))
  if (ids.length) {
    const tr = await c.query(
      // MCP Apps: the HTML is never selected here, only whether there is an App, its service and the domains it declared
      `SELECT id, message_id, call_id, tool_name, tool_label, arguments, result, status, duration_ms, result_refs, agent_meta,
              (ui_resource IS NOT NULL) AS has_ui, ui_resource->>'serviceName' AS ui_service, ui_resource->'csp' AS ui_csp
       FROM chat_tool_calls WHERE message_id = ANY($1) ORDER BY message_id, seq ASC`,
      [ids]
    )
    const hiddenFor = await payloadHiddenFor(c, userEmail, new Set(tr.rows.map((t: Row) => t.message_id)), authorOf)
    // item 34: who may export a result (server/db/genieExport.ts): the creator of a personal chat, any member of a project chat. A live-share
    // recipient is shown no button. Only a summary goes out (columns, rows, deep link), NEVER the stored SQL.
    // With the feature off (D31) no tool call carries exportRefs, so the client has nothing to show: the route answers 404 anyway.
    const exportable = new Set(genieFullExportEnabled() ? r.rows.filter((x: Row) => x.session_project != null || x.session_owner === userEmail).map((x: Row) => x.id) : [])
    for (const t of tr.rows) {
      const list = toolsByMessage.get(t.message_id) || []
      const hidden = hiddenFor(t.message_id)
      const exportRefs = exportable.has(t.message_id) ? summarizeRefs(t.result_refs) : null
      list.push({
        id: t.call_id,
        name: t.tool_name,
        label: t.tool_label,
        args: hidden ? null : t.arguments,
        result: hidden ? null : t.result,
        ...(hidden ? { payloadHidden: true } : {}),
        ...(exportRefs ? { exportRefs } : {}),
        // agents-t11 (0050): the "Autorizar" card of an A2A agent that needs the user's sign-in; re-validated on read, a hand-edited row is never trusted
        ...(persistableAgentMeta(t.agent_meta) ? { meta: persistableAgentMeta(t.agent_meta) } : {}),
        status: t.status,
        durationMs: t.duration_ms,
        hasUi: t.has_ui === true,
        ...(t.has_ui === true ? { uiServiceName: t.ui_service, uiToolCallId: String(t.id), uiCsp: t.ui_csp } : {}),
      })
      toolsByMessage.set(t.message_id, list)
    }
  }

  // a chat other people read: in a project, or with more than one author. A summary of it is replayed to everyone, so compaction
  // never carries a payload (server/domains/chat/compaction.ts); `shared` tells it so
  const sharedChat = r.rows.some((x: Row) => x.session_project != null) || new Set(authorOf.values()).size > 1
  const toShape = (x: Row) => ({
    ...(sharedChat ? { shared: true } : {}),
    id: String(x.id),
    role: x.role,
    content: x.content,
    attachments: x.attachments,
    model: x.model,
    prompt_tokens: x.prompt_tokens,
    completion_tokens: x.completion_tokens,
    blocks: x.blocks || null,
    tool_calls: toolsByMessage.get(x.id) || null,
    created_at: x.created_at,
    media_processing: x.media_processing || null,
    intent_classify: x.intent_classify || null,
    reasoning: x.reasoning || null,
    sources: x.sources || null,
    uc_skills: x.uc_skills || null,
    // the smart-routing record of the answer (0037); null for a message without one
    // owner-only: the routing record is the owner's disclosure; a live-share viewer or a project member reads the answer, not how it was routed
    model_route: x.session_owner === userEmail ? x.model_route || null : null,
    sent_by: x.sent_by ?? null,
    // what the ledger priced this answer at (NUMERIC arrives as a string); null = no stored figure (older message, unpriced model)
    cost_usd: x.cost_usd != null ? Number(x.cost_usd) : null,
    // the answer's whole turn (0058): answer + that turn's overhead, the overhead alone and how many calls had no price; null = no ledger rows
    // of the caller's for this turn (older message, another user's chat)
    turn_cost_usd: x.turn_usd != null ? Number(x.turn_usd) : null,
    turn_overhead_usd: x.turn_usd != null ? Number(x.overhead_usd) : null,
    turn_unpriced_calls: x.turn_usd != null ? Number(x.unpriced_calls) : null,
  })

  // group every row (active or not) by slot, so each active row can carry
  // its sibling variants for the frontend's version carousel
  const groups = new Map<unknown, Row[]>()
  for (const x of r.rows) {
    const g = x.variant_group ?? x.id
    if (!groups.has(g)) groups.set(g, [])
    ;(groups.get(g) as Row[]).push(x)
  }

  // active rows are ordered by their *slot* (variant_group), not by their own
  // id — a regenerated row's id is always the newest in the table, but it
  // must still render at the original position in the conversation
  let activeRows: Row[] = r.rows.filter((x: Row) => x.active)
  if (beforeVariantGroup != null) {
    activeRows = activeRows.filter((x: Row) => Number(x.variant_group ?? x.id) < Number(beforeVariantGroup))
  }
  activeRows.sort((a: Row, b: Row) => Number(a.variant_group ?? a.id) - Number(b.variant_group ?? b.id))

  return activeRows.map((x: Row) => {
    const shaped: ReturnType<typeof toShape> & { variants?: unknown[] } = toShape(x)
    const siblings = groups.get(x.variant_group ?? x.id)
    if (siblings && siblings.length > 1) shaped.variants = siblings.map(toShape)
    return shaped
  })
}

export async function listMessages(userEmail: Ident, userToken: Ident, sessionId: Id) {
  return withTx(userEmail, userToken, (c: DbClient) => fetchActiveMessages(c, sessionId, userEmail))
}

// Compactions of one session, oldest first (see chat_compactions in runSchemaDdl).
// Ownership: joined to chat_sessions on user_email, like every other read.
export async function listCompactions(userEmail: Ident, userToken: Ident, sessionId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT k.id, k.upto_message_id, k.content, k.model, k.auto, k.messages, k.tokens_before,
              k.tokens_after, k.instructions, k.prompt_tokens, k.completion_tokens, k.created_at, k.payload_free
       FROM chat_compactions k
       JOIN chat_sessions s ON s.id = k.session_id AND ${sessionAccessSql('s', '$2')}
       WHERE k.session_id = $1
         -- D84: a summary made while the chat was personal carries its owner's raw tool results (payload_free = false, and every
         -- row from before 0020). Once the chat is in a project it is read by nobody: not as a divider (the messages API), not in a
         -- replay, and not folded into the next summary. It stays stored; the next compaction is payload-free.
         AND (k.payload_free OR s.project_id IS NULL)
       ORDER BY k.id ASC`,
      [sessionId, userEmail]
    )
    return r.rows.map((x: Row) => ({
      id: String(x.id),
      uptoMessageId: String(x.upto_message_id),
      content: x.content,
      model: x.model,
      auto: !!x.auto,
      messages: x.messages,
      tokensBefore: x.tokens_before,
      tokensAfter: x.tokens_after,
      instructions: x.instructions || '',
      promptTokens: x.prompt_tokens,
      completionTokens: x.completion_tokens,
      created_at: x.created_at,
      payloadFree: x.payload_free === true,
    }))
  })
}

// Saves a compaction anchored at `uptoMessageId`. The INSERT ... SELECT only
// materializes when the session belongs to the caller AND the anchor message is
// in that session, so a guessed id can't attach a summary to someone else's thread.
export async function insertCompaction(
  userEmail: Ident,
  userToken: Ident,
  sessionId: Id,
  row: Record<string, unknown> // the caller (compaction.ts) hands over its whole row; only the compaction fields are stored
) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `INSERT INTO chat_compactions
         (session_id, upto_message_id, content, model, auto, messages, tokens_before, tokens_after, instructions, prompt_tokens, completion_tokens, payload_free)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
              -- built from a shared thread (compaction.ts sets it), or the chat is in a project now: either way no payload went in
              ($13::boolean OR EXISTS (SELECT 1 FROM chat_sessions ps WHERE ps.id = $1 AND ps.project_id IS NOT NULL))
       WHERE EXISTS (SELECT 1 FROM chat_sessions s WHERE s.id = $1 AND ${sessionPostSql('s', '$12')})
         AND EXISTS (SELECT 1 FROM chat_messages WHERE id = $2 AND session_id = $1)
       RETURNING id, created_at`,
      [
        sessionId,
        row.uptoMessageId,
        row.content,
        row.model ?? null,
        !!row.auto,
        row.messages ?? 0,
        row.tokensBefore ?? null,
        row.tokensAfter ?? null,
        row.instructions || null,
        row.promptTokens ?? null,
        row.completionTokens ?? null,
        userEmail,
        row.payloadFree === true,
      ]
    )
    if (!r.rows[0]) throw new Error('compaction: sessão ou mensagem não encontrada')
    return { ...row, id: String(r.rows[0].id), created_at: r.rows[0].created_at }
  })
}

// Conversation history strictly before the slot `messageId` belongs to — what
// the model should see when regenerating that slot. Returns the resolved
// `variantGroup` too, since addMessage needs it to file the new variant into
// the same slot.
export async function listMessagesBeforeMessage(userEmail: Ident, userToken: Ident, sessionId: Id, messageId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    // scope the slot lookup to a session the caller owns (join to chat_sessions)
    // so a regenerate can't be aimed at someone else's message id
    const g = await c.query(
      `SELECT m.variant_group FROM chat_messages m
       JOIN chat_sessions s ON s.id = m.session_id AND ${sessionAccessSql('s', '$3')}
       WHERE m.id = $1 AND m.session_id = $2`,
      [messageId, sessionId, userEmail]
    )
    if (!g.rows.length) return { variantGroup: null, messages: [] }
    const variantGroup = g.rows[0].variant_group
    const messages = await fetchActiveMessages(c, sessionId, userEmail, { beforeVariantGroup: variantGroup })
    return { variantGroup: String(variantGroup), messages }
  })
}

// Persists the ordered trace of tool calls made while producing one assistant
// message — purely for display/audit on reload; the model itself never
// replays this (its own past tool mechanics are irrelevant context, same
// rationale as stripping {{block:N}} placeholders from history).
export async function addToolCalls(userEmail: Ident, userToken: Ident, messageId: Id, trace?: Parameters<typeof insertOwnedToolCalls>[3]) {
  if (!trace?.length) return
  // rows land only under a message of the caller's own session (see ownerScopedWrites.js)
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await insertOwnedToolCalls(c, userEmail, messageId, trace)
  })
}

// Seeded the first time a user opens their (until-then-empty) template
// collection — pulled straight from the Databricks brand system (Navy/Lava/
// Coral/Oat, DM Sans) so Settings never starts as a blank slate and doubles
// as a concrete "design system" example.
const DATABRICKS_PRESET = {
  name: 'Databricks Corporate',
  primaryColor: '#1B3139',
  secondaryColor: '#FF5F46',
  accentColor: '#FF3621',
  backgroundColor: '#F9F7F4',
  headingFont: 'DM Sans',
  bodyFont: 'DM Sans',
  styleNotes:
    'Tom confiante e direto, como um colega experiente, não um vendedor. Frases curtas, sentence case (nunca Title Case), sem emojis. Fundos quentes (oat), acentos em coral/lava — nunca gradientes azul/roxo de SaaS genérico.',
}

// Extract a lean, self-contained "first slide" from a Templates-group specimen
// for the Settings grid thumbnail. A template card is a whole multi-slide deck
// (a <deck-stage> web component wrapping N <div class="slide">…</div>), often
// hundreds of KB with an inline runtime + external <script src> that 404s in a
// srcdoc. The grid only needs slide 1 as a static picture — so we keep the
// document's <style> blocks (layout + brand type) and the FIRST `.slide`
// element, drop every <script> (a plain div needs no runtime), strip embedded
// webfonts (the token CSS re-declares them from fontAssets) and squeeze
// whitespace. Result is a few tens of KB that renders slide 1 exactly.
// Returns '' when there's no recognizable slide (caller falls back to the
// branded placeholder). Hard cap as a backstop against pathological input.
const PREVIEW_CARD_CAP = 120_000
export function extractFirstTemplateSlide(html: unknown): string {
  if (typeof html !== 'string' || !html) return ''
  const styles = (html.match(/<style[^>]*>[\s\S]*?<\/style>/gi) || []).join('')
  // first element with a `slide` class — scan balanced <div> depth from its start
  const start = /<div[^>]*class="[^"]*\bslide\b[^"]*"[^>]*>/i.exec(html)
  if (!start) return ''
  let i = start.index
  let depth = 0
  let j = i
  const n = html.length
  for (; j < n; ) {
    if (html.startsWith('<div', j)) {
      depth++
      const gt = html.indexOf('>', j)
      if (gt < 0) break
      j = gt + 1
    } else if (html.startsWith('</div>', j)) {
      depth--
      j += 6
      if (depth === 0) break
    } else {
      j++
    }
  }
  let slide = html.slice(i, j)
  if (!slide) return ''
  // The DS's base typography targets the <section> the <deck-stage> component
  // wraps each slide in (e.g. `section{font-family:var(--font-sans)}`). We pull
  // the bare `.slide` div out of that component, so wrap it back in a <section>
  // — otherwise those inherited rules (font included) never match and the slide
  // falls back to the browser default serif.
  let out = `<!doctype html><html><head><meta charset="utf-8">${styles}<style>html,body{margin:0;padding:0;width:1280px;height:720px;overflow:hidden}section,.slide{width:1280px;height:720px;box-sizing:border-box}</style></head><body><section>${slide}</section></body></html>`
  out = out
    // embedded webfonts: redundant with the injected token CSS in the preview
    .replace(/data:(?:font|application)\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '')
    // very large base64 rasters (rare full-bleed photos) → light neutral swatch;
    // small SVGs (logo, nodal motif) stay so the cover still reads as the brand
    .replace(/data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]{4000,}/gi,
      'data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%221%22 height=%221%22><rect width=%221%22 height=%221%22 fill=%22%23e6e6e6%22/></svg>')
    .replace(/>\s+</g, '><')
    .replace(/\s{2,}/g, ' ')
    .trim()
  // last, so nothing after it can reintroduce markup: drops <script> (any end-tag
  // spelling), on* handlers, javascript: URLs and embedding elements
  out = sanitizeDsHtml(out)
  if (out.length > PREVIEW_CARD_CAP) return ''
  return out
}

type Template = {
  id: string
  scope: 'global' | 'user'
  name: string
  primaryColor: string
  secondaryColor: string
  accentColor: string
  backgroundColor: string
  headingFont: string
  bodyFont: string
  logoDataUrl: string
  styleNotes: string
  iconAssets: NonNullable<DeckTemplate['iconAssets']>
  previewSlides: unknown[]
  coverPlateDataUrl: string
  minedStyle: DeckTemplate['minedStyle']
  logoLightDataUrl: string
  /** Logos the admin marked among the uploaded assets; null = never curated (readers fall back to the guessed fields above). */
  logoMarks: LogoMark[] | null
  readme: string
  brandRules: string
  palette: { varName?: string | null; value?: string | null }[]
  fontAssets: { family?: string; [k: string]: unknown }[]
  dsCards: { html?: string; title?: string; group?: string }[]
  dsCardsMeta?: unknown[]
  /** render-cut rows only: the <style> blocks of the Slides/Templates specimens (the input of deriveDsStylesheet), never the whole cards */
  dsStyleCards?: { group?: string; html?: string }[]
  /** the DS's own slide CSS, derived from the specimens (server/dsStylesheet.ts); null when the design system has none */
  dsCss?: string | null
  dsCssHash?: string | null
  hasDsCards?: boolean
  hasReadme?: boolean
  previewCardHtml?: string
  isSelected: boolean
  /** the admin-chosen default among the global design systems (users with no selection start on it) */
  isDefault?: boolean
  /** the caller owns the row (the owner keeps editing a global design system); never carries the owner's address */
  isOwner?: boolean
}

/** The fields a route hands over to create or update a design system. */
type TemplateInput = {
  name?: string | null
  primaryColor?: string | null
  secondaryColor?: string | null
  accentColor?: string | null
  backgroundColor?: string | null
  headingFont?: string | null
  bodyFont?: string | null
  logoDataUrl?: string | null
  styleNotes?: string | null
  iconAssets?: unknown[]
  previewSlides?: unknown[]
  coverPlateDataUrl?: string | null
  minedStyle?: unknown
  logoLightDataUrl?: string | null
  readme?: string | null
  brandRules?: string | null
  palette?: unknown[]
  fontAssets?: unknown[]
  dsCards?: unknown[]
}

function rowToTemplate(x: Row): Template {
  return {
    id: String(x.id),
    scope: x.scope === 'global' ? 'global' : 'user',
    name: x.name || '',
    primaryColor: x.primary_color || '',
    secondaryColor: x.secondary_color || '',
    accentColor: x.accent_color || '',
    backgroundColor: x.background_color || '',
    headingFont: x.heading_font || '',
    bodyFont: x.body_font || '',
    logoDataUrl: x.logo_data_url || '',
    styleNotes: x.style_notes || '',
    iconAssets: x.icon_assets || [],
    previewSlides: x.preview_slides || [],
    coverPlateDataUrl: x.cover_plate_data_url || '',
    minedStyle: x.mined_style || null,
    logoLightDataUrl: x.logo_light_data_url || '',
    logoMarks: Array.isArray(x.logo_marks) ? x.logo_marks : null,
    readme: x.readme || '',
    brandRules: x.brand_rules || '',
    palette: x.palette || [],
    fontAssets: x.font_assets || [],
    dsCards: x.ds_cards || [],
    // lightweight specimen metadata (group/title/description) for the
    // generation composition brief — present on list/render-cut rows that
    // don't ship the full ds_cards HTML
    ...(x.ds_cards_meta !== undefined ? { dsCardsMeta: x.ds_cards_meta || [] } : {}),
    ...(x.ds_style_cards !== undefined ? { dsStyleCards: x.ds_style_cards || [] } : {}),
    // list rows carry has-flags instead of the payloads (TEMPLATE_LIST_SELECT)
    ...(x.has_ds_cards !== undefined ? { hasDsCards: !!x.has_ds_cards, hasReadme: !!x.has_readme } : {}),
    // first Templates deck's first slide (extracted + lean) for the grid thumbnail (list rows only)
    ...(x.preview_card_html !== undefined ? { previewCardHtml: extractFirstTemplateSlide(x.preview_card_html) } : {}),
    // selection lives in user_template_selection (selected_by_user computed
    // via LEFT JOIN); rows fetched without the join fall back to the legacy flag
    isSelected: x.selected_by_user !== undefined ? !!x.selected_by_user : !!x.is_selected,
  }
}

// visibility + per-user selection in one shot: the caller sees their own rows
// plus every global row, with isSelected computed from their selection row
const TEMPLATE_SELECT = `
  SELECT t.*, (s.template_id IS NOT NULL) AS selected_by_user
  FROM deck_templates t
  LEFT JOIN user_template_selection s ON s.user_email = $1 AND s.template_id = t.id`

// list path: same visibility join, but the viewer-only payloads (ds_cards
// specimen HTML, readme) never leave the database — a mined design system
// carries MBs of them per row, and the list is fetched on every Studio and
// Settings open. Shipped as has-flags so the grid can still advertise them.
// renderAssets additionally cuts icon_assets in SQL to the kinds the painters
// resolve (icon/image slide refs, illustration theme art) — the backgrounds/
// lockups of a mined bundle are Settings-grid-only and dominate the row size.
const RENDER_ASSET_KINDS_SQL = `
  (SELECT COALESCE(jsonb_agg(e.a ORDER BY e.ord), '[]'::jsonb)
     FROM jsonb_array_elements(t.icon_assets) WITH ORDINALITY AS e(a, ord)
    WHERE (e.a->>'kind') IS NULL OR (e.a->>'kind') IN ('icon', 'image', 'illustration'))`
// Every list row (render cut or not) also carries, per Slides/Templates specimen, ONLY its <style> blocks (tag included, so data-ds-href survives): deriveDsStylesheet turns them
// into the DS stylesheet the slide document loads (v2). The heavy specimen HTML never leaves the database.
const DS_STYLE_CARDS_SQL = `
  (SELECT COALESCE(jsonb_agg(jsonb_build_object('group', c->>'group', 'html', sty.h) ORDER BY e.ord), '[]'::jsonb)
     FROM jsonb_array_elements(t.ds_cards) WITH ORDINALITY AS e(c, ord)
    CROSS JOIN LATERAL (SELECT COALESCE(string_agg(m[1], ''), '') AS h
                          FROM regexp_matches(e.c->>'html', '(<style[^>]*?>.*?</style>)', 'gi') AS m) sty
    WHERE lower(e.c->>'group') IN ('slides', 'templates') AND sty.h <> '')`
const templateListSelect = (renderAssets: boolean): string => `
  SELECT t.id, t.user_email, t.scope, t.name, t.primary_color, t.secondary_color,
         t.accent_color, t.background_color, t.heading_font, t.body_font,
         t.logo_data_url, t.style_notes,
         ${renderAssets ? RENDER_ASSET_KINDS_SQL : 't.icon_assets'} AS icon_assets,
         t.preview_slides,
         t.cover_plate_data_url, t.mined_style, t.logo_light_data_url, t.logo_marks,
         t.brand_rules, t.palette, t.font_assets, t.is_selected, t.created_at,
         (COALESCE(jsonb_array_length(t.ds_cards), 0) > 0) AS has_ds_cards,
         -- lightweight metadata of the bundle's component/slide specimens
         -- (group/title/description only — the heavy self-contained HTML is
         -- stripped). Feeds the deck generator's composition brief so it can
         -- learn THIS design system's own slide vocabulary; cheap enough to
         -- always ship (KBs, not the MBs of inlined HTML).
         (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                   'group', c->>'group', 'title', c->>'title', 'description', c->>'description')), '[]'::jsonb)
            FROM jsonb_array_elements(t.ds_cards) AS c) AS ds_cards_meta,
         -- The FIRST deck in the Templates section for the Settings grid
         -- thumbnail (the preview renderer, restored after the semantic-tree
         -- engine was removed). 'Templates' is the group our importer assigns to
         -- every multi-slide template deck (dsImport.js), regardless of the DS's
         -- own naming — so this is positional ("first template deck"), not
         -- name-matched. extractFirstTemplateSlide (rowToTemplate) pulls just its
         -- first slide + styles so the payload stays small.
         (SELECT c->>'html'
            FROM jsonb_array_elements(t.ds_cards) WITH ORDINALITY AS e(c, ord)
           WHERE c->>'html' IS NOT NULL AND c->>'group' = 'Templates'
           ORDER BY ord
           LIMIT 1) AS preview_card_html,
         (COALESCE(length(t.readme), 0) > 0) AS has_readme,
         ${DS_STYLE_CARDS_SQL} AS ds_style_cards,
         (s.template_id IS NOT NULL) AS selected_by_user
  FROM deck_templates t
  LEFT JOIN user_template_selection s ON s.user_email = $1 AND s.template_id = t.id`

// The heavy bundle payloads only matter to specific consumers (viewer,
// preview font loading) — list endpoints strip them so the Settings grid
// isn't shipping tens of MB of fonts/cards per template row.
export function templateSummary<T extends { dsCards?: unknown[]; fontAssets?: unknown; readme?: string; hasDsCards?: boolean; hasReadme?: boolean }>(t: T) {
  const { dsCards, fontAssets, readme, ...rest } = t
  return {
    ...rest,
    // list rows never fetched the payloads — trust their precomputed flags
    hasDsCards: rest.hasDsCards ?? !!dsCards?.length,
    hasReadme: rest.hasReadme ?? !!readme,
    fontAssets, // fonts stay: DeckSlidePreview loads them for brand-true previews
  }
}

// app_settings key (jsonb string): which global design system users with no selection of their own start on
const DEFAULT_DECK_TEMPLATE_KEY = 'default_deck_template_id'

// A design system that stops being global (made personal, or deleted) stops being the default too, so promoting it again
// later never silently revives an old choice. Needs the admin flag on the transaction (app_settings and admin_audit are
// admin-written): deleteDeckTemplate raises it around this call for an owner.
//
// ONE LOCK ORDER for every operation on the default (assign, demote, delete): the app_settings row FIRST, the design-system
// row SECOND. Never the other way round, or an assignment and a deletion of the same design system deadlock (HTTP 500).
// `lockDefaultSetting` takes the first lock; `dropDefaultIfIs` is the conditional clear (and its audit row).
async function dropDefaultIfIs(c: DbClient, userEmail: Ident, id: Id): Promise<void> {
  const r = await c.query(`DELETE FROM app_settings WHERE key = $1 AND value = to_jsonb($2::text) RETURNING key`, [DEFAULT_DECK_TEMPLATE_KEY, String(id)])
  if (r.rows.length) await recordAdminAction(c, userEmail, { action: 'template.default', target: 'app_settings', details: { id: null, because: `deck_template:${id}` } })
}
// Row lock on the setting when it exists (an absent row has nothing to lock, and a concurrent assignment's uncommitted insert is
// invisible to the later clear, so that case cannot wait on anyone either).
async function lockDefaultSetting(c: DbClient): Promise<void> {
  await c.query(`SELECT 1 FROM app_settings WHERE key = $1 FOR UPDATE`, [DEFAULT_DECK_TEMPLATE_KEY])
}
// The default clear for a design system that leaves the global set: setting lock first, the clear before the row change (waits
// for an in-flight assignment) and again after it (catches one that committed in between), both under the same lock order.
async function clearDefaultFor(c: DbClient, userEmail: Ident, id: Id): Promise<void> {
  await dropDefaultIfIs(c, userEmail, id)
  await lockDefaultSetting(c)
}

export async function listDeckTemplates(userEmail: Ident, userToken: Ident, { renderAssets = false }: { renderAssets?: boolean } = {}): Promise<Template[]> {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const list = `${templateListSelect(renderAssets)}
      WHERE t.user_email = $1 OR t.scope = 'global'
      ORDER BY (t.scope = 'global') DESC, t.created_at ASC, t.id ASC`
    let r = await c.query(list, [userEmail])
    // seed the Databricks preset only for a user with no personal templates
    // AND no org-wide (global) template to fall back on — once an admin
    // publishes a global design system, new users start from that instead
    if (!r.rows.length) {
      const ins = await c.query(
        `INSERT INTO deck_templates
           (user_email, name, primary_color, secondary_color, accent_color, background_color, heading_font, body_font, style_notes, is_selected)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true) RETURNING id`,
        [
          userEmail,
          DATABRICKS_PRESET.name,
          DATABRICKS_PRESET.primaryColor,
          DATABRICKS_PRESET.secondaryColor,
          DATABRICKS_PRESET.accentColor,
          DATABRICKS_PRESET.backgroundColor,
          DATABRICKS_PRESET.headingFont,
          DATABRICKS_PRESET.bodyFont,
          DATABRICKS_PRESET.styleNotes,
        ]
      )
      await c.query(
        `INSERT INTO user_template_selection (user_email, template_id) VALUES ($1, $2)
         ON CONFLICT (user_email) DO NOTHING`,
        [userEmail, ins.rows[0].id]
      )
      r = await c.query(list, [userEmail])
    }
    const rows = r.rows.map(rowToTemplate) as Template[]
    rows.forEach((t, i) => { t.isOwner = r.rows[i].user_email === userEmail })
    // the admin default only counts while it still points at a visible GLOBAL row: deleted or made personal, it is ignored
    const stored = (await c.query(`SELECT value FROM app_settings WHERE key = $1`, [DEFAULT_DECK_TEMPLATE_KEY])).rows[0]?.value
    const defaultId = typeof stored === 'string' || typeof stored === 'number' ? String(stored) : ''
    for (const t of rows) t.isDefault = !!defaultId && t.scope === 'global' && String(t.id) === defaultId
    // no selection row (fresh user with globals only, or their selection cascaded away with a deleted template) → the
    // admin default; with none, the first visible acts as selected. An explicit selection always wins (it is a row above).
    if (rows.length && !rows.some((t) => t.isSelected)) {
      const at = Math.max(0, rows.findIndex((t) => t.isDefault))
      rows[at] = { ...(rows[at] as Template), isSelected: true }
    }
    return rows
  })
}

// Every consumer of the *selected* template (generation prompt, PPTX export,
// the /selected render endpoint) only resolves icon/image/illustration assets,
// so this always takes the render cut — the full asset library stays behind
// the list/detail endpoints for the Settings grid.
// The selected template is read on the hot path of EVERY chat turn, but its
// heavy render-cut payload (preview_slides/palette/font_assets/mined_style/
// cover plate — can be MBs of jsonb) changes only when the user edits/selects/
// deletes a template. So memoize it per user with a short TTL and invalidate
// explicitly on writes. TTL is a backstop for cross-process edits (this app can
// run multiple replicas); the explicit bump covers same-process edits instantly.
const SELECTED_TEMPLATE_TTL_MS = 60 * 1000
const selectedTemplateCache = new Map<Ident, { ts: number; template: Template | null }>() // email -> { ts, template }

// Bumped by every template write (create/update/select/delete/scope) so the
// next hot-path read re-fetches instead of serving a stale bundle.
export function invalidateSelectedTemplate(userEmail?: Ident): void {
  if (userEmail) selectedTemplateCache.delete(userEmail)
  else selectedTemplateCache.clear()
}

function withDsStylesheet(t: Template): Template {
  const { dsStyleCards, ...rest } = t
  const out = attachDsStylesheet({ ...rest, dsCards: dsStyleCards || rest.dsCards })
  return { ...rest, dsCss: out.dsCss, dsCssHash: out.dsCssHash }
}

export async function getSelectedDeckTemplate(userEmail: Ident, userToken: Ident) {
  const hit = selectedTemplateCache.get(userEmail)
  if (hit && Date.now() - hit.ts < SELECTED_TEMPLATE_TTL_MS) return hit.template
  const templates = await listDeckTemplates(userEmail, userToken, { renderAssets: true })
  const picked = templates.find((t) => t.isSelected) || templates[0] || null
  // the DS's own slide CSS rides on the render bundle (memoized per design system); the style blocks it came from do not
  const template = picked ? withDsStylesheet(picked) : null
  selectedTemplateCache.set(userEmail, { ts: Date.now(), template })
  return template
}

export async function createDeckTemplate(userEmail: Ident, userToken: Ident, tpl: TemplateInput) {
  invalidateSelectedTemplate()
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const existing = await c.query(`SELECT COUNT(*)::int AS n FROM deck_templates WHERE user_email = $1`, [
      userEmail,
    ])
    const isFirst = existing.rows[0].n === 0 // first PERSONAL template
    const r = await c.query(
      `INSERT INTO deck_templates
         (user_email, name, primary_color, secondary_color, accent_color, background_color, heading_font, body_font, logo_data_url, style_notes, icon_assets, preview_slides, cover_plate_data_url, mined_style, logo_light_data_url, readme, brand_rules, palette, font_assets, ds_cards, is_selected)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21) RETURNING *`,
      [
        userEmail,
        tpl.name || null,
        tpl.primaryColor || null,
        tpl.secondaryColor || null,
        tpl.accentColor || null,
        tpl.backgroundColor || null,
        tpl.headingFont || null,
        tpl.bodyFont || null,
        tpl.logoDataUrl || null,
        tpl.styleNotes || null,
        JSON.stringify(tpl.iconAssets || []),
        JSON.stringify(tpl.previewSlides || []),
        tpl.coverPlateDataUrl || null,
        tpl.minedStyle ? JSON.stringify(tpl.minedStyle) : null,
        tpl.logoLightDataUrl || null,
        tpl.readme || null,
        tpl.brandRules || null,
        JSON.stringify(tpl.palette || []),
        JSON.stringify(tpl.fontAssets || []),
        JSON.stringify(tpl.dsCards || []),
        isFirst,
      ]
    )
    // becomes the selection only when the user hasn't selected anything yet
    // (e.g. they may already be using a global template)
    const sel = await c.query(
      `INSERT INTO user_template_selection (user_email, template_id) VALUES ($1, $2)
       ON CONFLICT (user_email) DO NOTHING RETURNING template_id`,
      [userEmail, r.rows[0].id]
    )
    return rowToTemplate({ ...r.rows[0], selected_by_user: sel.rows.length > 0 })
  })
}

// Bundle-heavy columns (readme/palette/font_assets/ds_cards/logo_light) are
// only rewritten when the caller actually sends them — the Settings form
// edits identity fields off a SUMMARY row (see templateSummary) and must not
// blank out payloads it never loaded.
export async function updateDeckTemplate(userEmail: Ident, userToken: Ident, id: Id, tpl: TemplateInput, isAdmin = false) {
  // a global edit affects every user's hot-path read, so clear the whole cache
  invalidateSelectedTemplate()
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `UPDATE deck_templates SET
         name = $1, primary_color = $2, secondary_color = $3, accent_color = $4, background_color = $5,
         heading_font = $6, body_font = $7, logo_data_url = $8, style_notes = $9,
         -- replacing the main logo in the form drops the curated marks: the file the user just chose is the new truth
         logo_marks = CASE WHEN logo_data_url IS DISTINCT FROM $8::text THEN NULL ELSE logo_marks END,
         icon_assets = $10, preview_slides = $11, cover_plate_data_url = $12, mined_style = $13,
         logo_light_data_url = COALESCE($14, logo_light_data_url),
         readme = COALESCE($15, readme),
         brand_rules = COALESCE($16, brand_rules),
         palette = COALESCE($17, palette),
         font_assets = COALESCE($18, font_assets),
         ds_cards = COALESCE($19, ds_cards),
         updated_at = NOW()
       WHERE id = $20 AND (user_email = $21 OR (scope = 'global' AND $22)) RETURNING id, scope`,
      [
        tpl.name || null,
        tpl.primaryColor || null,
        tpl.secondaryColor || null,
        tpl.accentColor || null,
        tpl.backgroundColor || null,
        tpl.headingFont || null,
        tpl.bodyFont || null,
        tpl.logoDataUrl || null,
        tpl.styleNotes || null,
        JSON.stringify(tpl.iconAssets || []),
        JSON.stringify(tpl.previewSlides || []),
        tpl.coverPlateDataUrl || null,
        tpl.minedStyle ? JSON.stringify(tpl.minedStyle) : null,
        tpl.logoLightDataUrl !== undefined ? tpl.logoLightDataUrl || '' : null,
        tpl.readme !== undefined ? tpl.readme || '' : null,
        tpl.brandRules !== undefined ? tpl.brandRules || '' : null,
        tpl.palette !== undefined ? JSON.stringify(tpl.palette || []) : null,
        tpl.fontAssets !== undefined ? JSON.stringify(tpl.fontAssets || []) : null,
        tpl.dsCards !== undefined ? JSON.stringify(tpl.dsCards || []) : null,
        id,
        userEmail,
        isAdmin,
      ]
    )
    // an edit of an org-wide (global) template is an admin action: audited in this transaction
    if (r.rows[0]?.scope === 'global' && isAdmin === true) {
      await recordAdminAction(c, userEmail, { action: 'template.update', target: `deck_template:${id}`, details: { name: tpl.name || null } })
    }
    return r.rows.length > 0
  }, { admin: isAdmin === true })
}

// Marks which of a design system's uploaded assets are brand logos (and which variant). Only the owner, or a global admin
// on a global row, may change them (the same WHERE as updateDeckTemplate; RLS backs it). The data URL is copied from the
// stored asset on the server, so a client can never inject art that was not uploaded. The older logo columns are kept in
// step so every legacy reader keeps working. Returns false when the caller may not edit the row; throws on an unknown asset.
export async function setDeckTemplateLogoMarks(userEmail: Ident, userToken: Ident, id: Id, marks: LogoMarkInput[], isAdmin = false) {
  invalidateSelectedTemplate()
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const cur = await c.query(
      `SELECT scope, icon_assets, logo_data_url, logo_light_data_url FROM deck_templates
        WHERE id = $1 AND (user_email = $2 OR (scope = 'global' AND $3)) FOR UPDATE`,
      [id, userEmail, isAdmin]
    )
    if (!cur.rows.length) return false
    const row = cur.rows[0]
    // the importer's guesses stay selectable as the initial suggestion, under their legacy ids
    const urlById = new Map<string, string>()
    if (row.logo_data_url) urlById.set('logo', row.logo_data_url)
    if (row.logo_light_data_url) urlById.set('logo-light', row.logo_light_data_url)
    for (const a of row.icon_assets || []) if (a?.id != null && typeof a.dataUrl === 'string') urlById.set(String(a.id), a.dataUrl)
    // a guessed logo (`logo` / `logo-light`) is the same bytes as an uploaded asset: keep that asset's id so the logo list
    // and the asset tiles share one identity
    const uploadedByBytes = new Map<string, string>()
    for (const a of row.icon_assets || []) if (a?.id != null && typeof a.dataUrl === 'string' && !uploadedByBytes.has(a.dataUrl)) uploadedByBytes.set(a.dataUrl, String(a.id))
    const resolved: LogoMark[] = marks.map((m) => {
      const dataUrl = urlById.get(m.assetId)
      if (!dataUrl) throw Object.assign(new Error(`ativo desconhecido: ${m.assetId}`), { status: 400 })
      const assetId = (m.assetId === 'logo' || m.assetId === 'logo-light') && uploadedByBytes.get(dataUrl) || m.assetId
      return { id: `logo:${assetId}`, assetId, variant: m.variant, label: m.label, dataUrl }
    })
    const legacy = legacyLogosFromMarks(resolved)
    await c.query(
      `UPDATE deck_templates SET logo_marks = $1, logo_data_url = $2, logo_light_data_url = $3, updated_at = NOW() WHERE id = $4`,
      [JSON.stringify(resolved), legacy.logoDataUrl || null, legacy.logoLightDataUrl || null, id]
    )
    if (row.scope === 'global' && isAdmin === true) {
      await recordAdminAction(c, userEmail, { action: 'template.update', target: `deck_template:${id}`, details: { logoMarks: resolved.length } })
    }
    return true
  }, { admin: isAdmin === true })
}

export async function getDeckTemplate(userEmail: Ident, userToken: Ident, id: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `${TEMPLATE_SELECT} WHERE t.id = $2 AND (t.user_email = $1 OR t.scope = 'global')`,
      [userEmail, id]
    )
    return r.rows.length ? rowToTemplate(r.rows[0]) : null
  })
}

export async function selectDeckTemplate(userEmail: Ident, userToken: Ident, id: Id) {
  invalidateSelectedTemplate(userEmail)
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const visible = await c.query(
      `SELECT 1 FROM deck_templates WHERE id = $1 AND (user_email = $2 OR scope = 'global')`,
      [id, userEmail]
    )
    if (!visible.rows.length) return false
    await c.query(
      `INSERT INTO user_template_selection (user_email, template_id) VALUES ($1, $2)
       ON CONFLICT (user_email) DO UPDATE SET template_id = EXCLUDED.template_id, updated_at = NOW()`,
      [userEmail, id]
    )
    return true
  })
}

// admins may edit/delete global rows; everyone else only their own — the
// route computes isAdmin (authz.js) and the SQL mirrors it so a route bug
// can never silently cross-write another user's template
export async function deleteDeckTemplate(userEmail: Ident, userToken: Ident, id: Id, isAdmin = false) {
  invalidateSelectedTemplate()
  return withTx(userEmail, userToken, async (c: DbClient) => {
    // who may delete: the owner, or an admin on a global row (the same WHERE as the DELETE; looked at without a lock)
    const vis = await c.query(`SELECT scope FROM deck_templates WHERE id = $1 AND (user_email = $2 OR (scope = 'global' AND $3))`, [id, userEmail, isAdmin])
    if (!vis.rows.length) return false
    const global = vis.rows[0].scope === 'global'
    // the default setting and its audit rows are admin-written: raise the flag for the setting work only, for an owner too
    // (every successful deletion of the default design system clears and audits it, whoever deletes), then put it back
    const flag = (on: boolean) => c.query(`SELECT set_config('app.is_admin', $1, true)`, [on ? 'on' : 'off'])
    if (global) {
      await flag(true)
      await clearDefaultFor(c, userEmail, id) // setting first, then the row: the one lock order
      await flag(isAdmin === true)
    }
    const r = await c.query(
      `DELETE FROM deck_templates
       WHERE id = $1 AND (user_email = $2 OR (scope = 'global' AND $3)) RETURNING id, scope, name`,
      [id, userEmail, isAdmin]
    )
    if (r.rows[0]?.scope === 'global') {
      await flag(true)
      await recordAdminAction(c, userEmail, { action: 'template.delete', target: `deck_template:${id}`, details: { name: r.rows[0].name || null } })
      await dropDefaultIfIs(c, userEmail, id) // an assignment that committed between the two statements
      await flag(isAdmin === true)
    }
    return r.rows.length > 0
  }, { admin: isAdmin === true })
}

export async function setDeckTemplateScope(userEmail: Ident, userToken: Ident, id: Id, scope: string, { admin = false }: { admin?: boolean } = {}) {
  invalidateSelectedTemplate()
  return withTx(userEmail, userToken, async (c: DbClient) => {
    // The default is cleared before AND after the update, setting lock first (the one lock order, see dropDefaultIfIs): before,
    // so this transaction waits for an in-flight assignment; after, because one that committed while the row update waited for
    // its share lock is only visible to a later statement. Never leaves a stale default behind.
    if (scope !== 'global') await clearDefaultFor(c, userEmail, id)
    // demoting a global row hands ownership to the acting admin so it doesn't
    // become an orphan visible to nobody
    const r = await c.query(
      `UPDATE deck_templates
       SET scope = $1, user_email = CASE WHEN $1 = 'user' THEN $2 ELSE user_email END, updated_at = NOW()
       WHERE id = $3 AND (user_email = $2 OR scope = 'global') RETURNING id`,
      [scope, userEmail, id]
    )
    if (r.rows.length) await recordAdminAction(c, userEmail, { action: 'template.scope', target: `deck_template:${id}`, details: { scope } })
    if (r.rows.length && scope !== 'global') await dropDefaultIfIs(c, userEmail, id)
    return r.rows.length > 0
  }, { admin })
}

// Admin: the global design system users with no selection of their own start on. `null` clears it. Only a global row can be the
// default (false otherwise). Written with its audit row in one transaction.
class DefaultNoLongerGlobal extends Error {}

export async function setDefaultDeckTemplate(userEmail: Ident, userToken: Ident, id: Id | null): Promise<boolean> {
  invalidateSelectedTemplate()
  return withTx(userEmail, userToken, async (c: DbClient) => {
    if (id === null) {
      await c.query(`DELETE FROM app_settings WHERE key = $1`, [DEFAULT_DECK_TEMPLATE_KEY])
      await recordAdminAction(c, userEmail, { action: 'template.default', target: 'app_settings', details: { id: null } })
      return true
    }
    if (!/^\d{1,18}$/.test(String(id))) return false
    const ok = await c.query(`SELECT 1 FROM deck_templates WHERE id = $1 AND scope = 'global'`, [String(id)])
    if (!ok.rows.length) return false
    await c.query(
      `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ($1, to_jsonb($2::text), $3, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_hash = EXCLUDED.updated_by_hash, updated_at = NOW()`,
      [DEFAULT_DECK_TEMPLATE_KEY, String(id), actorHash(userEmail)]
    )
    // Serialize with a concurrent demotion / deletion of the same row: take a share lock on it AFTER the write (same lock order
    // as the demotion: the setting first, then the row). If the row stopped being global meanwhile, the write rolls back; if a
    // demotion has not committed yet it waits for this transaction and then clears what it finds. Either way a demoted design
    // system never keeps (or regains) the default.
    const still = await c.query(`SELECT 1 FROM deck_templates WHERE id = $1 AND scope = 'global' FOR SHARE`, [String(id)])
    if (!still.rows.length) throw new DefaultNoLongerGlobal()
    await recordAdminAction(c, userEmail, { action: 'template.default', target: `deck_template:${id}`, details: {} })
    return true
  }, { admin: true }).catch((e: unknown) => {
    if (e instanceof DefaultNoLongerGlobal) return false
    throw e
  })
}

// ---- app admins (authz.js resolves owner/groups on top of these rows) -------

export async function listAppAdmins(userEmail: Ident, userToken: Ident): Promise<{ principal: string; kind: 'user' | 'group'; addedBy: string | null; createdAt: unknown }[]> {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`SELECT principal, kind, added_by, created_at FROM app_admins ORDER BY created_at ASC`)
    return r.rows.map((x: Row) => ({
      principal: x.principal,
      kind: x.kind === 'group' ? 'group' : 'user',
      addedBy: x.added_by,
      createdAt: x.created_at,
    }))
  })
}

export async function addAppAdmin(userEmail: Ident, userToken: Ident, principal: string, kind: string, { admin = false }: { admin?: boolean } = {}) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `INSERT INTO app_admins (principal, kind, added_by) VALUES ($1, $2, $3)
       ON CONFLICT (principal) DO UPDATE SET kind = EXCLUDED.kind`,
      [principal, kind, userEmail]
    )
    await recordAdminAction(c, userEmail, { action: 'admins.add', target: principalTarget(principal, kind), details: { kind } })
  }, { admin })
}

export async function removeAppAdmin(userEmail: Ident, userToken: Ident, principal: string, { admin = false }: { admin?: boolean } = {}) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`DELETE FROM app_admins WHERE principal = $1 RETURNING kind`, [principal])
    if (r.rows.length) {
      const kind = r.rows[0].kind === 'group' ? 'group' : 'user'
      await recordAdminAction(c, userEmail, { action: 'admins.remove', target: principalTarget(principal, kind), details: { kind } })
    }
  }, { admin })
}

// ---- admin-curated model catalog overrides ------------------------------
export async function listModelOverrides(userEmail: Ident, userToken: Ident) {
  return withTx(userEmail, userToken, (c: DbClient) => readModelOverrides(c))
}

async function readModelOverrides(c: DbClient) {
  {
    const r = await c.query(
      `SELECT endpoint_id, enabled, display_name, blurb, sort_order, price_in, price_out, removed, updated_by, updated_at
         FROM model_catalog_overrides`
    )
    const map: Record<string, any> = {}
    for (const x of r.rows) {
      map[x.endpoint_id] = {
        endpointId: x.endpoint_id,
        enabled: !!x.enabled,
        displayName: x.display_name || '',
        blurb: x.blurb || '',
        sortOrder: x.sort_order,
        priceIn: x.price_in,
        priceOut: x.price_out,
        removed: !!x.removed,
        updatedBy: x.updated_by || '',
        updatedAt: x.updated_at,
      }
    }
    return map
  }
}

// The "the org keeps a chat model" guard shared by EVERY catalog mutation that can reduce the offered chat models (remove, hide, and
// a PUT that switches a model off). It takes a transaction-scoped advisory lock that serializes those mutations, re-reads the
// catalog under the lock (so it sees whatever a concurrent one just committed), applies the proposed change and refuses with code
// 'last_model' when that would take the offered chat models from some to none. A catalog that already offers none is not made
// worse, so it is not blocked (an admin can still tidy it).
async function guardLastModel(
  c: DbClient,
  endpointId: string,
  change: (after: Record<string, any>) => void,
  remainsOffered: (catalog: Record<string, any>) => boolean
) {
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [MODEL_CATALOG_REMOVE_LOCK_NAME])
  const before = await readModelOverrides(c)
  const after = { ...before }
  change(after)
  if (remainsOffered(before) && !remainsOffered(after)) throw Object.assign(new Error('last_model'), { code: 'last_model' })
}

// `remainsOffered` (optional) is the guard above; the route passes it only for a PUT with enabled:false on a chat model.
export async function upsertModelOverride(
  userEmail: Ident,
  userToken: Ident,
  endpointId: string,
  {
    enabled,
    displayName,
    blurb,
    sortOrder,
    priceIn,
    priceOut,
    remainsOffered,
  }: { enabled?: unknown; displayName?: string | null; blurb?: string | null; sortOrder?: number | null; priceIn?: number | null; priceOut?: number | null; remainsOffered?: (catalog: Record<string, any>) => boolean },
  { admin = false }: { admin?: boolean } = {}
) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    if (remainsOffered) {
      await guardLastModel(c, endpointId, (after) => { after[endpointId] = { ...after[endpointId], endpointId, enabled: !!enabled, removed: false } }, remainsOffered)
    }
    await c.query(
      `INSERT INTO model_catalog_overrides (endpoint_id, enabled, display_name, blurb, sort_order, price_in, price_out, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
       ON CONFLICT (endpoint_id) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         display_name = EXCLUDED.display_name,
         blurb = EXCLUDED.blurb,
         sort_order = EXCLUDED.sort_order,
         price_in = EXCLUDED.price_in,
         price_out = EXCLUDED.price_out,
         removed = false,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()`,
      [endpointId, !!enabled, displayName || null, blurb || null, sortOrder ?? null, priceIn ?? null, priceOut ?? null, userEmail]
    )
    await recordAdminAction(c, userEmail, {
      action: 'model_endpoints.upsert',
      target: endpointId,
      details: { enabled: !!enabled, sortOrder: sortOrder ?? null, priceIn: priceIn ?? null, priceOut: priceOut ?? null },
    })
  }, { admin })
}

// Removes a model from the catalog (admin only). A custom model (`hide: false`) loses its override row; a curated one
// (`hide: true`) cannot be deleted, so it is kept as a hidden row (removed = true, enabled = false) that the catalog skips until
// restoreModelOverride. Hiding is an upsert, so the table's admin-only policy refuses a non-admin with 42501 either way.
//
// `remainsOffered` is the "the org keeps a chat model" guard. It runs INSIDE the transaction, after a transaction-scoped advisory
// lock (shared with a PUT that disables a model, see guardLastModel) that serializes them, on the catalog as it is under that lock (with this removal applied): two admins removing the
// last two models at once cannot both pass it, the second one sees the first one's commit and is refused with code 'last_model'.
export async function removeModelOverride(
  userEmail: Ident,
  userToken: Ident,
  endpointId: string,
  { hide, remainsOffered }: { hide: boolean; remainsOffered?: (after: Record<string, any>) => boolean },
  { admin = false }: { admin?: boolean } = {}
) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    if (remainsOffered) {
      await guardLastModel(c, endpointId, (after) => {
        if (hide) after[endpointId] = { ...after[endpointId], endpointId, enabled: false, removed: true }
        else delete after[endpointId]
      }, remainsOffered)
    }
    if (hide) {
      await c.query(
        `INSERT INTO model_catalog_overrides (endpoint_id, enabled, removed, updated_by, updated_at)
           VALUES ($1, FALSE, TRUE, $2, NOW())
         ON CONFLICT (endpoint_id) DO UPDATE SET enabled = FALSE, removed = TRUE, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [endpointId, userEmail]
      )
    } else {
      await c.query(`DELETE FROM model_catalog_overrides WHERE endpoint_id = $1`, [endpointId])
    }
    await recordAdminAction(c, userEmail, { action: 'model_endpoints.remove', target: endpointId, details: { hide } })
  }, { admin })
}

// Brings a hidden curated model back to the catalog (not enabled: adding it again is the admin's call).
export async function restoreModelOverride(userEmail: Ident, userToken: Ident, endpointId: string, { admin = false }: { admin?: boolean } = {}) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `INSERT INTO model_catalog_overrides (endpoint_id, enabled, removed, updated_by, updated_at)
         VALUES ($1, FALSE, FALSE, $2, NOW())
       ON CONFLICT (endpoint_id) DO UPDATE SET removed = FALSE, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [endpointId, userEmail]
    )
    await recordAdminAction(c, userEmail, { action: 'model_endpoints.restore', target: endpointId, details: {} })
  }, { admin })
}

// Reorders enabled models: assigns sequential sort_order from the given ordered
// list of endpoint ids (index 0 → lowest sort_order → first in the picker → the
// default model for new chats). Only touches sort_order — enabled/prices/names
// are untouched. Rows are UPSERTed so an id without a prior override still gets
// ordered. Runs in a single transaction (withTx) so the ordering is atomic.
export async function reorderModelOverrides(userEmail: Ident, userToken: Ident, orderedIds: string[], { admin = false }: { admin?: boolean } = {}) {
  await withTx(
    userEmail,
    userToken,
    async (c: DbClient) => {
      for (let i = 0; i < orderedIds.length; i++) {
        await c.query(
          `INSERT INTO model_catalog_overrides (endpoint_id, enabled, sort_order, updated_by, updated_at)
             VALUES ($1, TRUE, $2, $3, NOW())
           ON CONFLICT (endpoint_id) DO UPDATE SET
             sort_order = EXCLUDED.sort_order,
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW()`,
          [orderedIds[i], i, userEmail]
        )
      }
      await recordAdminAction(c, userEmail, { action: 'model_endpoints.reorder', target: null, details: { order: orderedIds.slice(0, 50) } })
    },
    { admin }
  )
}

// Seed the catalog from the static MODELS list the FIRST time an admin opens
// the models tab and no overrides exist yet — so switching /api/models to
// "enabled only" never leaves the org with zero models. Idempotent: only
// inserts rows that don't exist.
export async function seedModelOverridesIfEmpty(userEmail: Ident, userToken: Ident, seedRows: { id: string; label?: string | null; blurb?: string | null; defaultOn?: boolean }[], { admin = false }: { admin?: boolean } = {}) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const existing = await c.query(`SELECT COUNT(*)::int AS n FROM model_catalog_overrides`)
    if (existing.rows[0].n > 0) return false
    for (let i = 0; i < seedRows.length; i++) {
      const s = seedRows[i] as (typeof seedRows)[number]
      // the default catalog enables the curated current generation; a curated
      // model flagged defaultOn:false (the previous generation) is NOT enabled
      // here but stays one click away in "Add model" (prices already known → no
      // cost prompt). Prices are NOT copied into the override: NULL means
      // "follow the curated price", so a later fix to MODELS reaches this org.
      const enabled = s.defaultOn !== false
      await c.query(
        `INSERT INTO model_catalog_overrides (endpoint_id, enabled, display_name, blurb, sort_order, price_in, price_out, updated_by)
           VALUES ($1, $2, $3, $4, $5, NULL, NULL, $6)
         ON CONFLICT (endpoint_id) DO NOTHING`,
        [s.id, enabled, s.label || null, s.blurb || null, i, userEmail]
      )
    }
    await recordAdminAction(c, userEmail, { action: 'model_endpoints.seed', target: null, details: { count: seedRows.length } })
    return true
  }, { admin })
}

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

// Clears the override price of the given endpoints (→ follow the curated
// price). Used once per process to undo prices the pre-1.4 seed froze into the
// catalog (see staleSeededPriceIds in serving.js). Idempotent.
export async function clearModelOverridePrices(userEmail: Ident, userToken: Ident, endpointIds: string[] | null | undefined, { admin = false }: { admin?: boolean } = {}) {
  if (!endpointIds?.length) return 0
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `UPDATE model_catalog_overrides SET price_in = NULL, price_out = NULL
        WHERE endpoint_id = ANY($1::text[]) AND (price_in IS NOT NULL OR price_out IS NOT NULL)`,
      [endpointIds]
    )
    if ((r.rowCount as number) > 0) {
      await recordAdminAction(c, userEmail, { action: 'model_endpoints.clear_prices', target: null, details: { endpoints: endpointIds.slice(0, 50), rows: r.rowCount } })
    }
    return r.rowCount
  }, { admin })
}

// ---- per-user adopted external MCP connections --------------------------
export async function listUserMcpConnections(userEmail: Ident, userToken: Ident) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT connection_name, comment, status, last_checked_at, created_at
         FROM user_mcp_connections WHERE user_email = $1 ORDER BY created_at ASC`,
      [userEmail]
    )
    return r.rows.map((x: Row) => ({
      connectionName: x.connection_name,
      comment: x.comment || '',
      status: x.status || 'unknown',
      lastCheckedAt: x.last_checked_at,
      createdAt: x.created_at,
    }))
  })
}

export async function adoptUserMcpConnection(userEmail: Ident, userToken: Ident, connectionName: string, comment?: string | null, status?: string | null) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `INSERT INTO user_mcp_connections (user_email, connection_name, comment, status, last_checked_at)
         VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (user_email, connection_name) DO UPDATE SET
         comment = EXCLUDED.comment,
         status = EXCLUDED.status,
         last_checked_at = NOW()`,
      [userEmail, connectionName, comment || null, status || 'unknown']
    )
  })
}

export async function setUserMcpStatus(userEmail: string, userToken: string, connectionName: string, status: string) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `UPDATE user_mcp_connections SET status = $3, last_checked_at = NOW()
         WHERE user_email = $1 AND connection_name = $2`,
      [userEmail, connectionName, status]
    )
  })
}

export async function forgetUserMcpConnection(userEmail: Ident, userToken: Ident, connectionName: string) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(`DELETE FROM user_mcp_connections WHERE user_email = $1 AND connection_name = $2`, [
      userEmail,
      connectionName,
    ])
  })
}

// ---- authored skills ----------------------------------------------------
function shapeSkill(x: Row) {
  return {
    id: String(x.id),
    scope: x.scope,
    ownerEmail: x.owner_email || null,
    name: x.name,
    title: x.title,
    description: x.description,
    body: x.body,
    triggers: Array.isArray(x.triggers) ? x.triggers : [],
    embedding: x.embedding || null,
    source: x.source || 'write',
    enabled: !!x.enabled,
    createdBy: x.created_by || '',
    updatedAt: x.updated_at,
  }
}

// Every skill this user can see: all global skills ∪ their own. `includeBody`
// false trims the (large) body/embedding for list views; the router needs
// them, the settings list doesn't.
export async function listSkills(userEmail: Ident, userToken: Ident, { includeBody = true } = {}) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const cols = includeBody
      ? `id, scope, owner_email, name, title, description, body, triggers, embedding, source, enabled, created_by, updated_at`
      : `id, scope, owner_email, name, title, description, '' AS body, triggers, NULL AS embedding, source, enabled, created_by, updated_at`
    const r = await c.query(
      `SELECT ${cols} FROM skills
        WHERE scope = 'global' OR (scope = 'user' AND owner_email = $1)
        ORDER BY scope DESC, updated_at DESC`,
      [userEmail]
    )
    return r.rows.map(shapeSkill)
  })
}

export async function getSkill(userEmail: Ident, userToken: Ident, id: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT id, scope, owner_email, name, title, description, body, triggers, embedding, source, enabled, created_by, updated_at
         FROM skills WHERE id = $1 AND (scope = 'global' OR (scope = 'user' AND owner_email = $2))`,
      [id, userEmail]
    )
    return r.rows.length ? shapeSkill(r.rows[0]) : null
  })
}

// Insert or update a skill. `scope` decides ownership: 'global' rows have a
// NULL owner (the caller must be admin — enforced at the route); 'user' rows
// belong to the caller. Returns the row's id.
export async function upsertSkill(
  userEmail: Ident,
  userToken: Ident,
  {
    id,
    scope,
    name,
    title,
    description,
    body,
    triggers,
    source,
    enabled,
  }: { id?: Id | null; scope?: string; name: string; title: string; description: string; body: string; triggers?: unknown; source?: string; enabled?: boolean },
  { admin = false }: { admin?: boolean } = {}
) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const owner = scope === 'global' ? null : userEmail
    const trig = JSON.stringify(Array.isArray(triggers) ? triggers : [])
    if (id) {
      // update in place, but only a row the caller may touch (own user row, or
      // any global row when this is a global-scoped call from an admin route)
      const r = await c.query(
        `UPDATE skills SET name=$3, title=$4, description=$5, body=$6, triggers=$7::jsonb,
           enabled=$8, embedding=NULL, updated_at=NOW()
         WHERE id=$1 AND (
           (scope='user' AND owner_email=$2) OR (scope='global' AND $9='global')
         )
         RETURNING id`,
        [id, userEmail, name, title, description, body, trig, enabled !== false, scope]
      )
      if (r.rows[0] && scope === 'global') {
        await recordAdminAction(c, userEmail, { action: 'skill.upsert', target: `skill:${r.rows[0].id}`, details: { name, enabled: enabled !== false } })
      }
      return r.rows[0] ? String(r.rows[0].id) : null
    }
    const r = await c.query(
      `INSERT INTO skills (scope, owner_email, name, title, description, body, triggers, source, enabled, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10) RETURNING id`,
      [scope || 'user', owner, name, title, description, body, trig, source || 'write', enabled !== false, userEmail]
    )
    if (scope === 'global') {
      await recordAdminAction(c, userEmail, { action: 'skill.upsert', target: `skill:${r.rows[0].id}`, details: { name, enabled: enabled !== false, created: true } })
    }
    return String(r.rows[0].id)
  }, { admin })
}

export async function setSkillEmbedding(userEmail: Ident, userToken: Ident, id: Id, vec: unknown, { admin = false }: { admin?: boolean } = {}) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await setOwnedSkillEmbedding(c, userEmail, id, vec)
  }, { admin })
}

export async function deleteSkill(userEmail: Ident, userToken: Ident, id: Id, { allowGlobal = false } = {}) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `DELETE FROM skills
         WHERE id = $1 AND ((scope='user' AND owner_email=$2) OR (scope='global' AND $3))
       RETURNING id, scope, name`,
      [id, userEmail, allowGlobal]
    )
    if (r.rows[0]?.scope === 'global') {
      await recordAdminAction(c, userEmail, { action: 'skill.delete', target: `skill:${id}`, details: { name: r.rows[0].name } })
    }
    return r.rows.length > 0
  }, { admin: allowGlobal === true })
}

// Decks are drawn by the model as a structured `deck` prism-block (see
// blocks.js) and persisted here so the Deck Studio can reload/edit/export
// them independent of the chat message's own stored content.
// Artifact inserts only materialize under a session the caller owns (same rule
// as addMessage): a guessed session id yields 404, never a row in someone else's thread.
export async function createDeck(userEmail: Ident, userToken: Ident, sessionId: Id, title: unknown, slides: unknown, meta?: unknown) {
  return withTx(userEmail, userToken, (c: DbClient) => insertOwnedDeck(c, userEmail, sessionId, title, slides, meta))
}

// Read access to an artifact (N1b, SH7): the two-branch SQL of server/artifactAccess.ts. The session
// branch: her own personal chat (whoever created the artifact in it), a project chat she belongs to, a
// chat shared with her LIVE. The artifact branch: the artifact itself is shared with her LIVE, with no
// join to chat_sessions (an artifact-only recipient cannot read the chat row).
// `read_only` is true when she may read but not write it: another member's artifact in a project chat,
// or a live share at view. The routes answer a read-only caller with 403 artifact_read_only before any write.
const readOnlyOf = (alias: string, kind: ArtifactKind) => `NOT ${artifactWriteSql(alias, '$2', kind)}`
/** 1 when the artifact is shared LIVE with somebody (any valid live share of its chat or of itself): a save then needs its base revision. */
const liveSharedOf = (alias: string, kind: ArtifactKind) => liveSharedArtifactSql(alias, kind)

export async function getDeck(userEmail: Ident, userToken: Ident, deckId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`SELECT d.id, d.session_id, d.title, d.slides, d.meta, d.revision, d.user_email, ${readOnlyOf('d', 'deck')} AS read_only,
           ${liveSharedOf('d', 'deck')} AS live_shared,
           EXISTS (SELECT 1 FROM chat_sessions vs WHERE vs.id = d.session_id) AS chat_visible
         FROM chat_decks d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', 'deck')}`, [
      deckId,
      userEmail,
    ])
    if (!r.rows.length) return null
    const x = r.rows[0]
    // sessionId lets an editor pull the originating conversation for grounding (only when she can read that chat: an artifact-only
    // recipient gets none); kept off the enumerable spread so it never leaks into the persisted meta.
    return { id: String(x.id), sessionId: x.session_id != null && x.chat_visible === true ? String(x.session_id) : null, title: x.title, slides: x.slides || [], ...(x.meta || {}), revision: Number(x.revision), read_only: x.read_only === true, live_shared: x.live_shared === true }
  })
}

// A studio save is activity on the artifact's conversation (W2-5 retention).
// The session row is refreshed FIRST, then the artifact: the same lock order as
// the retention sweep (session row, then its children by cascade). So an edit
// that commits while the sweep waits has already moved the session's
// updated_at, which the sweep's DELETE re-checks on the row it deletes; and a
// sweep that got the session first deletes it before the edit writes anything
// (the edit then matches no row). Without it, the sweep could wait on the
// artifact row in its cascade and delete the just-committed edit (QA W2-5 r2).
const KIND_OF_TABLE: Record<string, ArtifactKind> = { chat_decks: 'deck', chat_spreadsheets: 'spreadsheet', chat_documents: 'document', chat_images: 'image' }
function touchSessionOfArtifact(table: string): string {
  // the chat of an artifact the caller may WRITE, touched when she may also post to the chat (an artifact-only editor has no chat: nothing to touch)
  return `UPDATE chat_sessions SET updated_at = NOW()
           WHERE id = (SELECT a.session_id FROM ${table} a WHERE a.id = $1 AND ${artifactWriteSql('a', '$2', KIND_OF_TABLE[table] as ArtifactKind)}) AND ${sessionPostSql('chat_sessions', '$2')}`
}

/** A version-making write: vN+1, and a legacy row (version_no 0) goes 0 -> 2 (v1 `legacy` is sealed from what the row was, v2 is this write). */
const VERSION_BUMP_SQL = 'version_no = CASE WHEN version_no = 0 THEN 2 ELSE version_no + 1 END'
/** A manual write only matches an artifact no live lease holds: it never overwrites an AI edit in flight and never clears its lease. */
const NO_LIVE_LEASE_SQL = '(tweak_claim_until IS NULL OR tweak_claim_until <= now())'
/** What a client may name as the source of a committing save (the server never takes any other from a request). */
export type StudioSource = 'studio_save' | 'studio_ai'
export interface StudioWriteOpts {
  /** a save that makes a version (Save, Accept); absent = an autosave: the head changes, no version is written */
  commit?: boolean
  source?: StudioSource
  /** the visual-review outcome the holder's committing write records on the version it makes (only a claim-fenced write may carry it) */
  review?: 'passed' | 'fixed' | 'incomplete'
}
/** Who is writing, for the head trigger: the holder (its claim) or a manual save (none); and the source a committing write records. */
async function declareWrite(c: DbClient, claim: string | null, opts: StudioWriteOpts) {
  // an AI edit that writes IS the AI's version; a client may name only studio_save or studio_ai (anything else is studio_save)
  const source: StudioSource = claim != null || opts.source === 'studio_ai' ? 'studio_ai' : 'studio_save'
  await withLeaseWrite(c, claim != null ? { claim } : null, source)
  if (claim != null && opts.review) await c.query(`SELECT set_config('app.version_review', $1, true)`, [opts.review])
}

/**
 * The statements of updateDeckSlides, in order (exported for the retention race test).
 * The write bumps `revision` in the same UPDATE; with a `baseRevision` it only matches
 * that revision (N6), so a save from a stale copy matches no row. Without one (an old
 * client) it writes unconditionally and still bumps.
 *
 * The lease (versioning-v2): a write with a `claim` is the HOLDER's (an AI edit that wrote: fenced by its own token, it clears the lease and is a version,
 * `bump`); a write without one is a manual save and only matches a deck NO live lease holds (it never steals or clears someone's lease; the head trigger
 * refuses it too, 55006, as the backstop). `bump` makes the write a version (vN+1, a legacy row 0 -> 2); without it the save is an autosave: the head
 * changes and the trigger marks it a draft.
 */
export function deckEditStatements(
  deckId: Id,
  userEmail: Ident,
  title: unknown,
  slides: unknown,
  meta: unknown,
  baseRevision: number | null = null,
  claim: string | null = null,
  bump = false
): [string, unknown[]][] {
  const params: unknown[] = [title, JSON.stringify(slides), JSON.stringify(meta || {}), deckId, userEmail]
  if (baseRevision != null) params.push(baseRevision)
  // an AI edit's write is fenced by its own lease token (QA r2): once its lease lapsed and a
  // successor took the deck, the old holder matches no row and cannot clear the successor's claim
  if (claim != null) params.push(claim)
  const claimParam = claim != null ? '$' + params.length : null
  return [
    [touchSessionOfArtifact('chat_decks'), [deckId, userEmail]],
    [
      `UPDATE chat_decks SET title = $1, slides = $2, meta = $3, revision = revision + 1, updated_at = NOW(), updated_by = $5,
              tweak_claim = NULL, tweak_claim_until = NULL${bump ? ', ' + VERSION_BUMP_SQL : ''}
        WHERE id = $4 AND ${artifactWriteSql('chat_decks', '$5', 'deck')}${baseRevision != null ? ' AND revision = $6' : ''}${claimParam ? ' AND tweak_claim = ' + claimParam + '::uuid' : ' AND ' + NO_LIVE_LEASE_SQL}
        RETURNING revision`,
      params,
    ],
  ]
}

/**
 * Saves a deck. Returns { revision } (the new one) on success, or null when no row matched:
 * the deck is gone / not the caller's, or (with `baseRevision`) it moved on since the
 * caller read it. The route tells the two apart by reading the deck again.
 */
export async function updateDeckSlides(
  userEmail: Ident,
  userToken: Ident,
  deckId: Id,
  title: unknown,
  slides: unknown,
  meta: unknown,
  baseRevision: number | null = null,
  claim: string | null = null,
  opts: StudioWriteOpts = {}
) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    let last: { rows: Row[] } | undefined
    // who is writing, for the head trigger's lease lock: the claim-fenced AI edit is the holder; a manual save holds nothing and is refused under a lease
    await declareWrite(c, claim, opts)
    for (const [sql, params] of deckEditStatements(deckId, userEmail, title, slides, meta, baseRevision, claim, claim != null || opts.commit === true)) last = await c.query(sql, params)
    const done = (last as { rows: Row[] }).rows
    return done.length ? { revision: Number((done[0] as Row).revision) } : null
  })
}

/** How long an AI edit may hold a deck before the lease lapses on its own (a crashed process). */
export const DECK_TWEAK_LEASE_SECONDS = 120

/**
 * Takes the AI-edit lease on a deck (N6) with ONE conditional UPDATE, before the model is called, so
 * nothing is held open across the call. It matches only a deck of the caller that is at `baseRevision`
 * (when given) and has no live lease. Returns { claim, revision } (the id to release with, and the
 * revision the final write must still match) or null when nothing matched: the deck is gone, moved
 * on, or another edit holds it (the route reads the deck again to tell which).
 * The lease is not an edit: revision and updated_at stay as they were.
 */
export async function claimDeckTweak(userEmail: Ident, userToken: Ident, deckId: Id, baseRevision: number | null = null) {
  const got = await claimArtifact(String(userEmail), userToken, 'deck', deckId, { baseRevision, phase: 'generating', seconds: DECK_TWEAK_LEASE_SECONDS })
  return got && 'lease' in got ? { claim: got.lease.claim, revision: got.lease.revision } : null // busy reads as null here: the route reads the deck again to tell which
}

/** Whether another edit holds the artifact right now: { phase, retryAfterMs } for the 409 <kind>_busy, or null (not held, or not readable by the caller). */
export const artifactBusy = (userEmail: Ident, userToken: Ident, kind: VersionedKind, id: Id) => readArtifactBusy(String(userEmail), userToken, kind, id)

/** Gives the lease back (an edit that ended without writing). Only the holder's own claim is cleared. */
export async function releaseDeckTweak(userEmail: Ident, userToken: Ident, deckId: Id, claim: unknown) {
  await releaseArtifact({ email: String(userEmail), token: userToken, kind: 'deck', id: String(deckId), claim: String(claim), revision: 0 })
}

// ---- spreadsheets (see sanitizeSpreadsheet in blocks.js) — mirrors the deck
// helpers above: the model draws a `spreadsheet` prism-block, persisted here so
// it can be reloaded/exported (server/xlsx-export.js) independent of the message.
export async function createSpreadsheet(userEmail: Ident, userToken: Ident, sessionId: Id, title: unknown, spec?: unknown) {
  return withTx(userEmail, userToken, (c: DbClient) => insertOwnedSpreadsheet(c, userEmail, sessionId, title, spec))
}

export async function getSpreadsheet(userEmail: Ident, userToken: Ident, sheetId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`SELECT d.id, d.session_id, d.title, d.spec, d.revision, d.updated_by, ${readOnlyOf('d', 'spreadsheet')} AS read_only, ${liveSharedOf('d', 'spreadsheet')} AS live_shared,
           EXISTS (SELECT 1 FROM chat_sessions vs WHERE vs.id = d.session_id) AS chat_visible
         FROM chat_spreadsheets d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', 'spreadsheet')}`, [
      sheetId,
      userEmail,
    ])
    if (!r.rows.length) return null
    const x = r.rows[0]
    // sessionId (the chat of the artifact) only when the caller can read that chat, as for decks: the update_* tools refuse an artifact of another chat
    return { id: String(x.id), sessionId: x.session_id != null && x.chat_visible === true ? String(x.session_id) : null, title: x.title, ...(x.spec || {}), revision: Number(x.revision), updated_by: x.updated_by ?? null, read_only: x.read_only === true, live_shared: x.live_shared === true }
  })
}

/**
 * The write behind updateSpreadsheet / updateDocument (SH4): one conditional UPDATE that bumps `revision`,
 * records `updated_by = caller`, clears the AI-edit lease, and (with `baseRevision`) only matches that
 * revision, so a save from a stale copy matches no row. `claim` fences an AI edit's own write by its lease
 * token (same as decks, N6 QA r2).
 */
function artifactEditSql(table: string, sets: string, setParams: unknown[], id: Id, userEmail: Ident, baseRevision: number | null, claim: string | null, bump = false): [string, unknown[]] {
  const params: unknown[] = [...setParams, id, userEmail]
  const idParam = '$' + (setParams.length + 1)
  const mailParam = '$' + (setParams.length + 2)
  let where = `id = ${idParam} AND ${artifactWriteSql(table, mailParam, KIND_OF_TABLE[table] as ArtifactKind)}`
  if (baseRevision != null) {
    params.push(baseRevision)
    where += ` AND revision = $${params.length}`
  }
  if (claim != null) {
    params.push(claim)
    where += ` AND tweak_claim = $${params.length}::uuid`
  } else {
    where += ` AND ${NO_LIVE_LEASE_SQL}` // a manual save never overwrites an edit in flight, nor clears its lease (versioning-v2)
  }
  return [
    `UPDATE ${table} SET ${sets}, revision = revision + 1, updated_at = NOW(), updated_by = ${mailParam}, tweak_claim = NULL, tweak_claim_until = NULL${bump ? ', ' + VERSION_BUMP_SQL : ''} WHERE ${where} RETURNING revision`,
    params,
  ]
}

async function editArtifact(userEmail: Ident, userToken: Ident, table: string, sets: string, setParams: unknown[], id: Id, baseRevision: number | null, claim: string | null, opts: StudioWriteOpts = {}) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    await declareWrite(c, claim, opts) // the claim-fenced AI edit is the lease holder; a manual save holds nothing and is refused under a lease
    await c.query(touchSessionOfArtifact(table), [id, userEmail]) // see updateDeckSlides
    const [sql, params] = artifactEditSql(table, sets, setParams, id, userEmail, baseRevision, claim, claim != null || opts.commit === true)
    const r = await c.query(sql, params)
    return r.rows.length ? { revision: Number((r.rows[0] as Row).revision) } : null
  })
}

/** How long an AI edit may hold a spreadsheet or a document before the lease lapses on its own (same as decks, 0014). */
export const SPREADSHEET_TWEAK_LEASE_SECONDS = 120
export const DOCUMENT_TWEAK_LEASE_SECONDS = 120

async function claimArtifactTweak(userEmail: Ident, userToken: Ident, table: string, id: Id, baseRevision: number | null, seconds: number) {
  const got = await claimArtifact(String(userEmail), userToken, KIND_OF_TABLE[table] as VersionedKind, id, { baseRevision, phase: 'generating', seconds })
  return got && 'lease' in got ? { claim: got.lease.claim, revision: got.lease.revision } : null
}

async function releaseArtifactTweak(userEmail: Ident, userToken: Ident, table: string, id: Id, claim: unknown) {
  await releaseArtifact({ email: String(userEmail), token: userToken, kind: KIND_OF_TABLE[table] as VersionedKind, id: String(id), claim: String(claim), revision: 0 })
}

/**
 * Saves a spreadsheet. Returns { revision } (the new one) on success, or null when no row matched: the row
 * is gone / not the caller's, or (with `baseRevision`) it moved on since the caller read it, or (with
 * `claim`) the AI-edit lease was no longer the caller's. The route tells them apart by reading it again.
 */
export async function updateSpreadsheet(userEmail: Ident, userToken: Ident, sheetId: Id, title: unknown, spec?: unknown, baseRevision: number | null = null, claim: string | null = null, opts: StudioWriteOpts = {}) {
  return editArtifact(userEmail, userToken, 'chat_spreadsheets', 'title = $1, spec = $2', [title, JSON.stringify(spec || {})], sheetId, baseRevision, claim, opts)
}
/** Takes the AI-edit lease (see claimDeckTweak): one conditional UPDATE before the model call. */
export const claimSpreadsheetTweak = (userEmail: Ident, userToken: Ident, id: Id, baseRevision: number | null = null) =>
  claimArtifactTweak(userEmail, userToken, 'chat_spreadsheets', id, baseRevision, SPREADSHEET_TWEAK_LEASE_SECONDS)
export const releaseSpreadsheetTweak = (userEmail: Ident, userToken: Ident, id: Id, claim: unknown) => releaseArtifactTweak(userEmail, userToken, 'chat_spreadsheets', id, claim)

// ---- documents (the model writes a `document` prism-block as markdown) —
// mirrors the deck/spreadsheet helpers: persisted so the Document Studio can
// reload/edit/export (DOCX/Markdown/PDF) independent of the chat message.
export async function createDocument(userEmail: Ident, userToken: Ident, sessionId: Id, title: unknown, markdown?: unknown) {
  return withTx(userEmail, userToken, (c: DbClient) => insertOwnedDocument(c, userEmail, sessionId, title, markdown))
}

export async function getDocument(userEmail: Ident, userToken: Ident, docId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`SELECT d.id, d.session_id, d.title, d.markdown, d.revision, d.updated_by, ${readOnlyOf('d', 'document')} AS read_only, ${liveSharedOf('d', 'document')} AS live_shared,
           EXISTS (SELECT 1 FROM chat_sessions vs WHERE vs.id = d.session_id) AS chat_visible
         FROM chat_documents d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', 'document')}`, [
      docId,
      userEmail,
    ])
    if (!r.rows.length) return null
    const x = r.rows[0]
    return { id: String(x.id), sessionId: x.session_id != null && x.chat_visible === true ? String(x.session_id) : null, title: x.title, markdown: x.markdown || '', revision: Number(x.revision), updated_by: x.updated_by ?? null, read_only: x.read_only === true, live_shared: x.live_shared === true }
  })
}

/** Saves a document; same contract as updateSpreadsheet. */
export async function updateDocument(userEmail: Ident, userToken: Ident, docId: Id, title: unknown, markdown?: string | null, baseRevision: number | null = null, claim: string | null = null, opts: StudioWriteOpts = {}) {
  return editArtifact(userEmail, userToken, 'chat_documents', 'title = $1, markdown = $2', [title, markdown || ''], docId, baseRevision, claim, opts)
}
export const claimDocumentTweak = (userEmail: Ident, userToken: Ident, id: Id, baseRevision: number | null = null) =>
  claimArtifactTweak(userEmail, userToken, 'chat_documents', id, baseRevision, DOCUMENT_TWEAK_LEASE_SECONDS)
export const releaseDocumentTweak = (userEmail: Ident, userToken: Ident, id: Id, claim: unknown) => releaseArtifactTweak(userEmail, userToken, 'chat_documents', id, claim)

// ---- generated images (bytes on a UC Volume; row keeps the path) — the binary
// sibling of decks/spreadsheets. createImage stores the volume_path that the
// image tool just wrote (see server/imageStore.js); getImage returns the row
// (incl. volume_path) so GET /api/images/:id can stream the bytes back, scoped
// by user_email like every other artifact read.
export async function createImage(userEmail: Ident, userToken: Ident, sessionId: Id, image: Parameters<typeof insertOwnedImage>[3]) {
  return withTx(userEmail, userToken, (c: DbClient) => insertOwnedImage(c, userEmail, sessionId, image))
}

export async function getImage(userEmail: Ident, userToken: Ident, imageId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT d.id, d.prompt, d.model, d.volume_path, d.content_type, ${readOnlyOf('d', 'image')} AS read_only,
              (EXISTS (SELECT 1 FROM chat_sessions ps WHERE ps.id = d.session_id AND ps.project_id IS NOT NULL) OR ${liveSharedOf('d', 'image')}) AS shared
         FROM chat_images d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', 'image')}`,
      [imageId, userEmail]
    )
    if (!r.rows.length) return null
    const x = r.rows[0]
    return {
      id: String(x.id),
      prompt: x.prompt || '',
      model: x.model || '',
      volumePath: x.volume_path,
      contentType: x.content_type || 'image/png',
      readOnly: x.read_only === true,
      shared: x.shared === true, // in a project chat: access can be revoked
    }
  })
}

// Volume paths for every image in a session — used to purge the Volume files
// before the session (and its cascading chat_images rows) is deleted.
export async function listSessionImagePaths(userEmail: Ident, userToken: Ident, sessionId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT volume_path FROM chat_images WHERE session_id = $1 AND user_email = $2`,
      [sessionId, userEmail]
    )
    return r.rows.map((x: Row) => x.volume_path).filter(Boolean)
  })
}

// ---- per-user image-generation model selection (mirrors template selection) --
export async function getSelectedImageModel(userEmail: Ident, userToken: Ident) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`SELECT model_id FROM user_image_model_selection WHERE user_email = $1`, [userEmail])
    return r.rows.length ? r.rows[0].model_id : null
  })
}

export async function setSelectedImageModel(userEmail: Ident, userToken: Ident, modelId: string) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `INSERT INTO user_image_model_selection (user_email, model_id) VALUES ($1, $2)
       ON CONFLICT (user_email) DO UPDATE SET model_id = EXCLUDED.model_id, updated_at = NOW()`,
      [userEmail, modelId]
    )
  })
}

// ---- org-wide tool policy (which built-in tool groups are available) --------
// Returns a { [toolKey]: boolean } map of EXPLICIT admin decisions. A key absent
// from the map means "default" (enabled) — callers treat missing as true. Any DB
// error degrades to {} (everything enabled), never blocking the app.
export async function getToolPolicy(userEmail: Ident, userToken: Ident) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`SELECT tool_key, enabled FROM app_tool_policy`)
    const map: Record<string, boolean> = {}
    for (const x of r.rows) map[x.tool_key] = !!x.enabled
    return map
  })
}

export async function setToolPolicy(userEmail: Ident, userToken: Ident, toolKey: string, enabled: unknown, { admin = false }: { admin?: boolean } = {}) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `INSERT INTO app_tool_policy (tool_key, enabled, updated_by, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (tool_key) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [toolKey, !!enabled, userEmail]
    )
    await recordAdminAction(c, userEmail, { action: 'tool_policy.set', target: toolKey, details: { enabled: !!enabled } })
  }, { admin })
  // a policy change drops the UC resolutions of this instance (other replicas: the cache TTL)
  clearUcResolveCache()
}

// ---- admin-managed MCP catalog (see app_mcp_catalog) ------------------------
/** The stored per-tool class overrides, as a plain { tool: 'read' | 'write' } (anything else in the column is dropped). */
function cleanToolClasses(v: unknown): Record<string, 'read' | 'write'> {
  const out: Record<string, 'read' | 'write'> = {}
  if (v && typeof v === 'object' && !Array.isArray(v)) for (const [k, c] of Object.entries(v)) if (c === 'read' || c === 'write') out[k] = c
  return out
}

/**
 * C-06: an admin sets (or, with null, clears) the class of ONE tool of a catalog service. The row is created when the service has none yet (a curated
 * entry the admin never touched); the change and the previous value go to admin_audit in the same transaction.
 */
export async function setMcpToolClass(
  userEmail: Ident,
  userToken: Ident,
  serviceName: string,
  tool: string,
  toolClass: 'read' | 'write' | null,
  { admin = false }: { admin?: boolean } = {}
) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    const prev = await c.query(`SELECT tool_classes FROM app_mcp_catalog WHERE service_name = $1 FOR UPDATE`, [serviceName])
    const before = cleanToolClasses(prev.rows[0]?.tool_classes)
    const next = { ...before }
    if (toolClass) next[tool] = toolClass
    else delete next[tool]
    await c.query(
      `INSERT INTO app_mcp_catalog (service_name, hidden, added_by, tool_classes, updated_at) VALUES ($1, false, $2, $3::jsonb, NOW())
       ON CONFLICT (service_name) DO UPDATE SET tool_classes = EXCLUDED.tool_classes, updated_at = NOW()`,
      [serviceName, userEmail, JSON.stringify(next)]
    )
    await recordAdminAction(c, userEmail, {
      action: 'mcp_catalog.tool_class',
      target: serviceName,
      details: { tool, class: toolClass, previous: before[tool] ?? null },
    })
  }, { admin })
}

export async function listMcpCatalogRows(userEmail: Ident, userToken: Ident) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT service_name, display_name, description, hidden, credential_class, tool_classes, added_by, created_at, updated_at
         FROM app_mcp_catalog ORDER BY created_at ASC`
    )
    return r.rows.map((x: Row) => ({
      serviceName: x.service_name,
      displayName: x.display_name || '',
      description: x.description || '',
      hidden: !!x.hidden,
      credentialClass: x.credential_class || null,
      toolClasses: cleanToolClasses(x.tool_classes),
      addedBy: x.added_by || '',
      createdAt: x.created_at,
      updatedAt: x.updated_at,
    }))
  })
}

export async function upsertMcpCatalogEntry(
  userEmail: Ident,
  userToken: Ident,
  serviceName: string,
  {
    displayName,
    description,
    hidden,
    credentialClass,
  }: { displayName?: string | null; description?: string | null; hidden?: unknown; credentialClass?: string | null },
  { admin = false }: { admin?: boolean } = {}
) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `INSERT INTO app_mcp_catalog (service_name, display_name, description, hidden, credential_class, added_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (service_name) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         description = EXCLUDED.description,
         hidden = EXCLUDED.hidden,
         credential_class = COALESCE(EXCLUDED.credential_class, app_mcp_catalog.credential_class),
         updated_at = NOW()`,
      [serviceName, displayName || null, description || null, !!hidden, credentialClass || null, userEmail]
    )
    await recordAdminAction(c, userEmail, {
      action: 'mcp_catalog.upsert',
      target: serviceName,
      details: { hidden: !!hidden, credentialClass: credentialClass || null },
    })
  }, { admin })
}

export async function deleteMcpCatalogEntry(userEmail: Ident, userToken: Ident, serviceName: string, { admin = false }: { admin?: boolean } = {}) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`DELETE FROM app_mcp_catalog WHERE service_name = $1`, [serviceName])
    if ((r.rowCount as number) > 0) await recordAdminAction(c, userEmail, { action: 'mcp_catalog.delete', target: serviceName })
  }, { admin })
}
