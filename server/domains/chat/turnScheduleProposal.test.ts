// Schedule proposal card, behavioural per route (sched-t6): chat, continue and regenerate each run a REAL turn through the real Express app (fake AI
// Gateway, local pgvector Postgres). On a turn that asks for a recurring task, `propose_schedule` is offered and the answer persists ONE
// `schedule-proposal` block; a trivial turn is not offered the tool; and NOTHING is written to `schedules` on any route (the click writes).
//
//   node --test server/domains/chat/turnScheduleProposal.test.ts          (SKIPPED with the reason when there is no Postgres)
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
env.SCHEDULES_ENABLED = '1'
// sched-intent: the turn offers the tool (and says so in the prompt) only while the admin's envelope is on; the engine's cache is what answers, so the test stands in for it
const { setEnvelopeProvider } = await import('../../scheduler/envelope.ts')
setEnvelopeProvider(() => true)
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

const RUN = randomUUID().slice(0, 8)
const USER = `schedturn-${RUN}@test.invalid`
const MODEL = 'databricks-claude-sonnet-5-5'

let server: Loose
let base = ''
const as = (init: Loose = {}) => ({ ...init, headers: { ...(init.headers || {}), 'x-forwarded-email': USER } })
const parseSse = (text: string) => text.split('\n\n').map((b) => sseData(b)).filter((d) => d !== null).map((d) => JSON.parse(d as string))
async function readTurn(res: Response): Promise<Loose> {
  const type = res.headers.get('content-type') || ''
  if (res.status === 200 && type.includes('text/event-stream')) return { status: 200, events: parseSse(await res.text()) }
  return { status: res.status, body: await res.json().catch(() => null) }
}
const ARGS = Buffer.from(JSON.stringify({ name: 'Weekly sales', prompt: 'Summarise last week sales by region', frequency: 'weekly', weekday: 1, hour: 8, minute: 0, tz: 'America/Sao_Paulo' })).toString('base64url')
const SCHED_PROMPT = (marker: string) => `toda segunda às 8h me mande um resumo das vendas ${marker} [fake:tool:propose_schedule][fake:args:${ARGS}]`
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
const roundsSince = (marker: string, from: number) => gw.requests.slice(from).filter((r: Loose) => r.path === '/serving-endpoints/chat/completions' && r.body?.stream && lastUser(r.body).includes(marker))

type RouteRun = { route: string; tools: string[]; tz: unknown; answer: Loose }
async function viaEachRoute(promptOf: (m: string) => string, extra: Loose = {}): Promise<RouteRun[]> {
  const mk = () => `m${randomUUID().slice(0, 10)}`
  const out: RouteRun[] = []
  const capture = async (route: string, marker: string, from: number, sid: string) => {
    const round = roundsSince(marker, from)[0]
    assert.ok(round, `${route}: the turn reached the gateway`)
    out.push({ route, tools: (round.body.tools || []).map((t: Loose) => t.function?.name), tz: null, answer: await lastAssistant(sid) })
  }
  {
    const marker = mk()
    const from = gw.requests.length
    const r = await chat({ prompt: promptOf(marker), ...extra })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    await capture('chat', marker, from, String(r.events.find((e: Loose) => e.type === 'meta').sessionId))
  }
  {
    const marker = mk()
    const first = await chat({ prompt: promptOf(marker) })
    const sid = String(first.events.find((e: Loose) => e.type === 'meta').sessionId)
    const a = await lastAssistant(sid)
    const from = gw.requests.length
    const r = await postTurn(`/api/sessions/${sid}/messages/${a.id}/regenerate`, extra)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    await capture('regenerate', marker, from, sid)
  }
  {
    const marker = mk()
    const seed = await chat({ prompt: `ok ${marker}-seed` })
    const sid = String(seed.events.find((e: Loose) => e.type === 'meta').sessionId)
    await query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', $2)`, [sid, promptOf(marker)])
    const from = gw.requests.length
    const r = await postTurn(`/api/sessions/${sid}/continue`, extra)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    await capture('continue', marker, from, sid)
  }
  return out
}
const proposalsOf = (answer: Loose): Loose[] => (answer.blocks || []).filter((b: Loose) => b?.type === 'schedule-proposal')
const scheduleCount = async () => Number((await query(`SELECT count(*)::int AS n FROM schedules WHERE owner_email = $1`, [USER]))[0].n)

describe('schedule proposal card, per turn route', { skip: SKIP }, () => {
  before(async () => {
    const { app }: Loose = await import('../../index.js')
    await new Promise((resolve: Loose) => {
      server = app.listen(0, '127.0.0.1', resolve)
    })
    base = `http://127.0.0.1:${(server.address() as Loose).port}`
  })
  after(async () => {
    await new Promise((r) => {
      server?.close(r)
      server?.closeAllConnections()
    })
    await gw?.close()
    await query(`DELETE FROM usage_ledger WHERE user_email = $1`, [USER]).catch(() => {})
    await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [USER]).catch(() => {})
  })

  test('a recurring-task turn: propose_schedule is offered and ONE proposal block is persisted on chat, regenerate and continue; nothing is written', async () => {
    const runs = await viaEachRoute(SCHED_PROMPT, { tz: 'America/Sao_Paulo' })
    assert.deepEqual(runs.map((r) => r.route), ['chat', 'regenerate', 'continue'])
    for (const r of runs) {
      assert.ok(r.tools.includes('propose_schedule'), `${r.route}: tool offered`)
      const p = proposalsOf(r.answer)
      assert.equal(p.length, 1, `${r.route}: one proposal block`)
      assert.equal(p[0].name, 'Weekly sales')
      assert.equal(p[0].refusal, undefined)
      assert.match(p[0].cadenceLabel, /segunda|Monday/i)
    }
    assert.equal(await scheduleCount(), 0, 'no schedule row exists without the click')
  })

  test('the browser zone sent in the body is the proposal\'s default on all three routes', async () => {
    const noTz = Buffer.from(JSON.stringify({ name: 'Daily', prompt: 'Summarise', frequency: 'daily', hour: 9, minute: 0 })).toString('base64url')
    const runs = await viaEachRoute((m) => `todo dia às 9h me mande um resumo ${m} [fake:tool:propose_schedule][fake:args:${noTz}]`, { tz: 'Europe/Madrid' })
    for (const r of runs) assert.equal(proposalsOf(r.answer)[0]?.cadence?.tz, 'Europe/Madrid', r.route)
  })

  test('the click, through the real app: the staged card is accepted by its id alone, once, for its owner only; the client\'s own text is never used', async () => {
    const first = (await viaEachRoute(SCHED_PROMPT))[0]!
    const card = proposalsOf(first.answer)[0]
    assert.ok(card?.proposalId, 'the persisted card carries the server id')
    const accept = (body: Loose, email = USER) =>
      fetch(`${base}/api/schedules/proposals/accept`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-email': email }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: (await r.json()) as Loose }))
    // another user's request with this id: indistinguishable from an unknown id
    assert.equal((await accept({ proposalId: card.proposalId }, `other-${RUN}@test.invalid`)).status, 404)
    assert.equal(await scheduleCount(), 0)
    // the owner, with a forged prompt and cadence in the body: the staged ones are used
    const ok = await accept({ proposalId: card.proposalId, prompt: 'forged prompt', cadence: { freq: 'hourly', minute: 0, tz: 'UTC' }, status: 'active' })
    assert.equal(ok.status, 201, JSON.stringify(ok.body))
    assert.equal(ok.body.status, 'paused_system') // no grant in this database
    assert.equal(ok.body.needsActivation, true)
    const row = (await query(`SELECT k.prompt, k.name, s.cadence FROM schedules s JOIN schedule_contents k ON k.schedule_id = s.id WHERE s.owner_email = $1`, [USER]))[0]
    assert.equal(row.prompt, 'Summarise last week sales by region')
    assert.equal(row.cadence.freq, 'weekly')
    // a second click is the same schedule
    const again = await accept({ proposalId: card.proposalId })
    assert.deepEqual({ status: again.status, id: again.body.id, alreadyCreated: again.body.alreadyCreated }, { status: 200, id: ok.body.id, alreadyCreated: true })
    assert.equal(await scheduleCount(), 1)
    await query(`DELETE FROM schedules WHERE owner_email = $1`, [USER])
  })

  test('a trivial turn is not offered the tool, on any route', async () => {
    for (const r of await viaEachRoute((m) => `quanto é 2+2? ${m}`)) assert.ok(!r.tools.includes('propose_schedule'), `${r.route}: not offered`)
  })

  // ---- sched-intent: the phrasing that failed live, the capability line in the prompt, and the budget of a trivial turn ----
  const systemTextOf = (round: Loose) => (round.body.messages || []).filter((m: Loose) => m.role === 'system').map((m: Loose) => textOf(m.content)).join('\n')
  async function firstRound(prompt: string, marker: string) {
    const from = gw.requests.length
    const r = await chat({ prompt })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const round = roundsSince(marker, from)[0]
    assert.ok(round, 'the turn reached the gateway')
    return round
  }

  test('"Quero essa info toda hora cheia" after a lookup offers the tool and the prompt says scheduling is possible (on all phrasings the old regex missed)', async () => {
    for (const phrase of ['Busque o preço da ação a cada hora', 'Quero essa info toda hora cheia', 'Execute essa tarefa uma vez por hora', 'monitore o preço do ouro']) {
      const marker = `m${randomUUID().slice(0, 10)}`
      const round = await firstRound(`${phrase} ${marker}`, marker)
      assert.ok((round.body.tools || []).some((t: Loose) => (t.function?.name ?? t.name) === 'propose_schedule'), `${phrase}: tool offered`)
      const sys = systemTextOf(round)
      assert.match(sys, /propose_schedule/, `${phrase}: the prompt names the tool`)
      assert.match(sys, /NUNCA diga que não consegue agendar/, `${phrase}: the prompt forbids "I cannot schedule"`)
    }
  })

  test('envelope off: no tool, and the prompt tells the model an administrator must enable schedules instead of denying the capability', async () => {
    setEnvelopeProvider(() => false)
    try {
      const marker = `m${randomUUID().slice(0, 10)}`
      const round = await firstRound(`me avise toda segunda às 8h ${marker}`, marker)
      assert.ok(!(round.body.tools || []).some((t: Loose) => (t.function?.name ?? t.name) === 'propose_schedule'))
      assert.match(systemTextOf(round), /administrador precisa habilitar os agendamentos/)
    } finally {
      setEnvelopeProvider(() => true)
    }
  })

  test('budget: a trivial turn carries NO scheduling line and no schedule tool; the line costs only the turns that ask for one', async () => {
    const marker = `m${randomUUID().slice(0, 10)}`
    const round = await firstRound(`quanto é 2+2? ${marker}`, marker)
    const sys = systemTextOf(round)
    assert.doesNotMatch(sys, /propose_schedule|Agendamento:/)
    assert.ok(!(round.body.tools || []).some((t: Loose) => (t.function?.name ?? t.name) === 'propose_schedule'))
    const m2 = `m${randomUUID().slice(0, 10)}`
    const sched = systemTextOf(await firstRound(`a cada hora me diga a hora ${m2}`, m2))
    // the whole growth of a schedule turn also carries what ANY tool-bearing turn carries (the tool narration policy rides with the first tool): the scheduling line itself is what this change adds
    const line = sched.split('\n').find((l: string) => l.startsWith('Agendamento:')) ?? ''
    console.log(`# sched-intent budget: trivial turn system prompt ${sys.length} chars (delta 0 vs base: nothing added); the scheduling line is ${line.length} chars (~${Math.round(line.length / 3.6)} tokens), only on turns that ask for a schedule`)
    assert.ok(line.length > 0 && line.length < 900, `the scheduling line stays small (${line.length} chars)`)
  })
})
