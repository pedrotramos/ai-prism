// w1-cost-audit: the per-chat figures and the sidebar's month total come from ONE source (usage_ledger), the same
// window and the same rounding. Seeded, deterministic fixture: two chats with cache-heavy answers, overhead rows
// (title, embedding, intent) and a session-less row (a failed first turn). Before the fix the answer footer was
// recomputed client-side at list price from raw tokens (no cache discount), so the sum of the chat footers was
// larger than the month total the ledger reports.
//
//   node --test server/costCohesion.test.ts
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'

type Loose = any

const env = process.env
env.PGHOST ||= '127.0.0.1'
env.PGPORT ||= '55432'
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

const usage = await import('./usage.ts')
const db = await import('./db.ts')

const RUN = randomUUID().slice(0, 8)
const OWNER = `cohesion-${RUN}@test.invalid`
const MODEL = 'databricks-claude-sonnet-5-5'
// a cache-heavy turn: 20k prompt tokens, 18k of them read from the cache (billed at 0.1×)
const CACHED = { prompt_tokens: 20_000, completion_tokens: 500, total_tokens: 20_500, cache_read_input_tokens: 18_000 }
const cents = (n: number) => Math.round(n * 100)

async function query(sql: string, params?: unknown[]): Promise<Loose[]> {
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await c.connect()
  try {
    return (await c.query(sql, params)).rows
  } finally {
    await c.end()
  }
}

before(async () => {
  if (SKIP) return
  await db.ensureSchema(OWNER, 'x')
})
after(async () => {
  if (SKIP) return
  await query(`DELETE FROM usage_ledger WHERE user_email = $1`, [OWNER]).catch(() => {})
  await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [OWNER]).catch(() => {})
})

// one chat turn exactly as the turn engine runs it: open the scope, buffer, record the model call, commit the
// answer message with the cost the scope accumulated, flush, then the post-commit overhead (title, embedding)
async function runTurn(sessionId: string, answerUsage: Loose, withOverhead: boolean) {
  const req: Loose = { email: OWNER, token: 'x' }
  await new Promise<void>((resolve, reject) => {
    usage.openUsageScope(req, { on() {} }, () => {
      ;(async () => {
        usage.setUsageSession(sessionId)
        usage.bufferTurnUsage(req.usageScope)
        usage.recordUsage('intent', MODEL, { prompt_tokens: 300, completion_tokens: 20 })
        usage.recordUsage('chat', MODEL, answerUsage)
        const answerCost = usage.turnAnswerCost(req.usageScope)
        await db.addMessage(OWNER, 'x', {
          sessionId, role: 'assistant', content: 'ok', model: MODEL,
          promptTokens: answerUsage.prompt_tokens, completionTokens: answerUsage.completion_tokens, costUsd: answerCost,
        })
        usage.flushTurnUsage(req.usageScope)
        if (withOverhead) {
          usage.recordUsage('title', MODEL, { prompt_tokens: 120, completion_tokens: 12 })
          usage.recordUsage('embedding', 'databricks-qwen3-embedding-0-6b', { prompt_tokens: 800 })
        }
      })().then(resolve, reject)
    })
  })
}

test('per-chat answer costs, overhead and the month total reconcile to the cent; the list-price sum does not', { skip: SKIP }, async () => {
  const a = String(await db.createSession(OWNER, 'x', 'A', MODEL))
  const b = String(await db.createSession(OWNER, 'x', 'B', MODEL))
  await runTurn(a, CACHED, true)
  await runTurn(a, CACHED, false)
  await runTurn(b, CACHED, true)
  // a failed first turn: spent, no session ever existed → a session-less row (counts in the month)
  await new Promise<void>((resolve) => {
    usage.openUsageScope({ email: OWNER, token: 'x' } as Loose, { on() {} }, () => {
      usage.recordUsage('chat', MODEL, CACHED)
      resolve()
    })
  })
  await new Promise((r) => setTimeout(r, 50))

  const sum = await usage.getUsageSummary(OWNER, 'x', { tz: 'UTC' })
  const sa = await usage.getUsageSummary(OWNER, 'x', { sessionId: a, tz: 'UTC' })
  const sb = await usage.getUsageSummary(OWNER, 'x', { sessionId: b, tz: 'UTC' })

  // the ledger identity: chats + the session-less spend = the month, to the cent
  assert.equal(cents(sa.session!.usd + sb.session!.usd + sum.month.unattributedUsd), cents(sum.month.usd))
  // inside a chat: the answers' footers + the overhead = the chat's total
  for (const s of [sa, sb]) assert.equal(cents(s.session!.answersUsd + s.session!.overheadUsd), cents(s.session!.usd))

  // the footer of each answer IS its ledger cost: Σ footers of a chat = its answers' total
  for (const [id, s] of [[a, sa], [b, sb]] as const) {
    const msgs = await db.listMessages(OWNER, 'x', id)
    const footers = msgs.filter((m: Loose) => m.role === 'assistant').map((m: Loose) => m.cost_usd)
    assert.ok(footers.every((c: unknown) => typeof c === 'number' && c > 0), 'every answer carries its ledger cost')
    assert.equal(cents(footers.reduce((x: number, y: number) => x + y, 0)), cents(s.session!.answersUsd))
  }

  // the bug: the footer priced the raw tokens at list price (client/src/components/CostBadge.tsx estimateCost:
  // prompt × in + completion × out, no cache discount), so it overstated every cache-heavy turn
  const price = { in: 3, out: 15 } // databricks-claude-sonnet-5-5 list price per 1M tokens
  const list = (CACHED.prompt_tokens / 1e6) * price.in + (CACHED.completion_tokens / 1e6) * price.out
  const ledger = usage.priceUsage(MODEL, CACHED).costUsd!
  assert.ok(list > ledger * 1.5, `list-price estimate ${list} must overstate the ledger ${ledger}`)
})

test('every summary query stays owner-scoped: another user sees none of these rows', { skip: SKIP }, async () => {
  const other = await usage.getUsageSummary(`other-${RUN}@test.invalid`, 'x', { tz: 'UTC' })
  assert.equal(other.month.usd, 0)
  assert.equal(other.month.unattributedUsd, 0)
})
