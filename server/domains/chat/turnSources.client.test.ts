// C4 end to end: a REAL turn through the real Express app (fake AI Gateway, local pgvector Postgres, the tool stubbed
// through turnDeps.invokeTool with Genie / Vector Search / web / uncited sources). It records the real SSE frames and
// the persisted `message.sources` as client/e2e/fixtures/real-turn.json, which client/e2e/citations-real.spec.mjs
// replays into the real client. This test fails when the committed fixture no longer matches what the server emits,
// so the client e2e can never drift from C2's frames (design §5).
//
//   node --test server/domains/chat/turnSources.client.test.ts                       # check
//   UPDATE_REAL_TURN=1 node --test server/domains/chat/turnSources.client.test.ts    # rewrite the fixture
import { sseData } from '../../../shared/sse.ts'
import test, { before, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import pg from 'pg'
import { startFakeGateway } from '../../../scripts/fake-gateway.mjs'

type Loose = any

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../../tests/helpers/requirePgPort.mjs'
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

const FIXTURE = new URL('../../../client/e2e/fixtures/real-turn.json', import.meta.url)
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

const turn = await import('./turn.ts')
const RUN = randomUUID().slice(0, 8)
const USER = `real-turn-${RUN}@test.invalid`
const MODEL = 'databricks-claude-sonnet-5-5'
const GENIE_REF = { kind: 'genie', spaceId: 'fake-space', title: 'Fake space' }
const realInvokeTool = turn.turnDeps.invokeTool

// What the model "writes" is the tool text (the fake gateway repeats it): live markers, one unknown id, a UTF-8 dash.
const MODEL_TEXT =
  'A margem bruta do Sul caiu 3,3 p.p.[[S1]] O frete pesou — água e prazo.[[S2,S1]] A política limita o desconto.[[S3]] Houve reajuste.[[S9]] Fim.'
const SEEDS = [
  { kind: 'uc-table', title: 'fato_margem_regional', fullName: 'varejo_prd.vendas.fato_margem_regional', via: 'Genie Agent Vendas', rows: 1284 },
  { kind: 'uc-table', title: 'custo_pedido_mensal', fullName: 'logistica_prd.frete.custo_pedido_mensal', via: 'Genie Agent Vendas', rows: 18 },
  { kind: 'document', title: 'Política comercial 2026.pdf', via: 'Índice Política comercial', page: '14' },
  { kind: 'web', title: 'Reajuste das transportadoras', via: 'docs.external.example', host: 'docs.external.example', url: 'https://docs.external.example/frete', publishedAt: '2026-07-04' },
]

let server: Loose
let base = ''
const sse = (text: string) => text.split('\n\n').map((b) => sseData(b)).filter((d) => d !== null).map((d) => JSON.parse(d as string))
const as = (init: Loose = {}) => ({ ...init, headers: { ...(init.headers || {}), 'x-forwarded-email': USER } })

async function query(sql: string, params?: unknown[]) {
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await c.connect()
  try {
    return (await c.query(sql, params)).rows
  } finally {
    await c.end()
  }
}

describe('C4 against the real C2 server', { skip: SKIP }, () => {
  before(async () => {
    const { app }: Loose = await import('../../index.ts')
    await new Promise((resolve: Loose) => {
      server = app.listen(0, '127.0.0.1', resolve)
    })
    base = `http://127.0.0.1:${(server.address() as Loose).port}`
    turn.turnDeps.invokeTool = (async () => ({ resultText: MODEL_TEXT, chartCandidates: [], sources: SEEDS })) as never
  })
  after(async () => {
    turn.turnDeps.invokeTool = realInvokeTool
    await new Promise((r) => {
      server?.close(r)
      server?.closeAllConnections()
    })
    await gw?.close()
    await query(`DELETE FROM usage_ledger WHERE user_email = $1`, [USER]).catch(() => {})
    await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [USER]).catch(() => {})
  })

  test('the real frames and the persisted message have the shapes the client reads; the committed fixture is current', async () => {
    const form = new FormData()
    form.append('payload', JSON.stringify({ model: MODEL, enabledTools: [GENIE_REF], prompt: `[fake:tool] margem do Sul ${RUN}` }))
    const res = await fetch(`${base}/api/chat`, as({ method: 'POST', body: form }))
    assert.equal(res.status, 200)
    const events = sse(await res.text())
    const meta = events.find((e) => e.type === 'meta')
    const rows = ((await (await fetch(`${base}/api/sessions/${meta.sessionId}/messages`, as())).json()) as Loose).messages as Loose[]
    const reloaded = rows.filter((m) => m.role === 'assistant').at(-1)!

    // design §5 names, as the client consumes them
    const src = events.find((e) => e.type === 'source')
    const call = events.find((e) => e.type === 'tool_call')
    assert.equal(src.toolCallId, call.id)
    assert.ok(Array.isArray(src.sources))
    for (const s of src.sources) {
      assert.match(s.id, /^S\d+$/)
      assert.equal(s.n, null, 'live: not numbered until the final frame')
      assert.equal(typeof s.title, 'string')
      assert.equal(typeof s.kind, 'string')
    }
    const fin = events.find((e) => e.type === 'blocks')
    assert.deepEqual(fin.sources, reloaded.sources, 'the final frame and the reloaded message carry the same registry')
    assert.equal(fin.content, reloaded.content, 'and the same canonical content')
    assert.deepEqual(fin.sources.filter((s: Loose) => s.n != null).map((s: Loose) => [s.id, s.n]), [['S1', 1], ['S2', 2], ['S3', 3]])
    assert.equal(fin.sources.find((s: Loose) => s.id === 'S4').n, null, 'consulted, not cited')
    assert.match(fin.content, /\{\{cite:1\}\}/)
    assert.doesNotMatch(fin.content, /\[\[/, 'unknown S9 dropped')

    const tokens = events.filter((e) => e.type === 'token').map((e) => e.value)
    const recorded = {
      note: 'Recorded from the real server by server/domains/chat/turnSources.client.test.ts (UPDATE_REAL_TURN=1 rewrites it).',
      // the raw stream, token by token as the gateway sent it, then the server's own frames
      events: events.filter((e) => ['tool_call', 'tool_result', 'source', 'token', 'blocks', 'done'].includes(e.type)).map((e) => (e.type === 'tool_result' ? { ...e, durationMs: 1 } : e)),
      tokenText: tokens.join(''),
      reloaded: { role: 'assistant', content: reloaded.content, sources: reloaded.sources, blocks: reloaded.blocks ?? [] },
    }
    if (env.UPDATE_REAL_TURN === '1') {
      writeFileSync(FIXTURE, JSON.stringify(recorded, null, 2) + '\n')
      return
    }
    const committed = JSON.parse(readFileSync(FIXTURE, 'utf8'))
    const pick = (r: Loose) => ({
      source: r.events.filter((e: Loose) => e.type === 'source'),
      blocks: r.events.filter((e: Loose) => e.type === 'blocks').map((e: Loose) => ({ content: e.content, sources: e.sources, blocks: e.blocks })),
      tokenText: r.tokenText,
      reloaded: r.reloaded,
    })
    assert.deepEqual(pick(committed), pick(recorded), 'client/e2e/fixtures/real-turn.json is stale: UPDATE_REAL_TURN=1 node --test server/domains/chat/turnSources.client.test.ts')
  })
})
