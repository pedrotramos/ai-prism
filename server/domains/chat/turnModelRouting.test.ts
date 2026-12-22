// Smart-routing wiring in the turn (v2-scope routing T4), on the real Express app, the fake AI Gateway and the local pgvector
// Postgres. The OpenJev router call (System One, the `tier` + `reasoning` questions) is answered by a mocked global fetch, so
// nothing leaves the machine and every call is counted; the intent router's own System One requests pass through untouched.
//
// Covers: the three routes in parity (/api/chat, /continue, /regenerate), `on` + `auto` using the decided model and effort,
// an explicit model making no router call (call count), shadow adding no awaited latency (a hung router), headless turns never
// routed, the `model_route` record persisted and returned by listMessages, the ledger kind `model_route` dropped on cancel, and
// a telemetry event with no prompt or answer text. Without the database these are SKIPPED with the reason; CI runs --fail-on-skip.
//
//   node --test server/domains/chat/turnModelRouting.test.ts
import { sseData } from '../../../shared/sse.ts'
import test, { before, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import pg from 'pg'
import { trace, context, ROOT_CONTEXT } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { startFakeGateway } from '../../../scripts/fake-gateway.mjs'

type Loose = any

class AlsContextManager {
  #als = new AsyncLocalStorage()
  active() {
    return this.#als.getStore() ?? ROOT_CONTEXT
  }
  with(ctx: Loose, fn: Loose, thisArg: Loose, ...args: Loose[]) {
    return this.#als.run(ctx, () => fn.call(thisArg, ...args))
  }
  bind(_ctx: Loose, target: Loose) {
    return target
  }
  enable() {
    return this
  }
  disable() {
    return this
  }
}
context.setGlobalContextManager(new AlsContextManager() as Loose)
const exporter = new InMemorySpanExporter()
trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }))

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
delete env.MODEL_ROUTER
delete env.MODEL_ROUTER_ENDPOINT
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME
delete env.DATABRICKS_APP_PORT
delete env.DATABRICKS_APP_URL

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
const db = { ...(await import('../../db/messages.ts')), ...(await import('../../db/sessions.ts')) }
const usage = await import('../../usage.ts')
const { withRunIdentity } = await import('../../runIdentity.ts')

const RUN = randomUUID().slice(0, 8)
const USER = `route-a-${RUN}@test.invalid`
const SP = 'sp-token-not-a-user'
const MODEL = 'databricks-claude-sonnet-5-5' // what the client sends when it picks a model itself
const COMPLEX = 'databricks-gpt-6-1-sol' // openai param: the effort is a plain `reasoning_effort` on the wire
const BALANCED = 'databricks-claude-sonnet-5-5'
const FAST = 'databricks-claude-haiku-5-5'
const ENDPOINT = 'system.ai.openjev-qwen35-4b'

let server: Loose
let base = ''

// ---- the mocked OpenJev router: the global fetch, for `tier` + `reasoning` System One requests only ------------------------
const realFetch = globalThis.fetch
const routerCalls: Loose[] = []
let routerImpl: (body: Loose, init: Loose) => Promise<Response> = async () => new Response('{}', { status: 500 })
globalThis.fetch = (async (u: Loose, init: Loose) => {
  if (String(u).endsWith('/ai-gateway/typesafe/v1/systemone')) {
    let body: Loose = null
    try {
      body = JSON.parse(String(init?.body || '{}'))
    } catch {
      // not ours
    }
    if (body?.questions && 'tier' in body.questions) {
      routerCalls.push(body)
      return routerImpl(body, init)
    }
  }
  return realFetch(u, init)
}) as typeof fetch

const probs = (keys: string[], pick: string, p: number) => Object.fromEntries(keys.map((k) => [k, k === pick ? p : (1 - p) / (keys.length - 1)]))
const verdict = (tier: string, level: string, tc = 0.9, rc = 0.9) =>
  new Response(
    JSON.stringify({
      model: 'ep',
      usage: { input_tokens: 900, output_tokens: 0 },
      answers: {
        tier: { type: 'choice', choice: tier, confidence: tc, probabilities: probs(['complex', 'balanced', 'fast'], tier, tc) },
        reasoning: { type: 'choice', choice: level, confidence: rc, probabilities: probs(['none', 'low', 'medium', 'high'], level, rc) },
      },
    }),
    { status: 200 }
  )
/** A router that never answers until its signal aborts (the 1 s cap) or `release()`. `settled` flips when it ends. */
function hungRouter() {
  const h = { settled: false, release: () => {} }
  routerImpl = (_b, init) =>
    new Promise<Response>((resolve, reject) => {
      h.release = () => {
        h.settled = true
        resolve(verdict('fast', 'none'))
      }
      init?.signal?.addEventListener('abort', () => {
        h.settled = true
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      })
    })
  return h
}

const POLICY_ON = { mode: 'on', tiers: { complex: COMPLEX, balanced: BALANCED, fast: FAST } }
let policy: Loose = POLICY_ON
const realGetPolicy = (turn.turnDeps as Loose).getRoutingPolicy
;(turn.turnDeps as Loose).getRoutingPolicy = async () => policy

function reset(mode: 'off' | 'shadow' | 'on' = 'on') {
  routerCalls.length = 0
  policy = { ...POLICY_ON, mode }
  routerImpl = async () => verdict('complex', 'high')
}

// ---- HTTP helpers --------------------------------------------------------------------------------------------------------
const as = (email: string, init: Loose = {}) => ({ ...init, headers: { ...(init.headers || {}), 'x-forwarded-email': email } })
const parseSse = (text: string) =>
  text
    .split('\n\n')
    .map((b) => sseData(b)).filter((d) => d !== null).map((d) => JSON.parse(d as string))
async function readTurn(res: Response): Promise<Loose> {
  const type = res.headers.get('content-type') || ''
  if (res.status === 200 && type.includes('text/event-stream')) return { status: 200, events: parseSse(await res.text()) }
  return { status: res.status, body: await res.json().catch(() => null) }
}
const chat = (payload: Loose, init: Loose = {}) => {
  const form = new FormData()
  form.append('payload', JSON.stringify({ model: MODEL, enabledTools: [], ...payload }))
  return fetch(`${base}/api/chat`, as(USER, { method: 'POST', body: form, ...init })).then(readTurn)
}
const postTurn = (path: string, body: Loose = {}, init: Loose = {}) =>
  fetch(`${base}${path}`, as(USER, { method: 'POST', body: JSON.stringify({ model: MODEL, enabledTools: [], ...body }), ...init, headers: { 'content-type': 'application/json' } })).then(readTurn)
const cont = (sessionId: string, body?: Loose) => postTurn(`/api/sessions/${sessionId}/continue`, body)
const regen = (sessionId: string, messageId: string, body?: Loose) => postTurn(`/api/sessions/${sessionId}/messages/${messageId}/regenerate`, body)

async function query(sql: string, params?: unknown[]): Promise<Loose[]> {
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await c.connect()
  try {
    return (await c.query(sql, params)).rows
  } finally {
    await c.end()
  }
}
async function messages(sessionId: string): Promise<Loose[]> {
  const res = await fetch(`${base}/api/sessions/${sessionId}/messages`, as(USER))
  return (await res.json()).messages
}
const lastAssistant = async (sessionId: string) => [...(await messages(sessionId))].reverse().find((m) => m.role === 'assistant')
async function appendUserMessage(sessionId: string, content: string) {
  await query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', $2)`, [sessionId, content])
}
const lastUser = (body: Loose) => {
  const m = [...(body?.messages || [])].reverse().find((x: Loose) => x.role === 'user')
  return typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content || '')
}
/** The turn's streamed model rounds whose current user message contains `marker`. */
const roundsFor = (marker: string) => gw.requests.filter((r: Loose) => r.path === '/serving-endpoints/chat/completions' && r.body?.stream && lastUser(r.body).includes(marker))
async function waitFor(fn: () => unknown, { timeoutMs = 5000, stepMs = 20 } = {}) {
  const until = Date.now() + timeoutMs
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > until) return v
    await new Promise((r) => setTimeout(r, stepMs))
  }
}
const routeRows = (sessionId: string) => query(`SELECT kind, model, prompt_tokens FROM usage_ledger WHERE session_id = $1 AND kind = 'model_route'`, [sessionId])

/** A chat with one answered exchange, on an explicit model (so it never calls the router). */
async function newSession(): Promise<string> {
  const keep = policy
  policy = { ...POLICY_ON, mode: 'off' }
  try {
    const r = await chat({ prompt: `Responda apenas OK. (${RUN})` })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
  } finally {
    policy = keep
  }
}

before(async () => {
  if (SKIP) return
  const { app }: Loose = await import('../../index.ts')
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve)
  })
  base = `http://127.0.0.1:${server.address().port}`
})
after(async () => {
  globalThis.fetch = realFetch
  ;(turn.turnDeps as Loose).getRoutingPolicy = realGetPolicy
  if (SKIP) return
  await new Promise((r) => {
    server?.close(r)
    server?.closeAllConnections()
  })
  await gw?.close()
  await query(`DELETE FROM usage_ledger WHERE user_email = $1`, [USER]).catch(() => {})
  await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [USER]).catch(() => {})
})

describe('model routing in the turn', { skip: SKIP }, () => {
  test('new Auto chats persist the Auto sentinel on the session for reload', async () => {
    reset('on')
    const marker = `session-model-auto-${RUN}`
    const r = await chat({ prompt: `Responda OK ${marker}`, model: 'auto' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const sessionId = String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
    const session = (await query(`SELECT model FROM chat_sessions WHERE id = $1`, [sessionId]))[0]
    assert.equal(session?.model, 'auto', 'the next turn after reload must still use routing')
  })

  test('a new chat with an explicit model persists that model, not the sentinel', async () => {
    reset('on')
    const r = await chat({ prompt: `Responda OK explicit-${RUN}`, model: MODEL })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const sessionId = String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
    const session = (await query(`SELECT model FROM chat_sessions WHERE id = $1`, [sessionId]))[0]
    assert.equal(session?.model, MODEL)
  })

  test('a request with NO model is Auto while routing is available: the router decides and the chat keeps the sentinel', async () => {
    reset('on')
    const r = await chat({ prompt: `Responda OK nomodel-${RUN}`, model: undefined })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(routerCalls.length, 1, 'one router request for a turn with no model')
    assert.ok(r.events.find((e: Loose) => e.type === 'model_route'), 'the client is told the routed model')
    const sessionId = String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
    const session = (await query(`SELECT model FROM chat_sessions WHERE id = $1`, [sessionId]))[0]
    assert.equal(session?.model, 'auto')
  })

  test('a request with NO model while routing is off keeps today\'s default and calls no router', async () => {
    reset('off')
    const r = await chat({ prompt: `Responda OK nomodel-off-${RUN}`, model: undefined })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(routerCalls.length, 0)
    assert.equal(r.events.find((e: Loose) => e.type === 'model_route'), undefined)
    const sessionId = String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
    const session = (await query(`SELECT model FROM chat_sessions WHERE id = $1`, [sessionId]))[0]
    assert.equal(session?.model, MODEL)
  })

  test('manual compaction resolves Auto to the catalog default without invoking routing', async () => {
    reset('on')
    const sessionId = await newSession()
    const before = routerCalls.length
    const res = await fetch(`${base}/api/sessions/${sessionId}/compact`, as(USER, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'auto' }),
    }))
    assert.equal(res.status, 200, await res.text())
    assert.equal(routerCalls.length, before, 'compaction is not a routed turn')
    const row = (await query(`SELECT model FROM chat_compactions WHERE session_id = $1 ORDER BY id DESC LIMIT 1`, [sessionId]))[0]
    assert.equal(row?.model, MODEL, 'unknown model sentinel resolves to the catalog default')
  })

  // one test per route: the same wiring, the same observable outcome
  for (const route of ['chat', 'continue', 'regenerate'] as const) {
    test(`${route}: mode on + model "auto" runs the decided model and effort, tells the client, and persists the record`, async () => {
      reset('on')
      const sessionId = await newSession()
      const marker = `auto-${route}-${RUN}`
      const prompt = `Planeje em várias etapas a migração do ${marker}`
      let r: Loose
      if (route === 'chat') r = await chat({ prompt, sessionId, model: 'auto' })
      else if (route === 'continue') {
        await appendUserMessage(sessionId, prompt)
        r = await cont(sessionId, { model: 'auto' })
      } else {
        await appendUserMessage(sessionId, prompt)
        await cont(sessionId) // answered on an explicit model; then regenerate that answer through the router
        routerCalls.length = 0
        const answer = await lastAssistant(sessionId)
        r = await regen(sessionId, answer.id, { model: 'auto' })
      }
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(routerCalls.length, 1, 'one router request for the turn')
      assert.deepEqual(Object.keys(routerCalls[0].questions).sort(), ['reasoning', 'tier'])

      // the model and effort the gateway was asked for
      const rounds = roundsFor(marker)
      assert.equal(rounds.length >= 1, true)
      const sent = rounds.at(-1).body
      assert.equal(sent.model, COMPLEX)
      assert.equal(sent.reasoning_effort, 'high')

      // the SSE event, before the tokens
      const ev = r.events.find((e: Loose) => e.type === 'model_route')
      assert.deepEqual(ev, { type: 'model_route', model: COMPLEX, tier: 'complex', reasoning: 'high' })
      assert.ok(r.events.indexOf(ev) < r.events.findIndex((e: Loose) => e.type === 'token'), 'before the first token')

      // the persisted record, returned by listMessages (GET /messages)
      const m = await lastAssistant(sessionId)
      assert.equal(m.model, COMPLEX)
      assert.equal(m.model_route.v, 1)
      assert.equal(m.model_route.mode, 'on')
      assert.equal(m.model_route.questions, 'r1')
      assert.equal(m.model_route.route, route)
      assert.equal(m.model_route.applied, true)
      assert.equal(m.model_route.decision.model, COMPLEX)
      assert.equal(m.model_route.decision.tier, 'complex')
      assert.equal(m.model_route.decision.reasoningEffort, 'high')
      assert.deepEqual(m.model_route.router, { endpoint: ENDPOINT, status: 'ok', ms: m.model_route.router.ms })
      assert.deepEqual(m.model_route.usage, { prompt_tokens: 900, completion_tokens: 0 })

      // ledger kind model_route, priced like intent_openjev
      assert.ok(await waitFor(async () => (await routeRows(sessionId)).length >= 1), 'a model_route ledger row')
      const row = (await routeRows(sessionId))[0]
      assert.equal(row.model, ENDPOINT)
      assert.equal(row.prompt_tokens, 900)
    })

    test(`${route}: an explicit model makes no router request in mode on (call count), runs as picked and keeps the user's effort`, async () => {
      reset('on')
      const sessionId = await newSession()
      const marker = `explicit-${route}-${RUN}`
      const prompt = `Planeje em várias etapas a migração do ${marker}`
      let r: Loose
      if (route === 'chat') r = await chat({ prompt, sessionId, model: FAST })
      else if (route === 'continue') {
        await appendUserMessage(sessionId, prompt)
        r = await cont(sessionId, { model: FAST })
      } else {
        await appendUserMessage(sessionId, prompt)
        await cont(sessionId)
        const answer = await lastAssistant(sessionId)
        r = await regen(sessionId, answer.id, { model: FAST })
      }
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(routerCalls.length, 0, 'not one router fetch')
      assert.equal(r.events.some((e: Loose) => e.type === 'model_route'), false)
      assert.equal(roundsFor(marker).at(-1).body.model, FAST)
      const m = await lastAssistant(sessionId)
      assert.equal(m.model, FAST)
      assert.equal(m.model_route?.applied ?? false, false)
      assert.equal(m.model_route?.router?.status ?? 'skipped', 'skipped')
      assert.equal((await routeRows(sessionId)).length, 0, 'no router cost')
    })

    test(`${route}: mode shadow never applies the verdict: the picked model runs, the record says applied:false`, async () => {
      reset('shadow')
      const sessionId = await newSession()
      const marker = `shadow-${route}-${RUN}`
      const prompt = `Planeje em várias etapas a migração do ${marker}`
      let r: Loose
      if (route === 'chat') r = await chat({ prompt, sessionId, model: FAST })
      else if (route === 'continue') {
        await appendUserMessage(sessionId, prompt)
        r = await cont(sessionId, { model: FAST })
      } else {
        await appendUserMessage(sessionId, prompt)
        await cont(sessionId)
        routerCalls.length = 0
        const answer = await lastAssistant(sessionId)
        r = await regen(sessionId, answer.id, { model: FAST })
      }
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(routerCalls.length, 1, 'shadow measures every interactive turn')
      assert.equal(r.events.some((e: Loose) => e.type === 'model_route'), false, 'no SSE event unless applied')
      const sent = roundsFor(marker).at(-1).body
      assert.equal(sent.model, FAST)
      assert.equal('reasoning_effort' in sent, false)
      const m = await lastAssistant(sessionId)
      assert.equal(m.model, FAST)
      assert.equal(m.model_route.mode, 'shadow')
      assert.equal(m.model_route.applied, false)
      assert.equal(m.model_route.decision.tier, 'complex', 'what it would have chosen')
      assert.equal(m.model_route.route, route)
    })
  }

  test('shadow adds no awaited latency: the model round starts while the router request is still hung', async () => {
    reset('shadow')
    const hung = hungRouter()
    const marker = `hung-${RUN}`
    const turnP = chat({ prompt: `Responda OK ${marker}`, model: FAST })
    const started = await waitFor(() => roundsFor(marker).length >= 1, { timeoutMs: 900 })
    assert.ok(started, 'the model round started')
    assert.equal(routerCalls.length, 1)
    assert.equal(hung.settled, false, 'the router request had not settled when the model round began')
    const r = await turnP
    assert.equal(r.status, 200)
    // the cap ended it: a timeout, never applied
    const sessionId = String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
    // the record is written after the commit, once the router's own cap ended it
    const m: Loose = await waitFor(async () => {
      const x = await lastAssistant(sessionId)
      return x?.model_route ? x : null
    })
    assert.ok(m, 'the late record is stored')
    assert.equal(m.model, FAST)
    assert.equal(m.model_route.router.status, 'timeout')
    assert.equal(m.model_route.applied, false)
    assert.equal(m.model_route.usage, null)
  })

  test('shadow, router answers after the commit: the record is stored onto the message and its ledger row follows', async () => {
    reset('shadow')
    const hung = hungRouter()
    const marker = `late-${RUN}`
    const turnP = chat({ prompt: `Responda OK ${marker}`, model: FAST })
    await waitFor(() => routerCalls.length >= 1)
    const r = await turnP // the answer committed while the router was still pending
    assert.equal(r.status, 200)
    assert.equal(hung.settled, false, 'the router had not answered at commit')
    const sessionId = String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
    const before = await lastAssistant(sessionId)
    assert.equal(before.model_route, null, 'saved without a record: nothing waited for it')
    assert.equal((await routeRows(sessionId)).length, 0, 'no ledger row without a record')
    hung.release()
    const m: Loose = await waitFor(async () => {
      const x = await lastAssistant(sessionId)
      return x?.model_route ? x : null
    })
    assert.ok(m, 'the record arrives after the fact')
    assert.equal(m.model_route.router.status, 'ok')
    assert.equal(m.model_route.applied, false)
    assert.equal(m.model_route.decision.tier, 'fast')
    assert.equal(m.model, FAST, 'the model that answered is untouched')
    assert.ok(await waitFor(async () => (await routeRows(sessionId)).length === 1), 'one ledger row, with the record')
  })

  test('shadow, router already answered at commit: the record is saved with the answer and the ledger row is buffered with the turn', async () => {
    reset('shadow')
    routerImpl = async () => verdict('balanced', 'low')
    const r = await chat({ prompt: `Responda OK early-${RUN}`, model: FAST })
    assert.equal(r.status, 200)
    const sessionId = String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
    const m = await lastAssistant(sessionId)
    assert.equal(m.model_route.router.status, 'ok', 'present on the first read')
    assert.equal(m.model_route.decision.tier, 'balanced')
    assert.ok(await waitFor(async () => (await routeRows(sessionId)).length === 1))
  })

  test('shadow does not wait for the router before committing the answer', async () => {
    reset('shadow')
    const hung = hungRouter()
    const marker = `commit-hung-${RUN}`
    const realCommit: Loose = turn.turnDeps.commitTurnAnswer
    let commitStartedWhileRouterPending = false
    turn.turnDeps.commitTurnAnswer = (...args: Loose[]) => {
      commitStartedWhileRouterPending = !hung.settled
      return realCommit(...args)
    }
    try {
      const r = await chat({ prompt: `Responda OK ${marker}`, model: FAST })
      assert.equal(r.status, 200)
      assert.equal(commitStartedWhileRouterPending, true, 'shadow commit must not await the router timeout')
    } finally {
      turn.turnDeps.commitTurnAnswer = realCommit
    }
  })

  test('mode on + auto with a router that fails falls back to Balanced with no effort field', async () => {
    reset('on')
    routerImpl = async () => new Response('boom', { status: 500 })
    const marker = `fallback-${RUN}`
    const r = await chat({ prompt: `Responda OK ${marker}`, model: 'auto' })
    assert.equal(r.status, 200)
    const sent = roundsFor(marker).at(-1).body
    assert.equal(sent.model, BALANCED)
    assert.equal('reasoning_effort' in sent, false)
    assert.equal('thinking' in sent, false)
    const m = await lastAssistant(String(r.events.find((e: Loose) => e.type === 'meta').sessionId))
    assert.equal(m.model_route.decision.source, 'fallback')
    assert.equal(m.model_route.router.status, 'error')
    assert.equal(m.model_route.applied, true)
  })

  test('mode off and the env kill-switch: no router request and no record, even with "auto"', async () => {
    reset('off')
    const a = await chat({ prompt: `Responda OK off-${RUN}`, model: 'auto' })
    assert.equal(a.status, 200)
    reset('on')
    env.MODEL_ROUTER = 'off'
    try {
      const b = await chat({ prompt: `Responda OK kill-${RUN}`, model: 'auto' })
      assert.equal(b.status, 200)
    } finally {
      delete env.MODEL_ROUTER
    }
    assert.equal(routerCalls.length, 0)
    const m = await lastAssistant(String(a.events.find((e: Loose) => e.type === 'meta').sessionId))
    assert.equal(m.model_route ?? null, null)
  })

  test('a headless (scheduled) turn is never routed, even in mode on', async () => {
    reset('on')
    const sessionId = String(await db.createSession(USER, SP, `agent · ${RUN}`, MODEL, '', []))
    await db.addMessage(USER, SP, { sessionId, role: 'user', content: `Responda OK headless-${RUN}`, attachments: null })
    const result = await withRunIdentity({ runAs: 'user' }, () =>
      usage.runWithUsageScope({ email: USER, token: SP, kind: 'scheduled', sessionId, tags: { agent_id: '7', agent_run_id: '42' } }, () =>
        turn.runTurnHeadless({
          email: USER,
          token: SP,
          requestId: `req-${RUN}`,
          sessionId,
          userText: `Responda OK headless-${RUN}`,
          opts: { model: MODEL, systemPrompt: '', reasoningEffort: null, toolRefs: [], lang: 'en' },
          signal: new AbortController().signal,
        })
      )
    )
    assert.equal(result.status, 'ok', JSON.stringify(result))
    assert.equal(routerCalls.length, 0)
    const m = [...(await db.listMessages(USER, SP, sessionId))].reverse().find((x: Loose) => x.role === 'assistant')
    assert.equal(m.model, MODEL)
    assert.equal(m.model_route ?? null, null)
    assert.equal((await routeRows(sessionId)).length, 0)
  })

  test('the model_route ledger row is dropped when the client cancels the turn', async (t: Loose) => {
    // the ATTACHED path: with the runner a disconnect detaches instead of cancelling (server/domains/chat/turnRunner.routes.test.ts); TURN_RUNNER=0 keeps this behaviour
    process.env.TURN_RUNNER = '0'
    t.after(() => delete process.env.TURN_RUNNER)
    reset('on')
    const sessionId = await newSession()
    const marker = `cancel-${RUN}`
    const hold = gw.hold((r: Loose) => r.body?.stream && lastUser(r.body).includes(marker))
    const ac = new AbortController()
    try {
      const first = chat({ prompt: `Planeje ${marker}`, sessionId, model: 'auto' }, { signal: ac.signal }).catch((e) => e)
      await hold.entered
      assert.equal(routerCalls.length, 1, 'the router answered before the model round')
      ac.abort()
      await first
      await hold.aborted
    } finally {
      hold.release()
    }
    // a following turn proves the lock is free and gives the ledger time to flush anything it would have written
    const next = await chat({ prompt: `Responda OK next-${RUN}`, sessionId })
    assert.equal(next.status, 200)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal((await routeRows(sessionId)).length, 0, 'no model_route row from the cancelled turn')
    const after = (await messages(sessionId)).filter((x: Loose) => String(x.content).includes(marker))
    assert.equal(after.every((x: Loose) => x.role === 'user'), true, 'no assistant row from the cancelled turn')
  })

  test('the model_router telemetry event carries decision metadata only: never the prompt or the answer', async () => {
    reset('on')
    exporter.reset()
    const marker = `SEGREDO-${RUN}`
    const r = await chat({ prompt: `Explique o plano ${marker} com detalhes`, model: 'auto' })
    assert.equal(r.status, 200)
    const answerText = r.events.filter((e: Loose) => e.type === 'token').map((e: Loose) => e.content ?? e.text ?? '').join('')
    const spans = await waitFor(() => {
      const s = exporter.getFinishedSpans().filter((x) => x.name === 'model_router')
      return s.length ? s : null
    })
    assert.ok(spans && (spans as Loose[]).length === 1, 'one model_router event per turn')
    const attrs = (spans as Loose[])[0].attributes
    assert.deepEqual(
      Object.keys(attrs).sort(),
      ['applied', 'explicit_model', 'floors', 'mode', 'ms', 'questions', 'reasoning', 'reasoning_confidence', 'route', 'source', 'status', 'tier', 'tier_confidence', 'tier_probabilities'].sort()
    )
    const flat = JSON.stringify(attrs)
    assert.equal(flat.includes(marker), false, 'no prompt text')
    if (answerText.trim()) assert.equal(flat.includes(answerText.trim().slice(0, 20)), false, 'no answer text')
    assert.equal(attrs.mode, 'on')
    assert.equal(attrs.route, 'chat')
    assert.equal(attrs.status, 'ok')
    assert.equal(attrs.applied, true)
    assert.equal(attrs.explicit_model, false)
    assert.equal(attrs.tier, 'complex')
  })
})
