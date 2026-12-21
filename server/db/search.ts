import { createFifoLimiter } from '../fifoLimiter.ts'
import { upsertOwnedMessageEmbedding, ownSessionSql, sessionAccessSql } from '../ownerScopedWrites.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { logger } from '../log.ts'
import type { Id, Row } from './_internal.ts'

// Embedding writes (one per message, plus backfills) go through a FIFO with two
// slots: a backfill of a long history must not open a burst of connections that
// starves the chat turn's own queries of pool slots (max 8).
const embeddingWriteLimiter = createFifoLimiter(2)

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
