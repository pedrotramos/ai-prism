// Item 34 (T1): the result refs of a Genie answer are persisted by the shared turn pipeline, identically on /chat, /continue, /regenerate and
// the headless run (capture lives in invokeTool, persistence in the tool trace). The tool is stubbed through turnDeps.invokeTool; a second
// test runs the REAL Genie One tool against a fixture MCP server and checks what it captures. The GET messages shape never carries the SQL.
//
//   node --test server/genieExport.turn.test.ts
//
// Without the database these are SKIPPED with the reason; CI runs --fail-on-skip.
import test, { before, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { startFakeGateway } from '../scripts/fake-gateway.mjs'

type Loose = any

const env = process.env
env.PGHOST ||= '127.0.0.1'
// The port comes ONLY from the environment (your own throwaway cluster, or the CI service). There is no default on purpose: a default
// would land this test on whatever listens there, possibly a database that is not a test one. Unset is an error, not a skip.
if (!env.PGPORT) throw new Error('PGPORT is not set: point this test at your own throwaway Postgres (see tests/run.mjs); it has no default port')
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
env.GENIE_FULL_EXPORT = 'on' // the feature is off unless exactly `on`; the tests that exercise it say so
env.LOCAL_PGVECTOR = '1'
env.APPKIT_BOOT = '1'
env.RATE_LIMIT_API_PER_MIN = '0'
env.RATE_LIMIT_TURNS_PER_MIN = '0'
delete env.CITATIONS
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME
delete env.DATABRICKS_APP_PORT
delete env.DATABRICKS_APP_URL
for (const k of ['WEB_SEARCH_DISABLED', 'WEB_SEARCH_BACKEND', 'WEB_SEARCH_MCP_SERVICE', 'WEB_SEARCH_CONNECTION', 'BRAVE_SEARCH_API_KEY', 'TAVILY_API_KEY', 'SEARXNG_URL']) delete env[k]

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
const db = await import('./db.ts')
const usage = await import('./usage.ts')
const { withRunIdentity } = await import('./runIdentity.ts')

const RUN = randomUUID().slice(0, 8)
const USER = `gx-a-${RUN}@test.invalid`
const MODEL = 'databricks-claude-sonnet-5-5'
const SP = 'sp-token-not-a-user'
const GENIE_REF = { kind: 'genie-one' }
const REFS = {
  deepLink: 'https://adb-1.example.com/genie/rooms/r/chats/c',
  items: [{ kind: 'genie-one', conversationId: 'c', responseId: 'r', itemId: 'q1', sql: `SELECT 'secret-${RUN}' AS a`, columns: [{ name: 'a', type: 'STRING' }], inlineRows: 5000, truncated: true, genieState: 'SUCCEEDED' }],
}
const realInvokeTool = turn.turnDeps.invokeTool

let server: Loose
let base = ''
const as = (email: string, init: Loose = {}) => ({ ...init, headers: { ...(init.headers || {}), 'x-forwarded-email': email } })
const parseSse = (text: string) => text.split('\n\n').map((f) => f.trim()).filter((f) => f.startsWith('data:')).map((f) => JSON.parse(f.slice(5).trim()))
async function readTurn(res: Response): Promise<Loose> {
  const type = res.headers.get('content-type') || ''
  if (res.status === 200 && type.includes('text/event-stream')) return { status: 200, events: parseSse(await res.text()) }
  return { status: res.status, body: await res.json().catch(() => null) }
}
function chat(email: string, payload: Loose) {
  const form = new FormData()
  form.append('payload', JSON.stringify({ model: MODEL, enabledTools: [], ...payload }))
  return fetch(`${base}/api/chat`, as(email, { method: 'POST', body: form })).then(readTurn)
}
const postTurn = (email: string, path: string, body: Loose = {}) =>
  fetch(`${base}${path}`, as(email, { method: 'POST', body: JSON.stringify({ model: MODEL, enabledTools: [], ...body }), headers: { 'content-type': 'application/json' } })).then(readTurn)
async function query(sql: string, params?: unknown[]): Promise<Loose[]> {
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await c.connect()
  try {
    return (await c.query(sql, params)).rows
  } finally {
    await c.end()
  }
}
const refsOf = (sid: string) =>
  query(`SELECT t.result_refs FROM chat_tool_calls t JOIN chat_messages m ON m.id = t.message_id WHERE m.session_id = $1 ORDER BY m.id, t.seq`, [sid]).then((r) => r.map((x) => x.result_refs))

describe('genie result refs on the turn routes', { skip: SKIP }, () => {
  before(async () => {
    const { app }: Loose = await import('./index.js')
    await new Promise((resolve: Loose) => {
      server = app.listen(0, '127.0.0.1', resolve)
    })
    base = `http://127.0.0.1:${(server.address() as Loose).port}`
    turn.turnDeps.invokeTool = (async () => ({ resultText: 'Resultado truncado em 50 linhas.', chartCandidates: [], resultRefs: REFS })) as never
  })
  after(async () => {
    turn.turnDeps.invokeTool = realInvokeTool
    await new Promise((r) => {
      server?.close(r)
      server?.closeAllConnections()
    })
    await gw?.close()
    await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [USER]).catch(() => {})
  })

  test('chat, regenerate and continue each persist result_refs on the tool call; the headless run does too', async () => {
    const first = await chat(USER, { prompt: `Responda OK (${RUN})` })
    assert.equal(first.status, 200, JSON.stringify(first.body))
    const sid = String(first.events.find((e: Loose) => e.type === 'meta').sessionId)
    const body = { enabledTools: [GENIE_REF] }
    const viaChat = await chat(USER, { prompt: `[fake:tool] consulte ${RUN}`, sessionId: sid, ...body })
    const msgs = ((await (await fetch(`${base}/api/sessions/${sid}/messages`, as(USER))).json()) as Loose).messages as Loose[]
    const assistant = [...msgs].reverse().find((m) => m.role === 'assistant')!
    const viaRegen = await postTurn(USER, `/api/sessions/${sid}/messages/${assistant.id}/regenerate`, body)
    await query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', $2)`, [sid, `[fake:tool] de novo ${RUN}`])
    const viaCont = await postTurn(USER, `/api/sessions/${sid}/continue`, body)
    for (const [name, r] of [['chat', viaChat], ['regenerate', viaRegen], ['continue', viaCont]] as const) assert.equal(r.status, 200, `${name}: ${JSON.stringify(r.body)}`)
    const stored = (await refsOf(sid)).filter(Boolean)
    assert.equal(stored.length, 3, 'one persisted ref set per route')
    for (const s of stored) assert.deepEqual(s, REFS)

    const headlessSid = String(await db.createSession(USER, SP, `agent · ${RUN}`, MODEL, '', []))
    await db.addMessage(USER, SP, { sessionId: headlessSid, role: 'user', content: `[fake:tool] consulte ${RUN}`, attachments: null })
    await withRunIdentity({ runAs: 'app_sp' }, () =>
      usage.runWithUsageScope({ email: USER, token: SP, kind: 'scheduled', sessionId: headlessSid, tags: { agent_id: '7', agent_run_id: '42' } }, () =>
        turn.runTurnHeadless({ email: USER, token: SP, requestId: `req-${randomUUID().slice(0, 6)}`, sessionId: headlessSid, userText: `[fake:tool] consulte ${RUN}`, opts: { model: MODEL, systemPrompt: 'Você é um agente.', reasoningEffort: null, toolRefs: ['genie-one'], lang: 'en' }, signal: new AbortController().signal })
      )
    )
    assert.deepEqual((await refsOf(headlessSid)).filter(Boolean), [REFS])
  })

  test('GET messages carries a summary of the refs (items, columns, rows, deep link) and NEVER the SQL; a stranger gets nothing of the chat', async () => {
    const first = await chat(USER, { prompt: `Responda OK (${RUN} b)` })
    const sid = String(first.events.find((e: Loose) => e.type === 'meta').sessionId)
    await chat(USER, { prompt: `[fake:tool] consulte ${RUN} b`, sessionId: sid, enabledTools: [GENIE_REF] })
    const res = await fetch(`${base}/api/sessions/${sid}/messages`, as(USER))
    const text = await res.text()
    assert.ok(!text.includes(`secret-${RUN}`), 'the SQL never reaches the client')
    const call = (JSON.parse(text).messages as Loose[]).flatMap((m) => m.tool_calls || []).find((t: Loose) => t.exportRefs)
    assert.ok(call, 'the tool call lists its export refs')
    assert.deepEqual(call.exportRefs, { deepLink: REFS.deepLink, items: [{ item: 0, columns: ['a'], inlineRows: 5000, truncated: true }] })
    const other = await fetch(`${base}/api/sessions/${sid}/messages`, as(`gx-b-${RUN}@test.invalid`))
    assert.ok(!(await other.text()).includes('exportRefs'))
  })

  test('D31: the messages payload offers the export (exportRefs) only when GENIE_FULL_EXPORT is exactly on; off, unset and garbage hide it, so the client shows no affordance', async () => {
    const first = await chat(USER, { prompt: `Responda OK (${RUN} switch)` })
    const sid = String(first.events.find((e: Loose) => e.type === 'meta').sessionId)
    await chat(USER, { prompt: `[fake:tool] consulte ${RUN} switch`, sessionId: sid, enabledTools: [GENIE_REF] })
    const exportRefsSeen = async () => {
      const text = await (await fetch(`${base}/api/sessions/${sid}/messages`, as(USER))).text()
      return (JSON.parse(text).messages as Loose[]).flatMap((m) => m.tool_calls || []).some((t: Loose) => t.exportRefs)
    }
    const saved = env.GENIE_FULL_EXPORT
    try {
      assert.equal(await exportRefsSeen(), true, 'on')
      for (const value of ['off', '', 'true', '1', 'garbage', undefined]) {
        if (value === undefined) delete env.GENIE_FULL_EXPORT
        else env.GENIE_FULL_EXPORT = value
        assert.equal(await exportRefsSeen(), false, `${JSON.stringify(value)} hides it`)
      }
      env.GENIE_FULL_EXPORT = ' ON '
      assert.equal(await exportRefsSeen(), true, 'back on')
    } finally {
      env.GENIE_FULL_EXPORT = saved
    }
  })

  test('the REAL Genie One tool captures the refs from the final structuredContent (query items, deep link) and probes each item with limit 1', async () => {
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
    const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js')
    const { z } = await import('zod')
    const http = await import('node:http')
    const tools = await import('./tools.ts')
    const probes: Loose[] = []
    let probeState: Loose = { ready: true, statement_state: 'SUCCEEDED' } // what genie_get_query_result says about Genie's own statement
    const httpServer = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', async () => {
        const mcp = new McpServer({ name: 'genie-one-fixture', version: '1.0.0' })
        const hostOf = `http://127.0.0.1:${(httpServer.address() as Loose).port}`
        mcp.registerTool('genie_ask', { inputSchema: { question: z.string(), conversation_id: z.string().optional() } }, async () => ({
          content: [{ type: 'text', text: 'Resultados truncados: 50 de 5000 linhas.' }],
          structuredContent: { status: 'COMPLETED', conversation_id: 'conv-x', response_id: 'resp-x', deep_link: `${hostOf}/genie/rooms/r/chats/c`, query_items: [{ item_id: 'q1', sql: 'SELECT a FROM t' }] },
        }))
        mcp.registerTool('genie_get_query_result', { inputSchema: { conversation_id: z.string(), response_id: z.string(), item_id: z.string(), limit: z.number().optional(), offset: z.number().optional() } }, async (a: Loose) => {
          probes.push(a)
          return { content: [{ type: 'text', text: 'ok' }], structuredContent: { columns: [{ name: 'a', type_text: 'STRING' }], total_row_count: 5000, truncated: true, ...probeState } }
        })
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
        res.on('close', () => {
          transport.close().catch(() => {})
          mcp.close().catch(() => {})
        })
        await mcp.connect(transport)
        await transport.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined)
      })
    })
    await new Promise<void>((resolve) => httpServer.listen({ port: 0, host: '127.0.0.1' }, resolve))
    const previousHost = env.DATABRICKS_HOST
    const previousUrl = env.GENIE_ONE_MCP_URL
    env.DATABRICKS_HOST = `http://127.0.0.1:${(httpServer.address() as Loose).port}`
    delete env.GENIE_ONE_MCP_URL
    try {
      const out: Loose = await tools.invokeTool('fixture-token', { kind: 'genie-one' } as never, { question: 'Todas as linhas' }, { email: USER })
      assert.equal(out.resultRefs.items.length, 1)
      assert.deepEqual(out.resultRefs.items[0], { kind: 'genie-one', conversationId: 'conv-x', responseId: 'resp-x', itemId: 'q1', sql: 'SELECT a FROM t', columns: [{ name: 'a', type: 'STRING' }], inlineRows: 5000, truncated: true, genieState: 'SUCCEEDED' })
      assert.equal(out.resultRefs.deepLink, `${env.DATABRICKS_HOST}/genie/rooms/r/chats/c`)
      assert.deepEqual(probes.map((p) => [p.item_id, p.limit]), [['q1', 1]])
      // I5: when Genie's own statement is not SUCCEEDED the item is not kept (its SQL is not stored); the deep link is
      probeState = { ready: false, statement_state: 'RUNNING' }
      const running: Loose = await tools.invokeTool('fixture-token', { kind: 'genie-one' } as never, { question: 'Outra' }, { email: USER })
      assert.deepEqual(running.resultRefs, { deepLink: `${env.DATABRICKS_HOST}/genie/rooms/r/chats/c`, items: [] })
      probeState = { ready: true, statement_state: 'FAILED' }
      const failed: Loose = await tools.invokeTool('fixture-token', { kind: 'genie-one' } as never, { question: 'Mais uma' }, { email: USER })
      assert.deepEqual(failed.resultRefs.items, [])
    } finally {
      env.DATABRICKS_HOST = previousHost
      if (previousUrl === undefined) delete env.GENIE_ONE_MCP_URL
      else env.GENIE_ONE_MCP_URL = previousUrl
      await new Promise<void>((r) => { httpServer.closeAllConnections(); httpServer.close(() => r()) })
    }
  })
})
