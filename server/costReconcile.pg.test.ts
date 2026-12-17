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
const db = await import('./db.ts')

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
