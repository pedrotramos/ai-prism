// runner-t2 (v2-scope, design-runner.md §5): the three turn routes (chat, continue, regenerate) run DETACHED from the HTTP request, on the real
// server, the real Postgres (non-owner app role, RLS on) and the fake gateway. A disconnect is not a cancel; every frame is numbered; a reload
// re-attaches with Last-Event-ID; stop keeps the partial answer; one run per chat; TURN_RUNNER=0 restores the attached behaviour.
// Skipped without a local Postgres with pgvector.
//
//   PGPORT=<port> node --test server/domains/chat/turnRunner.routes.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { parseSseEvents } from '../../../shared/sse.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any // the fakes and the HTTP/SSE replies here are untyped JSON that the assertions probe field by field

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')
const MIGRATIONS = path.join(HERE, 'migrations')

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

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const A = `t2r-a-${stamp}@test.invalid`
const B = `t2r-b-${stamp}@test.invalid`
const MODEL = 'databricks-claude-sonnet-5-5'

function opts(database: string, user = SUPERUSER) {
  return { host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 }
}

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST as string) && env.ISOLATION_TEST_ANY_HOST !== '1') {
    return `PGHOST=${env.PGHOST} is not local (set ISOLATION_TEST_ANY_HOST=1 to use another test server)`
  }
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string; message?: string }).code || (e as { message?: string }).message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const quiet = { log() {}, warn() {}, info() {}, error() {}, debug() {} }

const createdDbs: string[] = []
async function superuser(sql: string, params: unknown[] = [], database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}

async function scratch() {
  const name = `t2r_db_${stamp}_${createdDbs.length + 1}`
  await superuser(`CREATE DATABASE ${name}`)
  createdDbs.push(name)
  const c = new pg.Client(opts(name))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') {
      await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    }
    const { migrateUp } = await import('../../db/migrate.ts')
    const { applyAppGrants } = await import('../../db/grants.ts')
    await migrateUp(c, { log: quiet })
    await applyAppGrants(c, { role: APP_ROLE, log: quiet } as Loose)
  } finally {
    await c.end().catch(() => {})
  }
  return name
}

let DB!: string // assigned below unless the suite is skipped
let raw!: pg.Client
let gw: Loose
let server: Loose
let base: string
if (!SKIP) {
  DB = await scratch()
  raw = new pg.Client(opts(DB))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  env.PGDATABASE = DB
  env.PGUSER = APP_ROLE
  const { startFakeGateway } = await import('../../../scripts/fake-gateway.mjs')
  gw = await startFakeGateway({ port: 0 })
  env.DATABRICKS_HOST = gw.url
}
// pure modules load without a database
const { app } = await import('../../index.js')
if (!SKIP) {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve as () => void)
  })
  base = `http://127.0.0.1:${server.address().port}`
}

after(async () => {
  if (server) {
    await new Promise((r) => {
      server.close(r)
      server.closeAllConnections()
    })
  }
  await gw?.close()
  await raw?.end().catch(() => {})
  if (SKIP) return
  for (const name of createdDbs) {
    await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]).catch(() => {})
    await superuser(`DROP DATABASE IF EXISTS ${name}`).catch(() => {})
  }
})

const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows

function as(email: string, init: Loose = {}) {
  return { ...init, headers: { ...(init.headers || {}), 'x-forwarded-email': email } }
}
async function call(method: string, p: string, email: string, body?: unknown) {
  const init = as(email, { method, headers: {} })
  if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers['content-type'] = 'application/json'
  }
  const res = await fetch(`${base}${p}`, init)
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, body: json }
}

function parseSse(text: string): Loose[] {
  return text
    .split('\n\n')
    .map((b) => b.split('\n').find((l) => l.startsWith('data: ')))
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l!.slice(6))
      } catch {
        return null
      }
    })
    .filter(Boolean)
}
async function chat(email: string, payload: Loose, init: Loose = {}) {
  const form = new FormData()
  form.append('payload', JSON.stringify({ model: MODEL, enabledTools: [], ...payload }))
  const res = await fetch(`${base}/api/chat`, as(email, { method: 'POST', body: form, ...init }))
  const type = res.headers.get('content-type') || ''
  if (res.status === 200 && type.includes('text/event-stream')) return { status: 200, events: parseSse(await res.text()) }
  return { status: res.status, body: await res.json().catch(() => null) }
}
// prompt caching merges the system messages into one array of text parts
const textOf = (c: Loose): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: Loose) => (typeof p?.text === 'string' ? p.text : '')).join('') : JSON.stringify(c ?? ''))
const lastUser = (body: Loose) => textOf([...(body?.messages || [])].reverse().find((m: Loose) => m.role === 'user')?.content)
async function waitFor<T>(fn: () => T | Promise<T>, { timeoutMs = 3000, stepMs = 20 } = {}) {
  const end = Date.now() + timeoutMs
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) return v
    await new Promise((r) => setTimeout(r, stepMs))
  }
}


// ---- helpers: an incremental SSE reader ------------------------------------------------------------------------

type Frame = { id: number | null; event: Loose }
const parseFrames = (text: string): Frame[] => parseSseEvents(text)
/** Opens a stream and reads it incrementally; abort() is the browser going away. */
async function openStream(url: string, init: Loose) {
  const ac = new AbortController()
  const res = await fetch(url, { ...init, signal: ac.signal })
  const type = res.headers.get('content-type') || ''
  const reader = type.includes('text/event-stream') ? res.body!.getReader() : null
  const dec = new TextDecoder()
  let text = ''
  let done = false
  const pump = (async () => {
    if (!reader) return
    try {
      for (;;) {
        const r = await reader.read()
        if (r.done) break
        text += dec.decode(r.value, { stream: true })
      }
    } catch {
      // aborted
    }
    done = true
  })()
  return {
    res,
    ac,
    get text() {
      return text
    },
    frames: () => parseFrames(text),
    abort: () => ac.abort(),
    finished: () => pump,
    isDone: () => done,
    async until(pred: (f: Frame[]) => boolean, ms = 5000) {
      return waitFor(() => pred(parseFrames(text)), { timeoutMs: ms })
    },
  }
}
const chatInit = (email: string, payload: Loose) => {
  const form = new FormData()
  form.append('payload', JSON.stringify({ model: MODEL, enabledTools: [], uiLang: 'en', ...payload }))
  return as(email, { method: 'POST', body: form })
}
const jsonInit = (email: string, method: string, body: Loose = {}) => as(email, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: MODEL, uiLang: 'en', ...body }) })
const heldMatch = (marker: string) => (r: Loose) => r.path === '/serving-endpoints/chat/completions' && r.body?.stream && lastUser(r.body).includes(marker)
const runRow = async (sessionId: string) => (await q(`SELECT id, status, error_code, message_id, last_seq, route FROM turn_runs WHERE session_id = $1 ORDER BY started_at DESC LIMIT 1`, [sessionId]))[0]
const assistantRows = (sessionId: string) => q(`SELECT id, content FROM chat_messages WHERE session_id = $1 AND role = 'assistant' ORDER BY id`, [sessionId])

/** A finished chat for the continue/regenerate routes: returns { sessionId, assistantId }. */
async function seedChat(email: string, marker: string) {
  const r = await chat(email, { prompt: `${marker} seed` })
  assert.equal(r.status, 200)
  const sessionId = String(r.events!.find((e) => e.type === 'meta')!.sessionId)
  const assistantId = String((await assistantRows(sessionId))[0].id)
  return { sessionId, assistantId }
}

type Route = { name: string; start: (marker: string, arm?: () => void) => Promise<{ sessionId: string; stream: Awaited<ReturnType<typeof openStream>>; marker: string }> }
const ROUTES: Route[] = [
  {
    name: 'chat',
    async start(marker, arm) {
      arm?.()
      const stream = await openStream(`${base}/api/chat`, chatInit(A, { prompt: `${marker} go` }))
      return { sessionId: '', stream, marker }
    },
  },
  {
    name: 'continue',
    async start(marker, arm) {
      const { sessionId } = await seedChat(A, `seed-${stamp}`)
      await q(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', $2)`, [sessionId, `${marker} again`])
      arm?.()
      return { sessionId, stream: await openStream(`${base}/api/sessions/${sessionId}/continue`, jsonInit(A, 'POST')), marker }
    },
  },
  {
    name: 'regenerate',
    async start(marker, arm) {
      const { sessionId, assistantId } = await seedChat(A, marker)
      arm?.()
      return { sessionId, stream: await openStream(`${base}/api/sessions/${sessionId}/messages/${assistantId}/regenerate`, jsonInit(A, 'POST')), marker }
    },
  },
]
const sessionOf = async (r: { sessionId: string; stream: Awaited<ReturnType<typeof openStream>> }) => {
  if (r.sessionId) return r.sessionId
  await r.stream.until((f) => f.some((x) => x.event.type === 'meta'))
  return String(r.stream.frames().find((x) => x.event.type === 'meta')!.event.sessionId)
}

// ---- the three routes, one table ------------------------------------------------------------------------------

for (const route of ROUTES) {
  test(`${route.name}: a disconnect does not abort the gateway and the answer still commits (R27-1/3); the run ends succeeded with its message`, { skip: SKIP }, async () => {
    const marker = `disc-${route.name}-${stamp}`
    // the hold parks the held request after 4 chunks (role, 2 reasoning, the first text), seed requests pass: only the marker turn matches
    let hold!: ReturnType<typeof gw.hold>
    const before = gw.aborted.length
    const r = await route.start(marker, () => (hold = gw.hold(heldMatch(marker), { head: 4 })))
    await hold.entered
    const sessionId = await sessionOf(r)
    await r.stream.until((f) => f.some((x) => x.event.type === 'token'))
    r.stream.abort() // the tab closes
    await r.stream.finished()
    hold.release()
    const done = await waitFor(async () => (await runRow(sessionId))?.status === 'succeeded')
    assert.ok(done, JSON.stringify(await runRow(sessionId)))
    assert.deepEqual(gw.aborted.slice(before).filter((x: Loose) => lastUser(x.body).includes(marker)), [], 'the gateway call was never cancelled')
    const run = await runRow(sessionId)
    const rows = await assistantRows(sessionId)
    const last = rows[rows.length - 1]
    assert.match(last.content, /OK/, 'the answer was saved')
    assert.equal(String(run.message_id), String(last.id))
    assert.equal(run.route, route.name)
    // the events were persisted, so a reload can replay them
    const stored = (await q(`SELECT events FROM turn_events WHERE run_id = $1 ORDER BY seq_from`, [run.id])).flatMap((x) => x.events)
    assert.equal(stored[0].type, 'run')
    assert.ok(stored.some((e: Loose) => e.type === 'done'))
    assert.equal(stored.length, run.last_seq)
  })

  test(`${route.name}: every frame carries id: (1, 2, 3…), and the first is {type:'run', runId, seq:1}`, { skip: SKIP }, async () => {
    const marker = `ids-${route.name}-${stamp}`
    const r = await route.start(marker)
    await r.stream.finished()
    const frames = r.stream.frames()
    assert.ok(frames.length > 3)
    assert.deepEqual(frames.map((f) => f.id), frames.map((_, i) => i + 1))
    assert.equal(frames[0]!.event.type, 'run')
    assert.equal(frames[0]!.event.seq, 1)
    assert.match(frames[0]!.event.runId, /^[0-9a-f-]{36}$/)
    assert.equal(frames[frames.length - 1]!.event.type, 'done')
    assert.match(r.stream.text, /^retry: \d+\n\n/)
  })

  test(`${route.name}: POST /api/turns/:id/cancel keeps the partial answer with the turn_stopped notice, and the run ends cancelled`, { skip: SKIP }, async () => {
    const marker = `stop-${route.name}-${stamp}`
    let hold!: ReturnType<typeof gw.hold>
    const r = await route.start(marker, () => (hold = gw.hold(heldMatch(marker), { head: 4 })))
    await hold.entered
    const sessionId = await sessionOf(r)
    await r.stream.until((f) => f.some((x) => x.event.type === 'token'))
    const runId = r.stream.frames()[0]!.event.runId
    const c = await call('POST', `/api/turns/${runId}/cancel`, A)
    assert.equal(c.status, 202)
    assert.equal(c.body.state, 'cancelling')
    await r.stream.finished() // the stream ends (done, then the response closes)
    hold.release()
    assert.ok(await waitFor(async () => (await runRow(sessionId))?.status === 'cancelled'), JSON.stringify(await runRow(sessionId)))
    const rows = await assistantRows(sessionId)
    const last = rows[rows.length - 1]
    assert.match(last.content, /OK/, 'the partial text was kept')
    assert.match(last.content, /stopped/i, 'with the notice (uiLang en)')
    assert.equal(String((await runRow(sessionId)).message_id), String(last.id))
    // a stop is not a drop: `gone` stays false, so the turn's `finally` flushes its usage rows (flushTurnUsage), never dropTurnUsage; the gateway call
    // was aborted before it reported usage, so this fake turn has no row to show (the unit of what is flushed is covered by usage.test)
    // a second stop is a no-op, another user's stop is a 404
    assert.equal((await call('POST', `/api/turns/${runId}/cancel`, A)).body.state, 'not_running')
    assert.equal((await call('POST', `/api/turns/${runId}/cancel`, B)).status, 404)
  })
}

// ---- re-attach ------------------------------------------------------------------------------------------------

test('GET /api/turns/:id/events replays from Last-Event-ID with no gap and no repeat, then follows the live run to run_end; ?after= is the same; another user gets 404', { skip: SKIP }, async () => {
  const marker = `reattach-${stamp}`
  const hold = gw.hold(heldMatch(marker), { head: 4 })
  const first = await openStream(`${base}/api/chat`, chatInit(A, { prompt: `${marker} go` }))
  await hold.entered
  await first.until((f) => f.some((x) => x.event.type === 'token'))
  const seen = first.frames()
  const runId = seen[0]!.event.runId
  const sessionId = String(seen.find((x) => x.event.type === 'meta')!.event.sessionId)
  first.abort() // reload
  await first.finished()

  // the active-turn probe the client uses on mount
  const active = await call('GET', `/api/sessions/${sessionId}/turn`, A)
  assert.equal(active.status, 200)
  assert.equal(active.body.runId, runId)
  assert.equal(active.body.status, 'running')
  assert.equal(active.body.route, 'chat')
  assert.ok(Number.isInteger(active.body.lastSeq) && active.body.startedAt)
  assert.equal((await call('GET', `/api/sessions/${sessionId}/turn`, B)).status, 404, 'not another user’s')

  const k = 2
  const again = await openStream(`${base}/api/turns/${runId}/events`, as(A, { headers: { 'Last-Event-ID': String(k) } }))
  assert.equal(again.res.status, 200)
  await again.until((f) => f.length >= seen.length - k)
  hold.release()
  await again.finished()
  const frames = again.frames()
  assert.equal(frames[0]!.id, k + 1, 'starts right after the cursor')
  const numbered = frames.filter((f) => f.id !== null)
  assert.deepEqual(numbered.map((f) => f.id), numbered.map((_, i) => k + 1 + i), 'contiguous, no gap, no duplicate')
  assert.equal(frames[frames.length - 1]!.event.type, 'run_end')
  const cut = frames.findIndex((f) => f.event.type === 'replay_end')
  assert.ok(cut > 0 && frames.slice(0, cut).every((f) => f.id !== null), 'the replay_end frame (no id) follows the replayed events')
  assert.equal(frames[frames.length - 1]!.event.status, 'succeeded')
  assert.ok(numbered.some((f) => f.event.type === 'done'))
  // the replayed prefix equals what the first connection saw
  assert.deepEqual(numbered.slice(0, seen.length - k).map((f) => f.event), seen.slice(k).map((f) => f.event))

  // a finished run replays in full from after=0 and ends; ?after= works like the header
  const full = await openStream(`${base}/api/turns/${runId}/events?after=0`, as(A))
  await full.finished()
  assert.equal(full.frames()[0]!.id, 1)
  assert.equal(full.frames()[0]!.event.type, 'run')
  assert.equal((await call('GET', `/api/turns/${runId}/events`, B)).status, 404, 'another user gets 404, never the stream')
  assert.equal((await call('GET', `/api/turns/not-a-uuid/events`, A)).status, 404)
  assert.equal((await call('GET', `/api/sessions/${sessionId}/turn`, A)).status, 204, 'a succeeded run is not an active turn')
})

test('GET /api/sessions/:id/turn: a run that ended 1 minute ago other than succeeded is reported (so the client can say "interrupted"); older, or succeeded, is 204', { skip: SKIP }, async () => {
  const sid = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [A]))[0].id)
  const ins = (status: string, ago: string) =>
    q(`INSERT INTO turn_runs (owner_email, session_id, route, run_as, status, instance_id, lease_expires_at, finished_at) VALUES ($1, $2, 'chat', 'user', $3, 'other', now(), now() - $4::interval)`, [A, sid, status, ago])
  await ins('interrupted', '30 seconds')
  const r = await call('GET', `/api/sessions/${sid}/turn`, A)
  assert.equal(r.status, 200)
  assert.equal(r.body.status, 'interrupted')
  await q(`DELETE FROM turn_runs WHERE session_id = $1`, [sid])
  await ins('interrupted', '5 minutes')
  assert.equal((await call('GET', `/api/sessions/${sid}/turn`, A)).status, 204)
})

// ---- bg-turns: a turn the user left (backgrounded) finishes, is persisted in full, and shows up as unread until the chat is opened ----------------

for (const route of ROUTES) {
  test(`bg-turns ${route.name}: backgrounded + disconnected, the turn commits in full (message, usage_ledger), is listed unread for its owner only, and opening the chat clears it`, { skip: SKIP }, async () => {
    const marker = `bg-${route.name}-${stamp}`
    let hold!: ReturnType<typeof gw.hold>
    const r = await route.start(marker, () => (hold = gw.hold(heldMatch(marker), { head: 4 })))
    await hold.entered
    const sessionId = await sessionOf(r)
    await r.stream.until((f) => f.some((x) => x.event.type === 'token'))
    const runId = r.stream.frames()[0]!.event.runId
    // the user switches to another chat: the client says so, then drops the connection
    assert.equal((await call('POST', `/api/turns/${runId}/background`, A)).status, 204)
    assert.equal((await call('POST', `/api/turns/${runId}/background`, B)).status, 404, 'another user cannot touch the run (IDOR)')
    r.stream.abort()
    await r.stream.finished()
    // still running: not unread yet, but reported as running
    const mid = await call('GET', '/api/turns/unread', A)
    assert.equal(mid.status, 200)
    assert.deepEqual(mid.body.unread, [])
    assert.ok(mid.body.running.map(String).includes(sessionId))
    hold.release()
    assert.ok(await waitFor(async () => (await runRow(sessionId))?.status === 'succeeded'), JSON.stringify(await runRow(sessionId)))
    const rows = await assistantRows(sessionId)
    assert.match(rows[rows.length - 1].content, /OK/, 'the answer was saved in full')
    assert.ok((await q(`SELECT count(*)::int AS n FROM usage_ledger WHERE session_id = $1`, [sessionId]))[0].n >= 1, 'the ledger rows of the turn were written')
    // the cost footer reads the same ledger: the turn that was left shows its calls to its owner, as if they had stayed, and to nobody else
    const footer = await call('GET', `/api/usage/summary?sessionId=${sessionId}`, A)
    assert.equal(footer.status, 200)
    assert.ok(footer.body.session.usd > 0 && footer.body.session.byKind.chat.calls >= 1, JSON.stringify(footer.body.session))
    assert.equal(Number((await call('GET', `/api/usage/summary?sessionId=${sessionId}`, B)).body.session?.usd ?? 0), 0, 'another user sees none of it')
    const done = await call('GET', '/api/turns/unread', A)
    assert.deepEqual(done.body.unread.map((u: Loose) => ({ sessionId: String(u.sessionId), status: u.status })), [{ sessionId, status: 'succeeded' }])
    assert.deepEqual(Object.keys(done.body.unread[0]).sort(), ['sessionId', 'status'], 'ids and a status only: never message content')
    assert.deepEqual((await call('GET', '/api/turns/unread', B)).body.unread, [], 'another user sees nothing')
    // another user opening the chat clears nothing
    await call('POST', `/api/sessions/${sessionId}/turn/opened`, B)
    assert.equal((await call('GET', '/api/turns/unread', A)).body.unread.length, 1)
    assert.equal((await call('POST', `/api/sessions/${sessionId}/turn/opened`, A)).status, 204)
    assert.deepEqual((await call('GET', '/api/turns/unread', A)).body.unread, [])
  })
}

test('bg-turns: a turn that finished while the user watched it (never backgrounded) creates no unread; a failed backgrounded run is listed as failed; reopening a run clears the mark', { skip: SKIP }, async () => {
  const seen = await seedChat(A, `bgw-${stamp}`)
  assert.deepEqual((await call('GET', '/api/turns/unread', A)).body.unread.filter((u: Loose) => String(u.sessionId) === seen.sessionId), [])
  const sid = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [A]))[0].id)
  await q(`INSERT INTO turn_runs (owner_email, session_id, route, run_as, status, error_code, instance_id, lease_expires_at, finished_at, backgrounded_at) VALUES ($1, $2, 'chat', 'user', 'failed', 'model_error', 'other', now(), now(), now())`, [A, sid])
  const u = (await call('GET', '/api/turns/unread', A)).body.unread.filter((x: Loose) => String(x.sessionId) === sid)
  assert.deepEqual(u.map((x: Loose) => x.status), ['failed'])
  assert.equal((await call('POST', `/api/sessions/${sid}/turn/opened`, A)).status, 204)
  assert.deepEqual((await call('GET', '/api/turns/unread', A)).body.unread.filter((x: Loose) => String(x.sessionId) === sid), [])
  // a user-stopped run is not news
  await q(`INSERT INTO turn_runs (owner_email, session_id, route, run_as, status, instance_id, lease_expires_at, finished_at, backgrounded_at) VALUES ($1, $2, 'chat', 'user', 'cancelled', 'other', now(), now(), now())`, [A, sid])
  assert.deepEqual((await call('GET', '/api/turns/unread', A)).body.unread.filter((x: Loose) => String(x.sessionId) === sid), [])
})

// ---- busy and limit -------------------------------------------------------------------------------------------

test('409 turn_busy when a run of ANOTHER process holds the chat (the database says busy); GET /api/sessions/:id shows it busy; an expired lease does not block', { skip: SKIP }, async () => {
  const { sessionId } = await seedChat(A, `busy-${stamp}`)
  await q(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', 'unanswered')`, [sessionId])
  await q(`INSERT INTO turn_runs (owner_email, session_id, route, run_as, instance_id, lease_expires_at) VALUES ($1, $2, 'chat', 'user', 'another-replica', now() + interval '1 minute')`, [A, sessionId])
  const r = await call('POST', `/api/sessions/${sessionId}/continue`, A, { model: MODEL })
  assert.equal(r.status, 409)
  assert.equal(r.body.code, 'turn_busy')
  assert.equal(r.body.error, 'turn_in_flight', 'the code the client already understands')
  const s = await call('GET', `/api/sessions/${sessionId}`, A)
  assert.ok(s.body.busy, 'busy comes from the database, not only this process’s lock')
  // the other replica died: its lease lapses and the next turn recovers it and goes through
  await q(`UPDATE turn_runs SET lease_expires_at = now() - interval '1 second' WHERE session_id = $1`, [sessionId])
  const ok = await openStream(`${base}/api/sessions/${sessionId}/continue`, jsonInit(A, 'POST'))
  await ok.finished()
  assert.equal(ok.res.status, 200)
  assert.equal((await q(`SELECT status FROM turn_runs WHERE session_id = $1 AND instance_id = 'another-replica'`, [sessionId]))[0].status, 'interrupted')
})

test('429 turn_limit: past TURN_MAX_ACTIVE_PER_USER (3) live runs, a new turn is refused before anything streams', { skip: SKIP }, async () => {
  const email = `t2r-limit-${stamp}@test.invalid`
  const sids: string[] = []
  for (let i = 0; i < 3; i++) {
    const sid = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [email]))[0].id)
    sids.push(sid)
    await q(`INSERT INTO turn_runs (owner_email, session_id, route, run_as, instance_id, lease_expires_at) VALUES ($1, $2, 'chat', 'user', 'x', now() + interval '1 minute')`, [email, sid])
  }
  const r = await chat(email, { prompt: `limit ${stamp}` })
  assert.equal(r.status, 429)
  assert.equal(r.body.error, 'turn_limit')
  await q(`DELETE FROM turn_runs WHERE session_id = ANY($1)`, [sids])
})

// ---- the escape hatch -----------------------------------------------------------------------------------------

test('TURN_RUNNER=0 restores today’s attached behaviour: a disconnect aborts the gateway call, nothing is saved, no run row, no ids on the frames', { skip: SKIP }, async () => {
  env.TURN_RUNNER = '0'
  try {
    const marker = `off-${stamp}`
    const hold = gw.hold(heldMatch(marker))
    const before = gw.aborted.length
    const s = await openStream(`${base}/api/chat`, chatInit(A, { prompt: `${marker} go` }))
    await hold.entered
    s.abort()
    await s.finished()
    const seen = await Promise.race([hold.aborted, new Promise((r) => setTimeout(() => r(null), 3000))])
    hold.release()
    assert.ok(seen, 'the gateway saw the turn abort')
    assert.ok(gw.aborted.length > before)
    assert.equal((await q(`SELECT count(*)::int AS n FROM turn_runs r JOIN chat_sessions s ON s.id = r.session_id WHERE s.title LIKE $1`, [`%${marker}%`]))[0].n, 0)
    const full = await openStream(`${base}/api/chat`, chatInit(A, { prompt: `${marker}-2 go` }))
    await full.finished()
    assert.ok(full.frames().length > 3)
    assert.doesNotMatch(full.text, /^id: /m, 'the legacy stream has no ids')
  } finally {
    delete env.TURN_RUNNER
  }
})

// ---- D52: the trigger of the lazy maintenance -----------------------------------------------------------------

test('every authenticated request touches the lazy maintenance gate (only after the identity is accepted: see maintenance.test.ts); the gate is synchronous', { skip: SKIP }, async () => {
  const { setMaintenanceForTest } = await import('../../maintenance.ts')
  let touches = 0
  const prev = setMaintenanceForTest({ touch: () => void touches++ })
  try {
    assert.equal((await call('GET', '/api/sessions', A)).status, 200)
    assert.equal(touches, 1)
    assert.equal((await call('GET', '/api/sessions', A)).status, 200)
    assert.equal(touches, 2, 'the gate (not the middleware) decides whether a round starts')
  } finally {
    setMaintenanceForTest(prev)
  }
})


test('Q4: an expired OBO token is stored as token_expired, never as a generic model denial', { skip: SKIP }, async () => {
  const marker = `q4-${stamp}`
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url === `${gw.url}/serving-endpoints/chat/completions`) {
      return new Response('expired forwarded token', { status: 401, headers: { 'content-type': 'text/plain' } })
    }
    return originalFetch(input, init)
  }) as typeof fetch
  try {
    const r = await chat(A, { prompt: marker })
    assert.equal(r.status, 200)
    const sessionId = String(r.events!.find((e) => e.type === 'meta')!.sessionId)
    assert.ok(await waitFor(async () => (await runRow(sessionId))?.status === 'failed'))
    assert.equal((await runRow(sessionId)).error_code, 'token_expired')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('run storage failure refuses an untracked detached answer instead of silently bypassing replay guarantees', { skip: SKIP }, async () => {
  const email = `t2r-no-store-${stamp}@test.invalid`
  const marker = `no-store-${stamp}`
  const fn = `ai_prism.reject_runner_storage_${stamp}`
  const trigger = `reject_runner_storage_${stamp}`
  await raw.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN IF NEW.owner_email = '${email}' THEN RAISE EXCEPTION 'test run storage unavailable' USING ERRCODE = '58000'; END IF; RETURN NEW; END $fn$`)
  await raw.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON turn_runs FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
  let stream: Awaited<ReturnType<typeof openStream>> | null = null
  try {
    stream = await openStream(`${base}/api/chat`, chatInit(email, { prompt: marker }))
    await stream.until((frames) => frames.some((frame) => frame.event.type === 'done'))
    const sessionId = String(stream.frames().find((frame) => frame.event.type === 'meta')!.event.sessionId)
    assert.equal(gw.requests.some((request: Loose) => request.path === '/serving-endpoints/chat/completions' && request.body?.stream && lastUser(request.body).includes(marker)), false, 'without durable run storage the route must not invoke the model')
    assert.equal((await assistantRows(sessionId)).length, 0, 'the server must not commit an answer that cannot be replayed')
  } finally {
    stream?.abort()
    await stream?.finished()
    await raw.query(`DROP TRIGGER IF EXISTS ${trigger} ON turn_runs`)
    await raw.query(`DROP FUNCTION IF EXISTS ${fn}()`)
  }
})
