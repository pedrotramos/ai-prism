// cost-reconcile: the month's buckets cover every ledger row exactly once, a chat's rows are tied to the turns that
// produced them, and an unpriced item is named. Real Postgres (own PG17 + pgvector), the production write path
// (insertUsageLedger / usageTotals / listMessages); rows are seeded through insertUsageLedger like recordUsage writes them.
//
//   PGPORT=<port> node --test server/costReconcile.pg.test.ts
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'

type Loose = any

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
env.LOCAL_PGVECTOR = '1'
env.APPKIT_BOOT = '1'

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false, connectionTimeoutMillis: 2000 })
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed in this Postgres'
  } catch (e: Loose) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${e.code || e.message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const db = { ...(await import('./db/lifecycle.ts')), ...(await import('./db/messages.ts')), ...(await import('./db/sessions.ts')), ...(await import('./db/usageLedger.ts')) }

const RUN = randomUUID().slice(0, 8)
const OWNER = `recon-${RUN}@test.invalid`
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)
const near = (a: number, b: number, msg?: string) => assert.ok(Math.abs(a - b) < 1e-9, `${msg || ''} ${a} !== ${b}`)

async function query(sql: string, params?: unknown[]): Promise<Loose[]> {
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await c.connect()
  try {
    return (await c.query(sql, params)).rows
  } finally {
    await c.end()
  }
}

let open: string, other1: string, other2: string, doomed: string
const T1 = `turn-1-${RUN}`
const T2 = `turn-2-${RUN}`
const TOUT = `turn-studio-${RUN}`
const since = new Date(Date.now() - 3600_000)

before(async () => {
  if (SKIP) return
  await db.ensureSchema(OWNER, 'x')
  const mk = async (title: string) => String(await db.createSession(OWNER, 'x', title, 'm1'))
  open = await mk('open')
  other1 = await mk('other1')
  other2 = await mk('other2')
  doomed = await mk('doomed')
  const L = (row: Loose) => db.insertUsageLedger(OWNER, 'x', { model: 'm1', promptTokens: 10, completionTokens: 10, ...row })
  // the open chat: two answers (turn 1 and 2) with their overhead, an unpriced web search, a studio edit outside any message
  await L({ sessionId: open, kind: 'chat', costUsd: 0.02, turnId: T1 })
  await L({ sessionId: open, kind: 'intent', costUsd: 0.0021, turnId: T1 })
  await L({ sessionId: open, kind: 'chat', costUsd: 0.0264, turnId: T2 })
  await L({ sessionId: open, kind: 'title', costUsd: 0.0019, turnId: T2 })
  await L({ sessionId: open, kind: 'web_search', model: 'brave', costUsd: null, turnId: T2 })
  await L({ sessionId: open, kind: 'web_search', model: 'brave', costUsd: null, turnId: T2 })
  await L({ sessionId: open, kind: 'tweak', costUsd: 0.003, turnId: TOUT })
  await L({ sessionId: other1, kind: 'chat', costUsd: 0.01, turnId: 'x1' })
  await L({ sessionId: other2, kind: 'chat', costUsd: 0.004, turnId: 'x2' })
  await L({ sessionId: doomed, kind: 'chat', costUsd: 0.007, turnId: 'x3' })
  await L({ sessionId: doomed, kind: 'title', costUsd: 0.0005, turnId: 'x3' })
  // a deploy check: its own chat, later deleted
  const smokeSid = String(await db.createSession(OWNER, 'x', 'smoke', 'm1'))
  await L({ sessionId: smokeSid, kind: 'chat', costUsd: 0.0551, turnId: 'sm1', context: 'smoke' })
  // a scheduled run (kind scheduled for its answer, context for its overhead) and a session-less row
  await L({ sessionId: other1, kind: 'scheduled', costUsd: 0.006, turnId: 'sc1', context: 'scheduled' })
  await L({ sessionId: other1, kind: 'intent', costUsd: 0.0004, turnId: 'sc1', context: 'scheduled' })
  await L({ sessionId: null, kind: 'embedding', costUsd: 0.0002 })
  // a row from last month: outside the window, inside the chat's whole life
  await query(`INSERT INTO usage_ledger (user_email, session_id, kind, model, cost_usd, created_at) VALUES ($1, $2, 'chat', 'm1', 0.5, now() - interval '90 days')`, [OWNER, open])
  await db.deleteSession(OWNER, 'x', doomed)
  await db.deleteSession(OWNER, 'x', smokeSid)
  // the answers of the two turns
  const m = (turnId: string, content: string) => query(`INSERT INTO chat_messages (session_id, role, content, turn_id) VALUES ($1, 'assistant', $2, $3) RETURNING id`, [open, content, turnId])
  await m(T1, 'a1')
  await m(T2, 'a2')
})
after(async () => {
  if (SKIP) return
  await query(`DELETE FROM usage_ledger WHERE user_email = $1`, [OWNER]).catch(() => {})
  await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [OWNER]).catch(() => {})
})

test('the buckets cover every row of the month exactly once', { skip: SKIP }, async () => {
  const t = await db.usageTotals(OWNER, 'x', { since, sessionId: open })
  const month = t.month
  const raw = (await query(`SELECT COALESCE(SUM(cost_usd),0)::float8 AS usd, COUNT(*)::int AS n FROM usage_ledger WHERE user_email = $1 AND created_at >= $2`, [OWNER, since]))[0]
  const buckets = month.buckets as Loose[]
  assert.deepEqual(buckets.map((b) => b.key), ['thisChat', 'otherChats', 'deleted', 'scheduled', 'deploy', 'other'], 'a fixed order, all six present (the UI hides the empty ones)')
  near(sum(buckets.map((b) => b.usd)), month.usd, 'the buckets sum to the month')
  near(month.usd, raw.usd, 'the month is the ledger')
  assert.equal(sum(buckets.map((b) => b.calls)), raw.n, 'every row is in exactly one bucket')
  const by = Object.fromEntries(buckets.map((b) => [b.key, b]))
  near(by.thisChat.usd, 0.02 + 0.0021 + 0.0264 + 0.0019 + 0.003, 'the open chat, this month only')
  near(by.otherChats.usd, 0.01 + 0.004, 'chats that still exist (scheduled rows excluded)')
  assert.equal(by.otherChats.chats, 2)
  near(by.deleted.usd, 0.007 + 0.0005, 'a deleted chat keeps its spend, labelled as such')
  assert.equal(by.deleted.chats, 1)
  near(by.scheduled.usd, 0.006 + 0.0004, 'scheduled runs, answer and overhead alike')
  near(by.deploy.usd, 0.0551, 'the deploy check is still in the month, as its own line')
  near(by.other.usd, 0.0002, 'what belongs to no chat')
})

test('the session splits into answers, overhead by kind and what no message footer carries', { skip: SKIP }, async () => {
  const s = (await db.usageTotals(OWNER, 'x', { since, sessionId: open })).session as Loose
  near(s.monthUsd, 0.02 + 0.0021 + 0.0264 + 0.0019 + 0.003)
  near(s.usd, s.monthUsd + 0.5, "the chat's whole life includes last month")
  near(s.answersUsd, 0.5 + 0.02 + 0.0264)
  near(s.answersUsd + s.overheadUsd, s.usd)
  assert.equal(s.byKind.web_search.calls, 2)
  assert.equal(s.byKind.web_search.unpricedCalls, 2, 'the unpriced calls are counted per kind')
  assert.equal(s.byKind.chat.unpricedCalls, 0)
  assert.deepEqual(s.unpricedItems, [{ kind: 'web_search', model: 'brave', calls: 2 }], 'the footnote can name the unpriced item')
  near(s.outsideTurnsUsd, 0.003 + 0.5, 'rows no message footer carries (a studio edit; the old row has no turn at all)')
})

test('a message carries the cost of its whole turn: answer plus that turn\'s overhead', { skip: SKIP }, async () => {
  const msgs = (await db.listMessages(OWNER, 'x', open)) as Loose[]
  const [a1, a2] = msgs.filter((m) => m.role === 'assistant')
  near(a1.turn_cost_usd, 0.02 + 0.0021)
  near(a1.turn_overhead_usd, 0.0021)
  near(a2.turn_cost_usd, 0.0264 + 0.0019)
  assert.equal(a2.turn_unpriced_calls, 2)
  const sumOfFooters = a1.turn_cost_usd + a2.turn_cost_usd
  const s = (await db.usageTotals(OWNER, 'x', { since, sessionId: open })).session as Loose
  near(s.minFooterUsd, Math.min(a1.turn_cost_usd, a2.turn_cost_usd), 'the chat table precision covers its smallest visible footer')
  near(sumOfFooters + s.outsideTurnsUsd, s.usd, 'footers + what no footer carries = the chat total')
})

test('another user never sees these rows', { skip: SKIP }, async () => {
  const other = `recon-b-${RUN}@test.invalid`
  await db.ensureSchema(other, 'x')
  const t = await db.usageTotals(other, 'x', { since, sessionId: open })
  assert.equal(t.month.usd, 0)
  assert.equal(sum((t.month.buckets as Loose[]).map((b) => b.calls)), 0)
  assert.equal(((await db.listMessages(other, 'x', open)) as Loose[]).length, 0)
})

test('legacy answer rows are not repeated in the no-footer amount', { skip: SKIP }, async () => {
  const owner = `recon-legacy-${RUN}@test.invalid`
  await db.ensureSchema(owner, 'x')
  const session = String(await db.createSession(owner, 'x', 'legacy', 'm1'))
  try {
    await query(`INSERT INTO usage_ledger (user_email, session_id, kind, model, cost_usd) VALUES ($1, $2, 'chat', 'm1', 0.25), ($1, $2, 'title', 'm1', 0.05)`, [owner, session])
    await query(`INSERT INTO chat_messages (session_id, role, content, cost_usd) VALUES ($1, 'assistant', 'legacy answer', 0.25)`, [session])

    const [answer] = (await db.listMessages(owner, 'x', session)) as Loose[]
    const totals = (await db.usageTotals(owner, 'x', { since, sessionId: session })).session as Loose
    assert.equal(answer.cost_usd, 0.25)
    assert.equal(answer.turn_cost_usd, null)
    near(totals.usd, 0.30)
    near(totals.outsideTurnsUsd, 0.05, 'the answer already has a legacy footer; only its title overhead has no footer')
  } finally {
    await query(`DELETE FROM usage_ledger WHERE user_email = $1`, [owner]).catch(() => {})
    await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [owner]).catch(() => {})
  }
})

test('an inactive regenerated answer is included in the no-footer amount', { skip: SKIP }, async () => {
  const owner = `recon-removed-${RUN}@test.invalid`
  await db.ensureSchema(owner, 'x')
  const session = String(await db.createSession(owner, 'x', 'removed variant', 'm1'))
  try {
    const removed = await db.addMessage(owner, 'x', { sessionId: session, role: 'assistant', content: 'removed answer', model: 'm1', costUsd: 0.25, turnId: 'removed-turn' })
    await db.insertUsageLedger(owner, 'x', { sessionId: session, kind: 'chat', model: 'm1', costUsd: 0.25, turnId: 'removed-turn' })
    const visible = await db.addMessage(owner, 'x', { sessionId: session, role: 'assistant', content: 'visible regenerated answer', model: 'm1', costUsd: 0.35, turnId: 'visible-turn', variantGroup: removed.id })
    await db.insertUsageLedger(owner, 'x', { sessionId: session, kind: 'chat', model: 'm1', costUsd: 0.35, turnId: 'visible-turn' })

    const messages = (await db.listMessages(owner, 'x', session)) as Loose[]
    const totals = (await db.usageTotals(owner, 'x', { since, sessionId: session })).session as Loose
    assert.deepEqual(messages.map((message) => message.id), [visible.id], 'the prior answer is inactive and has no visible footer')
    near(totals.outsideTurnsUsd, 0.25, 'the inactive answer has no visible footer')
    near(messages[0]!.turn_cost_usd + totals.outsideTurnsUsd, totals.usd, 'visible footers plus uncarried cost reconcile to the chat')
  } finally {
    await query(`DELETE FROM usage_ledger WHERE user_email = $1`, [owner]).catch(() => {})
    await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [owner]).catch(() => {})
  }
})

test('legacy ledger rows for chats deleted after migration stay in the deleted-chat bucket', { skip: SKIP }, async () => {
  const owner = `recon-old-deleted-${RUN}@test.invalid`
  await db.ensureSchema(owner, 'x')
  const session = String(await db.createSession(owner, 'x', 'legacy deleted chat', 'm1'))
  try {
    // A pre-0058 row has session_id but no session_ref. Migration 0058 should backfill the reference before deletion.
    await query(`INSERT INTO usage_ledger (user_email, session_id, kind, model, cost_usd) VALUES ($1, $2, 'chat', 'm1', 0.23)`, [owner, session])
    await db.deleteSession(owner, 'x', session)

    const totals = await db.usageTotals(owner, 'x', { since })
    const buckets = Object.fromEntries((totals.month.buckets as Loose[]).map((bucket) => [bucket.key, bucket])) as Record<string, Loose>
    near(buckets.deleted.usd, 0.23, 'a legacy row whose chat was deleted is still labelled deleted')
    assert.equal(buckets.deleted.chats, 1)
    near(buckets.other.usd, 0, 'deleted legacy spend is not mislabeled as no-chat spend')
  } finally {
    await query(`DELETE FROM usage_ledger WHERE user_email = $1`, [owner]).catch(() => {})
    await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [owner]).catch(() => {})
  }
})

// ---- r2 (mine): the migration itself, and the index the footer lookup needs -------------------------------------------

test('0059 up backfills session_ref for rows of live chats, and a second run changes nothing (idempotent)', { skip: SKIP }, async () => {
  const owner = `recon-backfill-${RUN}@test.invalid`
  await db.ensureSchema(owner, 'x')
  const session = String(await db.createSession(owner, 'x', 'backfill', 'm1'))
  const fs = await import('node:fs')
  const up = fs.readFileSync(new URL('./migrations/0059_cost_reconcile_refs.up.sql', import.meta.url), 'utf8')
  const raw = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await raw.connect()
  try {
    await query(`INSERT INTO usage_ledger (user_email, session_id, kind, model, cost_usd) VALUES ($1, $2, 'chat', 'm1', 0.1)`, [owner, session])
    await query(`UPDATE usage_ledger SET session_ref = NULL WHERE user_email = $1`, [owner]) // the shape of a row written before 0058
    await raw.query(up)
    await raw.query(up)
    const r = await query(`SELECT session_id::text AS sid, session_ref::text AS ref FROM usage_ledger WHERE user_email = $1`, [owner])
    assert.equal(r[0].ref, session, 'session_ref was copied from session_id')
    assert.equal(r[0].sid, session)
    await db.deleteSession(owner, 'x', session)
    const t = await db.usageTotals(owner, 'x', { since })
    near((t.month.buckets as Loose[]).find((b) => b.key === 'deleted')!.usd, 0.1)
  } finally {
    await raw.end().catch(() => {})
    await query(`DELETE FROM usage_ledger WHERE user_email = $1`, [owner]).catch(() => {})
    await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [owner]).catch(() => {})
  }
})

test('a ledger row written by any writer (an older app version included) gets session_ref from session_id', { skip: SKIP }, async () => {
  const owner = `recon-trigger-${RUN}@test.invalid`
  await db.ensureSchema(owner, 'x')
  const session = String(await db.createSession(owner, 'x', 'trigger', 'm1'))
  try {
    await query(`INSERT INTO usage_ledger (user_email, session_id, kind, model, cost_usd) VALUES ($1, $2, 'chat', 'm1', 0.1), ($1, NULL, 'embedding', 'm1', 0.2)`, [owner, session])
    const r = await query(`SELECT kind, session_ref::text AS ref FROM usage_ledger WHERE user_email = $1 ORDER BY kind`, [owner])
    assert.deepEqual(r.map((x) => [x.kind, x.ref]), [['chat', session], ['embedding', null]])
  } finally {
    await query(`DELETE FROM usage_ledger WHERE user_email = $1`, [owner]).catch(() => {})
    await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [owner]).catch(() => {})
  }
})

test('the footer lookup by (session, turn) on chat_messages is indexed', { skip: SKIP }, async () => {
  const owner = `recon-index-${RUN}@test.invalid`
  await db.ensureSchema(owner, 'x')
  const session = String(await db.createSession(owner, 'x', 'index', 'm1'))
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await c.connect()
  try {
    await c.query(`INSERT INTO chat_messages (session_id, role, content, turn_id) SELECT $1, 'assistant', 'm' || g, 'turn-' || g FROM generate_series(1, 3000) g`, [session])
    await c.query(`INSERT INTO chat_messages (session_id, role, content) SELECT s.id, 'assistant', 'o' FROM chat_sessions s, generate_series(1, 20) WHERE s.user_email = $1 AND s.id <> $2`, [owner, session])
    await c.query('ANALYZE chat_messages')
    const plan = (await c.query(`EXPLAIN SELECT id FROM chat_messages m WHERE m.session_id = $1 AND m.turn_id = 'turn-1500'`, [session])).rows.map((r) => r['QUERY PLAN']).join('\n')
    assert.match(plan, /idx_chat_messages_session_turn/, plan)
  } finally {
    await c.end().catch(() => {})
    await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [owner]).catch(() => {})
  }
})
