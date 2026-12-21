// w1-cost-audit: the cost figures of a chat and the sidebar's month total come from ONE source (usage_ledger).
//
// Everything here goes through the PRODUCTION write path: real turns on the real Express app (fake AI Gateway, local
// pgvector Postgres) on /api/chat, /continue and /regenerate, so `chat_messages.cost_usd` is written by finishTurn
// (server/domains/chat/turn.ts) and not by the test. Removing the `costUsd: turnAnswerCost(...)` assignment there makes the
// per-route tests fail. The gateway reports no prompt cache, so the usage sink is wrapped to report 90% of every chat
// call's prompt as cache reads, like a real Claude endpoint: the ledger prices them at 0.1x, a list-price footer would not.
//
// What must reconcile (ruling of the v2-scope review):
//   - an answer footer is the ledger's own figure for that answer (it never depends on the calendar);
//   - per chat, "this month" (same window and time zone as the sidebar) + the session-less spend = the sidebar total,
//     to the cent, across a month boundary; "chat total" is the chat's whole life and is NOT expected to equal the month.
//
//   node --test server/costCohesion.test.ts
import { sseData } from '../shared/sse.ts'
import test, { before, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { startFakeGateway } from '../scripts/fake-gateway.mjs'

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
env.RATE_LIMIT_API_PER_MIN = '0'
env.RATE_LIMIT_TURNS_PER_MIN = '0'
delete env.CITATIONS
for (const k of ['DATABRICKS_CLIENT_ID', 'DATABRICKS_CLIENT_SECRET', 'DATABRICKS_APP_NAME', 'DATABRICKS_APP_PORT', 'DATABRICKS_APP_URL', 'WEB_SEARCH_DISABLED', 'WEB_SEARCH_BACKEND', 'WEB_SEARCH_MCP_SERVICE', 'WEB_SEARCH_CONNECTION', 'BRAVE_SEARCH_API_KEY', 'TAVILY_API_KEY', 'SEARXNG_URL']) delete env[k]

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
const gw: Loose = SKIP ? null : await startFakeGateway({ port: 0 })
if (gw) env.DATABRICKS_HOST = gw.url

const usage = await import('./usage.ts')
const llm = await import('./llm.ts')
const { resolvePrice } = await import('./serving.ts')

const RUN = randomUUID().slice(0, 8)
const OWNER = `cohesion-${RUN}@test.invalid`
const STRANGER = `cohesion-other-${RUN}@test.invalid`
const MODEL = 'databricks-claude-sonnet-5-5'
const cents = (n: number) => Math.round(n * 100)
const micros = (n: number) => Math.round(n * 1e6)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let server: Loose
let base = ''
const as = (init: Loose = {}) => ({ ...init, headers: { ...(init.headers || {}), 'x-forwarded-email': OWNER } })
const parseSse = (text: string) => text.split('\n\n').map((b) => sseData(b)).filter((d) => d !== null).map((d) => JSON.parse(d as string))
async function readTurn(res: Response): Promise<Loose> {
  const type = res.headers.get('content-type') || ''
  if (res.status === 200 && type.includes('text/event-stream')) return { status: 200, events: parseSse(await res.text()) }
  return { status: res.status, body: await res.json().catch(() => null) }
}
const chat = (payload: Loose) => {
  const form = new FormData()
  form.append('payload', JSON.stringify({ model: MODEL, enabledTools: [], ...payload }))
  return fetch(`${base}/api/chat`, as({ method: 'POST', body: form })).then(readTurn)
}
const postTurn = (path: string) => fetch(`${base}${path}`, as({ method: 'POST', body: JSON.stringify({ model: MODEL, enabledTools: [] }), headers: { 'content-type': 'application/json' } })).then(readTurn)

async function query(sql: string, params?: unknown[]): Promise<Loose[]> {
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await c.connect()
  try {
    return (await c.query(sql, params)).rows
  } finally {
    await c.end()
  }
}

/** Reads `read` until it returns the same value three times in a row (background title/embedding rows have landed), or fails at the deadline. */
async function settled(read: () => Promise<number>, what: string, timeoutMs = 10_000): Promise<number> {
  const until = Date.now() + timeoutMs
  let prev = Number.NaN
  let same = 0
  while (Date.now() < until) {
    const v = await read()
    same = v === prev ? same + 1 : 0
    if (same >= 2) return v
    prev = v
    await sleep(40)
  }
  throw new Error(`${what}: did not settle within ${timeoutMs} ms`)
}
const chatLedger = async (sid: string) => Number((await query(`SELECT COALESCE(SUM(cost_usd), 0) AS s FROM usage_ledger WHERE user_email = $1 AND session_id = $2 AND kind = 'chat'`, [OWNER, sid]))[0]!.s)
const answers = (sid: string) => query(`SELECT id, cost_usd, prompt_tokens, completion_tokens FROM chat_messages WHERE session_id = $1 AND role = 'assistant' ORDER BY id`, [sid])
const monthTotal = async (tz = 'UTC') => (await usage.getUsageSummary(OWNER, 'x', { tz })).month.usd

async function newChat(prompt: string): Promise<string> {
  const r = await chat({ prompt: `${prompt} (${RUN})` })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
}
/** one more turn on `sid` through `route`; returns what the ledger charged for it and what the new answer was stored with */
async function turnVia(route: 'chat' | 'continue' | 'regenerate', sid: string) {
  const before = await settled(() => chatLedger(sid), `${route}: ledger before`)
  const rowsBefore = (await answers(sid)).length
  let res: Loose
  if (route === 'chat') res = await chat({ prompt: `another question ${RUN}`, sessionId: sid })
  else if (route === 'continue') {
    await query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', $2)`, [sid, `please continue ${RUN}`])
    res = await postTurn(`/api/sessions/${sid}/continue`)
  } else {
    const last = (await answers(sid)).at(-1)!
    res = await postTurn(`/api/sessions/${sid}/messages/${last.id}/regenerate`)
  }
  assert.equal(res.status, 200, `${route}: ${JSON.stringify(res.body)}`)
  const after = await settled(() => chatLedger(sid), `${route}: ledger after`)
  const rows = await answers(sid)
  // a regenerate adds a variant row; every route adds exactly one assistant row
  assert.equal(rows.length, rowsBefore + 1, `${route}: one new answer row`)
  return { charged: after - before, stored: rows.at(-1)! }
}

describe('cost cohesion', { skip: SKIP }, () => {
  before(async () => {
    const { app }: Loose = await import('./index.js')
    await new Promise((resolve: Loose) => {
      server = app.listen(0, '127.0.0.1', resolve)
    })
    base = `http://127.0.0.1:${(server.address() as Loose).port}`
    // a real Claude endpoint reports the prompt cache; the fake gateway does not
    llm.setUsageSink((kind: string, model: string, u: Loose, meta: Loose) =>
      usage.recordUsage(kind, model, kind === 'chat' && u ? { ...u, cache_read_input_tokens: Math.floor((Number(u.prompt_tokens) || 0) * 0.9) } : u, meta)
    )
  })
  after(async () => {
    llm.setUsageSink(usage.recordUsage as Loose)
    await new Promise((r) => {
      server?.close(r)
      server?.closeAllConnections()
    })
    await gw?.close()
    await query(`DELETE FROM usage_ledger WHERE user_email = ANY($1)`, [[OWNER, STRANGER]]).catch(() => {})
    await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [OWNER]).catch(() => {})
  })

  for (const route of ['chat', 'continue', 'regenerate'] as const) {
    test(`/${route}: finishTurn stores the answer with the cost the ledger charged for it (cache discount included)`, async () => {
      const sid = await newChat('first question')
      const { charged, stored } = await turnVia(route, sid)
      const cost = Number(stored.cost_usd)
      assert.ok(stored.cost_usd != null && cost > 0, `chat_messages.cost_usd was not written by the ${route} route`)
      assert.equal(micros(cost), micros(charged), 'the footer figure is the ledger figure of that turn')
      // the bug: re-pricing the raw tokens at list price (no cache discount) overstated the answer
      const price = resolvePrice(MODEL, {})!
      const list = (stored.prompt_tokens / 1e6) * price.in + (stored.completion_tokens / 1e6) * price.out
      assert.ok(list > cost * 1.5, `the list-price estimate ${list} must overstate the ledger cost ${cost}`)
    })
  }

  test('a chat: Σ answer footers = its answers in the ledger; answers + overhead = the chat total', async () => {
    const sid = await newChat('footers')
    await turnVia('chat', sid)
    await turnVia('regenerate', sid)
    const total = await settled(async () => (await usage.getUsageSummary(OWNER, 'x', { sessionId: sid, tz: 'UTC' })).session!.usd, 'chat total')
    const s = (await usage.getUsageSummary(OWNER, 'x', { sessionId: sid, tz: 'UTC' })).session!
    assert.equal(micros(s.usd), micros(total))
    const footers = (await answers(sid)).map((r: Loose) => Number(r.cost_usd))
    assert.ok(footers.length >= 3 && footers.every((c) => c > 0), 'every answer carries its ledger cost')
    assert.equal(micros(footers.reduce((a, b) => a + b, 0)), micros(s.answersUsd), 'footers add up to the chat answers (every variant was billed)')
    assert.equal(cents(s.answersUsd + s.overheadUsd), cents(s.usd))
    assert.ok(s.overheadUsd > 0, 'title/intent/embedding overhead exists and is not in any footer')
  })

  test('across a month boundary: Σ chats "this month" + the session-less spend = the sidebar total, to the cent; the chat totals are lifetime', async () => {
    const a = await newChat('chat A')
    const b = await newChat('chat B')
    const gone = await newChat('chat that is deleted')
    await turnVia('chat', a)
    // the rows the month boundary is about, seeded directly: previous month (outside the sidebar), the first hour of
    // this month in UTC, a failed first turn (session-less) this month and last month
    const { start } = usage.monthWindow('UTC')
    const lastMonth = new Date(start.getTime() - 2 * 86_400_000)
    const firstHour = new Date(start.getTime() + 3_600_000)
    const seed = (session: string | null, kind: string, cost: number, at: Date) =>
      query(`INSERT INTO usage_ledger (user_email, session_id, kind, model, prompt_tokens, completion_tokens, cost_usd, created_at) VALUES ($1, $2, $3, $4, 0, 0, $5, $6)`, [OWNER, session, kind, MODEL, cost, at])
    await seed(a, 'chat', 0.25, lastMonth)
    await seed(a, 'title', 0.05, lastMonth)
    await seed(b, 'chat', 0.4, lastMonth)
    await seed(b, 'chat', 0.1, firstHour)
    await seed(null, 'chat', 0.3, lastMonth) // a failed first turn of last month: in no window of this month
    await seed(null, 'chat', 0.07, firstHour) // …and one of this month
    // a chat deleted this month: its rows survive (session_id SET NULL), so the spend stays in the month, in no chat
    await settled(() => chatLedger(gone), 'deleted chat ledger')
    const goneSpend = await chatLedger(gone)
    assert.ok(goneSpend > 0)
    await query(`DELETE FROM chat_sessions WHERE id = $1`, [gone])

    for (const tz of ['UTC', 'America/Sao_Paulo']) {
      const total = await settled(() => monthTotal(tz), `month total ${tz}`)
      const sum = await usage.getUsageSummary(OWNER, 'x', { tz })
      const sa = (await usage.getUsageSummary(OWNER, 'x', { sessionId: a, tz })).session!
      const sb = (await usage.getUsageSummary(OWNER, 'x', { sessionId: b, tz })).session!
      assert.equal(micros(sum.month.usd), micros(total))
      // the identity the dialog relies on: over ALL the user's chats, "this month" + what belongs to no chat = the sidebar
      let chats = 0
      for (const r of await query(`SELECT id FROM chat_sessions WHERE user_email = $1`, [OWNER])) chats += (await usage.getUsageSummary(OWNER, 'x', { sessionId: String(r.id), tz })).session!.monthUsd
      const parts = chats + sum.month.unattributedUsd
      assert.equal(cents(parts), cents(sum.month.usd), `${tz}: ${chats} + ${sum.month.unattributedUsd} != ${sum.month.usd}`)
      assert.ok(sum.month.unattributedUsd >= goneSpend + 0.07 - 1e-9 || tz !== 'UTC', 'the deleted chat and the failed first turn are in the month, in no chat')
      // "chat total" is the whole life of the chat: last month's rows are in it, not in "this month"
      assert.ok(sa.usd >= sa.monthUsd + 0.3 - 1e-9 && sb.usd >= sb.monthUsd + 0.4 - 1e-9, `${tz}: lifetime includes last month`)
    }
    // …so lifetime totals do NOT reconcile with the month, which is why the dialog shows both, labelled
    const sumUtc = await usage.getUsageSummary(OWNER, 'x', { tz: 'UTC' })
    let lifetime = 0
    for (const r of await query(`SELECT id FROM chat_sessions WHERE user_email = $1`, [OWNER])) lifetime += (await usage.getUsageSummary(OWNER, 'x', { sessionId: String(r.id), tz: 'UTC' })).session!.usd
    assert.notEqual(cents(lifetime + sumUtc.month.unattributedUsd), cents(sumUtc.month.usd), 'lifetime chat totals include last month: they cannot equal the month')
    // an answer footer never moves with the calendar
    for (const r of await answers(a)) assert.ok(Number(r.cost_usd) > 0)
  })

  test('every summary query stays owner-scoped: another user sees none of these rows', async () => {
    const sid = await newChat('private')
    const other = await usage.getUsageSummary(STRANGER, 'x', { sessionId: sid, tz: 'UTC' })
    assert.equal(other.month.usd, 0)
    assert.equal(other.month.unattributedUsd, 0)
    assert.equal(other.session!.usd, 0)
    assert.equal(other.session!.monthUsd, 0)
  })
})
