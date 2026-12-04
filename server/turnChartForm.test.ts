// C1 route parity (design-charts.md §7): the chat, continue and regenerate routes all end in ONE extractPrismBlocks call, and all pass the user's
// explicit chart request to it the same way. A REAL turn through the real Express app (fake AI Gateway, local Postgres, the tool stubbed through
// turnDeps.invokeTool). Without the database these are SKIPPED with the reason; CI runs --fail-on-skip.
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
delete env.CHART_FORM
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

const turn = await import('./turn.ts')

const RUN = randomUUID().slice(0, 8)
const USER = `chartform-${RUN}@test.invalid`
const MODEL = 'databricks-claude-sonnet-5-5'
const GENIE_REF = { kind: 'genie', spaceId: 'fake-space', title: 'Fake space' }
const realInvokeTool = turn.turnDeps.invokeTool

const TEAMS: Array<[string, number]> = [['Palmeiras', 19], ['Flamengo', 14], ['São Paulo', 2], ['Botafogo', 1], ['Bragantino', 1], ['Bahia', 1]]
const shuffled = [5, 0, 3, 1, 4, 2].map((i) => TEAMS[i]!)
const chart = (chartType: string) => '```prism-block\n' + JSON.stringify({ type: 'chart', chartType, title: 'Títulos', series: [{ name: 'Títulos', data: shuffled.map(([label, value]) => ({ label, value })) }] }) + '\n```'
// the model drew the SAME data three times, in three forms
const ANSWER = `Resultado:\n\n${chart('line')}\n\n${chart('bar')}\n\n${chart('pie')}\n\nFim.`
const stub = { text: ANSWER }

let server: Loose
let base = ''
const as = (init: Loose = {}) => ({ ...init, headers: { ...(init.headers || {}), 'x-forwarded-email': USER } })
const parseSse = (t: string) => t.split('\n\n').map((f) => f.trim()).filter((f) => f.startsWith('data:')).map((f) => JSON.parse(f.slice(5).trim()))
async function readTurn(res: Response): Promise<Loose> {
  const type = res.headers.get('content-type') || ''
  if (res.status === 200 && type.includes('text/event-stream')) return { status: 200, events: parseSse(await res.text()) }
  return { status: res.status, body: await res.json().catch(() => null) }
}
const chat = (payload: Loose) => {
  const form = new FormData()
  form.append('payload', JSON.stringify({ model: MODEL, enabledTools: [GENIE_REF], ...payload }))
  return fetch(`${base}/api/chat`, as({ method: 'POST', body: form })).then(readTurn)
}
const postTurn = (path: string) =>
  fetch(`${base}${path}`, as({ method: 'POST', body: JSON.stringify({ model: MODEL, enabledTools: [GENIE_REF] }), headers: { 'content-type': 'application/json' } })).then(readTurn)
async function query(sql: string, params?: unknown[]): Promise<Loose[]> {
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await c.connect()
  try {
    return (await c.query(sql, params)).rows
  } finally {
    await c.end()
  }
}
const messages = async (sid: string): Promise<Loose[]> => ((await (await fetch(`${base}/api/sessions/${sid}/messages`, as())).json()) as Loose).messages ?? []
const lastAssistant = async (sid: string) => [...(await messages(sid))].reverse().find((m) => m.role === 'assistant')!
const appendUserMessage = (sid: string, content: string) => query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', $2)`, [sid, content])
async function newSession() {
  const r = await chat({ prompt: `Responda apenas com OK. (${RUN})`, enabledTools: [] })
  assert.equal(r.status, 200)
  return String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
}
/** the same prompt and answer through chat, regenerate and continue; returns the three persisted assistant messages */
async function threeRoutes(prompt: string) {
  const sid = await newSession()
  const viaChat = await chat({ prompt, sessionId: sid })
  const a = await lastAssistant(sid)
  const viaRegen = await postTurn(`/api/sessions/${sid}/messages/${a.id}/regenerate`)
  const b = await lastAssistant(sid)
  await appendUserMessage(sid, prompt)
  const viaCont = await postTurn(`/api/sessions/${sid}/continue`)
  const c = await lastAssistant(sid)
  for (const [n, r] of [['chat', viaChat], ['regenerate', viaRegen], ['continue', viaCont]] as const) assert.equal(r.status, 200, `${n}: ${JSON.stringify(r.body)}`)
  return [a, b, c] as Loose[]
}

describe('chart form on the three turn routes', { skip: SKIP }, () => {
  before(async () => {
    const { app }: Loose = await import('./index.js')
    await new Promise((resolve: Loose) => {
      server = app.listen(0, '127.0.0.1', resolve)
    })
    base = `http://127.0.0.1:${(server.address() as Loose).port}`
    turn.turnDeps.invokeTool = (async () => ({ resultText: stub.text, chartCandidates: [], sources: [] })) as never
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

  test('without a request: ONE chart (the duplicates dropped), a bar sorted descending, identical on chat, regenerate and continue', async () => {
    stub.text = ANSWER
    const persisted = await threeRoutes(`[fake:tool] títulos por time ${RUN}`)
    const first = persisted[0]!
    assert.equal(first.blocks.length, 1, 'three forms of one dataset keep one chart')
    assert.equal(first.blocks[0].chartType, 'bar')
    assert.deepEqual(first.blocks[0].series[0].data.map((d: Loose) => d.label).slice(0, 2), ['Palmeiras', 'Flamengo'])
    assert.doesNotMatch(first.content, /\{\{block:1\}\}/)
    for (const m of persisted.slice(1)) assert.deepEqual({ content: m.content, blocks: m.blocks }, { content: first.content, blocks: first.blocks })
  })

  test('with an explicit request in the prompt ("em linha"): the requested form wins on all three routes, taken from the user text', async () => {
    stub.text = ANSWER
    const persisted = await threeRoutes(`[fake:tool] faça um gráfico em linha dos títulos ${RUN}`)
    for (const m of persisted) {
      assert.equal(m.blocks.length, 1)
      assert.equal(m.blocks[0].chartType, 'line', 'explicit_request reached extractPrismBlocks on this route')
    }
  })

  test('an explicit request the model writes itself (in the ANSWER text) is not the user asking', async () => {
    stub.text = `Vou fazer um gráfico de pizza.\n\n${chart('line')}`
    const persisted = await threeRoutes(`[fake:tool] títulos por time, sem pedido de forma ${RUN}`)
    for (const m of persisted) assert.equal(m.blocks[0].chartType, 'bar')
  })
})
