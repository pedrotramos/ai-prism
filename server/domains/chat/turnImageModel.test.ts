// Image-model guard, behavioural per route: chat, continue and regenerate each run a REAL turn through the real Express
// app (fake AI Gateway, local pgvector Postgres) whose body carries an explicit `imageModel`. The enabled image set is
// injected through turnDeps.imageModels (no org-wide DB writes). What the gateway receives is what is asserted:
//   - the explicit id is enabled           -> generate_image is offered, no notice
//   - the explicit id is disabled/unknown  -> generate_image is offered (fallback), a `notice` SSE event + the same line
//                                             persisted in the answer
//   - no image model is enabled            -> generate_image is NOT offered, no notice
//
//   node --test server/domains/chat/turnImageModel.test.ts          (SKIPPED with the reason when there is no Postgres)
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
delete env.IMAGE_GENERATION
for (const k of ['DATABRICKS_CLIENT_ID', 'DATABRICKS_CLIENT_SECRET', 'DATABRICKS_APP_NAME', 'DATABRICKS_APP_PORT', 'DATABRICKS_APP_URL']) delete env[k]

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
const { overridesWith } = { overridesWith: (...ids: string[]) => Object.fromEntries(ids.map((id, i) => [id, { endpointId: id, enabled: true, sortOrder: i }])) }

const RUN = randomUUID().slice(0, 8)
const USER = `imgturn-${RUN}@test.invalid`
const MODEL = 'databricks-claude-sonnet-5-5'
const ENABLED = 'databricks-gemini-3-1-flash-image'
const OTHER = 'databricks-gemini-3-1-pro-image'
const realDeps = turn.turnDeps.imageModels

let server: Loose
let base = ''
let enabledNow: Record<string, Loose> = {}
const as = (init: Loose = {}) => ({ ...init, headers: { ...(init.headers || {}), 'x-forwarded-email': USER } })
const parseSse = (text: string) => text.split('\n\n').map((b) => sseData(b)).filter((d) => d !== null).map((d) => JSON.parse(d as string))
async function readTurn(res: Response): Promise<Loose> {
  const type = res.headers.get('content-type') || ''
  if (res.status === 200 && type.includes('text/event-stream')) return { status: 200, events: parseSse(await res.text()) }
  return { status: res.status, body: await res.json().catch(() => null) }
}
const IMAGE_PROMPT = (marker: string) => `[fake:image] gere uma imagem de um gato vermelho ${marker}`
const chat = (payload: Loose) => {
  const form = new FormData()
  form.append('payload', JSON.stringify({ model: MODEL, ...payload }))
  return fetch(`${base}/api/chat`, as({ method: 'POST', body: form })).then(readTurn)
}
const postTurn = (path: string, body: Loose = {}) =>
  fetch(`${base}${path}`, as({ method: 'POST', body: JSON.stringify({ model: MODEL, ...body }), headers: { 'content-type': 'application/json' } })).then(readTurn)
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
const textOf = (c: Loose) => (typeof c === 'string' ? c : (c || []).map((p: Loose) => p?.text || '').join(''))
const lastUser = (body: Loose) => textOf([...(body?.messages || [])].reverse().find((x: Loose) => x.role === 'user')?.content)
const notices = (events: Loose[]) => events.filter((e: Loose) => e.type === 'notice')

const roundsSince = (marker: string, from: number) => gw.requests.slice(from).filter((r: Loose) => r.path === '/serving-endpoints/chat/completions' && r.body?.stream && lastUser(r.body).includes(marker))

type RouteRun = { route: string; events: Loose[]; tools: string[]; answer: Loose }
/**
 * The same image turn on the three routes, each with its OWN session and marker, and each route's tools and persisted
 * answer captured right after that route (before the next one starts).
 */
async function viaEachRoute(imageModel: unknown): Promise<RouteRun[]> {
  const mk = () => `m${randomUUID().slice(0, 10)}`
  const out: RouteRun[] = []
  const capture = async (route: string, marker: string, from: number, sid: string, events: Loose[]) => {
    const round = roundsSince(marker, from)[0]
    assert.ok(round, `${route}: the turn reached the gateway`)
    out.push({ route, events, tools: (round.body.tools || []).map((t: Loose) => t.function?.name), answer: await lastAssistant(sid) })
  }
  // chat
  {
    const marker = mk()
    const from = gw.requests.length
    const r = await chat({ prompt: IMAGE_PROMPT(marker), imageModel })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    await capture('chat', marker, from, String(r.events.find((e: Loose) => e.type === 'meta').sessionId), r.events)
  }
  // regenerate: its own session, answered once by chat (no imageModel) and then regenerated with the explicit one
  {
    const marker = mk()
    const first = await chat({ prompt: IMAGE_PROMPT(marker) })
    assert.equal(first.status, 200, JSON.stringify(first.body))
    const sid = String(first.events.find((e: Loose) => e.type === 'meta').sessionId)
    const a = await lastAssistant(sid)
    const from = gw.requests.length
    const r = await postTurn(`/api/sessions/${sid}/messages/${a.id}/regenerate`, { imageModel })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    await capture('regenerate', marker, from, sid, r.events)
  }
  // continue: an unanswered user message in its own session
  {
    const marker = mk()
    const seed = await chat({ prompt: `ok ${marker}-seed` })
    const sid = String(seed.events.find((e: Loose) => e.type === 'meta').sessionId)
    await query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', $2)`, [sid, IMAGE_PROMPT(marker)])
    const from = gw.requests.length
    const r = await postTurn(`/api/sessions/${sid}/continue`, { imageModel })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    await capture('continue', marker, from, sid, r.events)
  }
  return out
}

describe('image model guard, per turn route', { skip: SKIP }, () => {
  before(async () => {
    const { app }: Loose = await import('../../index.js')
    await new Promise((resolve: Loose) => {
      server = app.listen(0, '127.0.0.1', resolve)
    })
    base = `http://127.0.0.1:${(server.address() as Loose).port}`
    turn.turnDeps.imageModels = { listOverrides: async () => enabledNow, getSaved: async () => null }
  })
  after(async () => {
    turn.turnDeps.imageModels = realDeps
    await new Promise((r) => {
      server?.close(r)
      server?.closeAllConnections()
    })
    await gw?.close()
    await query(`DELETE FROM usage_ledger WHERE user_email = $1`, [USER]).catch(() => {})
    await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [USER]).catch(() => {})
  })

  test('an enabled explicit imageModel: the tool is offered on chat, regenerate and continue, and there is no notice', async () => {
    enabledNow = overridesWith(ENABLED, OTHER)
    for (const r of await viaEachRoute(OTHER)) {
      assert.ok(r.tools.includes('generate_image'), `${r.route}: generate_image offered`)
      assert.deepEqual(notices(r.events), [], `${r.route}: no notice`)
      assert.ok(!String(r.answer.content).includes('ℹ️'), `${r.route}: nothing appended to the answer`)
    }
  })

  test('a disabled (known) explicit imageModel: tool offered with the fallback, notice event + the same line in each route\'s own persisted answer', async () => {
    enabledNow = { [ENABLED]: { endpointId: ENABLED, enabled: true, sortOrder: 0 }, [OTHER]: { endpointId: OTHER, enabled: false } }
    const runs = await viaEachRoute(OTHER)
    assert.deepEqual(runs.map((r) => r.route), ['chat', 'regenerate', 'continue'])
    for (const r of runs) {
      assert.ok(r.tools.includes('generate_image'), `${r.route}: generate_image offered`)
      const n = notices(r.events)
      assert.equal(n.length, 1, `${r.route}: exactly one notice`)
      assert.equal(n[0].code, 'image_model_fallback')
      assert.equal(n[0].requested.id, OTHER)
      assert.match(n[0].requested.name, /\S/)
      assert.equal(n[0].used.id, ENABLED)
      assert.equal(n[0].used.name, 'Nano Banana 2')
      assert.ok(String(r.answer.content).includes(n[0].message), `${r.route}: the notice is persisted in this route's own answer`)
    }
  })

  test('an unknown explicit imageModel: fallback with a generic notice that never echoes the id, on all three routes', async () => {
    enabledNow = overridesWith(ENABLED)
    const hostile = 'old\n\n[click](https://attacker.example)'
    for (const r of await viaEachRoute(hostile)) {
      assert.ok(r.tools.includes('generate_image'), `${r.route}: generate_image offered`)
      const n = notices(r.events)
      assert.equal(n.length, 1, `${r.route}: exactly one notice`)
      assert.equal(n[0].requested.id, null)
      assert.doesNotMatch(JSON.stringify(n[0]), /attacker|click/)
      const content = String(r.answer.content)
      assert.ok(content.includes(n[0].message), `${r.route}: persisted`)
      assert.doesNotMatch(content, /attacker|\]\(|click/, `${r.route}: no untrusted text in the persisted answer`)
      assert.equal(content.split('\n\n').at(-1), n[0].message, `${r.route}: the notice is the last paragraph`)
    }
  })

  test('a non-string imageModel (object, number, array) completes the turn on all three routes: fallback tool, no notice, no crash', async () => {
    enabledNow = overridesWith(ENABLED)
    for (const bad of [{ id: 'x' }, 42, ['a', 'b']]) {
      for (const r of await viaEachRoute(bad)) {
        assert.ok(r.tools.includes('generate_image'), `${r.route} ${JSON.stringify(bad)}: generate_image offered`)
        assert.deepEqual(notices(r.events), [], `${r.route}: treated as absent, no notice`)
        assert.ok(!r.events.some((e: Loose) => e.type === 'error'), `${r.route}: no error event`)
        assert.ok(r.answer?.content, `${r.route}: answered`)
      }
    }
  })

  test('no enabled image model: the tool is omitted and there is no notice, on all three routes', async () => {
    enabledNow = { [ENABLED]: { endpointId: ENABLED, enabled: false }, [OTHER]: { endpointId: OTHER, enabled: false } }
    for (const r of await viaEachRoute('stale-picker-image-endpoint')) {
      assert.ok(!r.tools.includes('generate_image'), `${r.route}: generate_image omitted`)
      assert.deepEqual(notices(r.events), [], `${r.route}: no notice`)
    }
  })

  test('a notice is only for an image turn: a stale imageModel on a plain chat turn says nothing', async () => {
    enabledNow = overridesWith(ENABLED)
    const marker = `m${randomUUID().slice(0, 8)}`
    const r = await chat({ prompt: `explique o que é um gato ${marker}`, imageModel: 'stale-picker-image-endpoint' })
    assert.equal(r.status, 200)
    assert.deepEqual(notices(r.events), [])
  })
})
