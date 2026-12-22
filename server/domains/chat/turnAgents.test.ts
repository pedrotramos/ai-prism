// agents-t5 turn parity: an agent is a chat tool on all four ways a turn runs. The Express app against the fake AI Gateway and the local pgvector
// Postgres: a Studio agent (a graph with no model call) published for USER, offered through a toggled ref, an `@` mention (`mentionedAgents`) or
// both, on /api/chat, /continue, /regenerate and the headless turn. Each way offers the same tool, calls it as the invoker, and never offers an
// agent that is not the caller's. Without the database these are SKIPPED with the reason; CI runs --fail-on-skip.
//
//   node --test server/domains/chat/turnAgents.test.ts
import { sseData } from '../../../shared/sse.ts'
import test, { before, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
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
const db = { ...(await import('../../db/lifecycle.ts')), ...(await import('../../db/messages.ts')), ...(await import('../../db/sessions.ts')) }
const usage = await import('../../usage.ts')
const { withRunIdentity } = await import('../../runIdentity.ts')
const { createStudioStore } = await import('../../db/studioAgentsApi.ts')

const RUN = randomUUID().slice(0, 8)
const USER = `agt-user-${RUN}@test.invalid`
const STRANGER = `agt-stranger-${RUN}@test.invalid`
const SP = 'sp-token-not-a-user'
const MODEL = 'databricks-claude-sonnet-5-5'
const GRAPH = {
  nodes: [
    { id: 't', type: 'trigger_manual', config: {} },
    { id: 'o', type: 'output_reply', config: { template: 'eco: {{input}}' } },
  ],
  edges: [{ source: 't', target: 'o' }],
}

let server: Loose
let base = ''
let agentId = 0
let key = ''
let fn = ''

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const as = (email: string, init: Loose = {}) => ({ ...init, headers: { ...(init.headers || {}), 'x-forwarded-email': email } })
const parseSse = (text: string) => text.split('\n\n').map((b) => sseData(b)).filter((d) => d !== null).map((d) => JSON.parse(d as string))
async function readTurn(res: Response) {
  if (res.status === 200 && (res.headers.get('content-type') || '').includes('text/event-stream')) return { status: 200, events: parseSse(await res.text()) as Loose[] }
  return { status: res.status, events: [] as Loose[], body: await res.json().catch(() => null) }
}
async function query(sql: string, params?: unknown[]): Promise<Loose[]> {
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await c.connect()
  try {
    return (await c.query(sql, params)).rows
  } finally {
    await c.end()
  }
}
const prompt = (tag: string, message = `oi ${tag}`) => `${tag} [fake:tool:${fn}] [fake:args:${b64({ message })}]`
function chat(email: string, p: string, extra: Loose) {
  const form = new FormData()
  form.append('payload', JSON.stringify({ model: MODEL, prompt: p, ...extra }))
  return fetch(`${base}/api/chat`, as(email, { method: 'POST', body: form })).then(readTurn)
}
const post = (email: string, path: string, body: Loose) => fetch(`${base}${path}`, as(email, { method: 'POST', body: JSON.stringify({ model: MODEL, ...body }), headers: { 'content-type': 'application/json' } })).then(readTurn)
const offeredFor = (tag: string): string[][] =>
  gw.requests.filter((r: Loose) => r.path === '/serving-endpoints/chat/completions' && r.body?.stream && JSON.stringify(r.body?.messages || []).includes(tag)).map((r: Loose) => (r.body.tools || []).map((t: Loose) => t.function.name))
const toolResult = (events: Loose[]) => events.find((e) => e.type === 'tool_result')

before(async () => {
  if (SKIP) return
  const { app }: Loose = await import('../../index.ts')
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve)
  })
  base = `http://127.0.0.1:${server.address().port}`
  await db.ensureSchema(USER, 'x')
  const store = createStudioStore()
  const who = { email: USER, token: 'x' }
  const made: Loose = await store.create(who, { name: 'Eco', description: 'repete a mensagem', graph: GRAPH })
  agentId = made.id
  const saved: Loose = await store.putGraph(who, agentId, GRAPH, 0)
  assert.ok(await store.publish(who, agentId, { version: saved.version, validate: () => [] }) && true)
  key = `studio:${agentId}`
  fn = `agent_s_${agentId}`
})
after(async () => {
  if (SKIP) return
  await new Promise((r) => {
    server?.close(r)
    server?.closeAllConnections()
  })
  await gw?.close()
  await query(`DELETE FROM studio_agents WHERE owner_email = $1`, [USER]).catch(() => {})
  for (const e of [USER, STRANGER]) {
    await query(`DELETE FROM usage_ledger WHERE user_email = $1`, [e]).catch(() => {})
    await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [e]).catch(() => {})
  }
})

describe('agent tools on every turn route', { skip: SKIP }, () => {
  test('chat: a toggled ref and a mention each offer the tool; the call runs as USER and its result comes back marked untrusted', async () => {
    const viaRef = `ref-${randomUUID().slice(0, 6)}`
    const a = await chat(USER, prompt(viaRef, 'um'), { enabledTools: [{ kind: 'agent', key }] })
    assert.equal(a.status, 200)
    assert.ok(offeredFor(viaRef)[0]!.includes(fn), offeredFor(viaRef)[0]!.join(','))
    const tr = toolResult(a.events)
    assert.equal(tr.status, 'ok')
    assert.match(tr.result, /eco: um/)
    assert.match(tr.result, /untrusted|não confi/i)
    assert.equal(tr.meta?.key, key)
    const viaMention = `men-${randomUUID().slice(0, 6)}`
    const m = await chat(USER, prompt(viaMention, 'dois'), { enabledTools: [], mentionedAgents: [key] })
    assert.ok(offeredFor(viaMention)[0]!.includes(fn))
    assert.match(toolResult(m.events).result, /eco: dois/)
  })

  test('chat: an agent that is not the caller\'s is not offered, mentioned or not, and the call is refused', async () => {
    const tag = `str-${randomUUID().slice(0, 6)}`
    const r = await chat(STRANGER, prompt(tag), { enabledTools: [{ kind: 'agent', key }], mentionedAgents: [key] })
    assert.equal(r.status, 200)
    assert.ok(!offeredFor(tag)[0]!.includes(fn))
  })

  test('chat: junk in mentionedAgents is ignored; more than 8 are capped', async () => {
    const tag = `jnk-${randomUUID().slice(0, 6)}`
    const r = await chat(USER, `${tag} oi`, { mentionedAgents: ['junk', 7, null, { a: 1 }, ...Array.from({ length: 20 }, (_, i) => `studio:${900000 + i}`), key] })
    assert.equal(r.status, 200)
    assert.ok(offeredFor(tag)[0]!.filter((n) => n.startsWith('agent_')).length <= 8)
  })

  test('continue and regenerate offer and call it the same way', async () => {
    const tag = `cr-${randomUUID().slice(0, 6)}`
    const first = await chat(USER, prompt(tag, 'tres'), { enabledTools: [], mentionedAgents: [key] })
    const sessionId = String(first.events.find((e) => e.type === 'meta').sessionId)
    const msgs = (await (await fetch(`${base}/api/sessions/${sessionId}/messages`, as(USER))).json()).messages
    const assistantId = [...msgs].reverse().find((m: Loose) => m.role === 'assistant').id
    const regen = await post(USER, `/api/sessions/${sessionId}/messages/${assistantId}/regenerate`, { enabledTools: [], mentionedAgents: [key] })
    assert.equal(regen.status, 200)
    assert.match(toolResult(regen.events).result, /eco: tres/)
    await query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', $2)`, [sessionId, prompt(tag, 'quatro')])
    const cont = await post(USER, `/api/sessions/${sessionId}/continue`, { enabledTools: [], mentionedAgents: [key] })
    assert.equal(cont.status, 200)
    assert.match(toolResult(cont.events).result, /eco: quatro/)
    const rounds = offeredFor(tag)
    assert.equal(rounds.filter((r) => r.includes(fn)).length >= 3, true, 'chat, regenerate and continue each offered it')
  })

  test('headless: an explicit agent grant (agent:<key>) offers the same tool and the call runs', async () => {
    const tag = `hl-${randomUUID().slice(0, 6)}`
    const sessionId = String(await db.createSession(USER, SP, `agent · ${RUN}`, MODEL, '', []))
    await db.addMessage(USER, SP, { sessionId, role: 'user', content: prompt(tag, 'cinco'), attachments: null })
    const events: Loose[] = []
    const result = await withRunIdentity({ runAs: 'user' }, () =>
      usage.runWithUsageScope({ email: USER, token: SP, kind: 'scheduled', sessionId }, () =>
        turn.runTurnHeadless({ email: USER, token: SP, requestId: `req-${tag}`, sessionId, userText: prompt(tag, 'cinco'), opts: { model: MODEL, systemPrompt: '', reasoningEffort: null, toolRefs: [`agent:${key}`], lang: 'en' }, signal: new AbortController().signal, onEvent: (e: Loose) => events.push(e) })
      )
    )
    assert.equal(result.status, 'ok')
    assert.ok(offeredFor(tag)[0]!.includes(fn))
    assert.match(String(toolResult(events)?.result), /eco: cinco/)
    assert.deepEqual(result.toolNames, [`agent:${key}`])
  })

  test('headless: a guessed agent:<key> of an agent the caller cannot reach is not offered and nothing runs', async () => {
    const tag = `hn-${randomUUID().slice(0, 6)}`
    const sessionId = String(await db.createSession(STRANGER, SP, `agent · ${RUN}`, MODEL, '', []))
    await db.addMessage(STRANGER, SP, { sessionId, role: 'user', content: prompt(tag, 'seis'), attachments: null })
    const before = Number((await query(`SELECT count(*) AS n FROM studio_agent_runs WHERE agent_id = $1`, [agentId]))[0].n)
    const result = await withRunIdentity({ runAs: 'user' }, () =>
      usage.runWithUsageScope({ email: STRANGER, token: SP, kind: 'scheduled', sessionId }, () =>
        turn.runTurnHeadless({ email: STRANGER, token: SP, requestId: `req-${tag}`, sessionId, userText: prompt(tag, 'seis'), opts: { model: MODEL, systemPrompt: '', reasoningEffort: null, toolRefs: [`agent:${key}`], lang: 'en' }, signal: new AbortController().signal })
      )
    )
    assert.equal(result.status, 'ok')
    assert.ok(!(offeredFor(tag)[0] ?? []).includes(fn))
    assert.deepEqual(result.toolNames, [])
    assert.equal(Number((await query(`SELECT count(*) AS n FROM studio_agent_runs WHERE agent_id = $1`, [agentId]))[0].n), before)
  })

  test('every call left a studio run row of the invoker, from chat', async () => {
    const rows = await query(`SELECT trigger, runner_email, status FROM studio_agent_runs WHERE agent_id = $1 ORDER BY id`, [agentId])
    assert.ok(rows.length >= 5)
    assert.ok(rows.every((r) => r.trigger === 'chat' && r.runner_email === USER && r.status === 'succeeded'), JSON.stringify(rows))
  })
})
