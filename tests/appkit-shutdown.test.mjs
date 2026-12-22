// RS-5: SIGTERM with a turn in flight under AppKit (0.115.x lifecycle budget: 10 s per plugin,
// 15 s total, 2 s per closing phase). The bundled AppKit boot runs against a real Postgres, a
// workspace stand-in (SCIM /Me) in front of the fake AI Gateway, with the model stream HELD
// open mid-answer. On SIGTERM the process must exit by itself inside the 15 s budget (no
// SIGKILL), the client must receive an SSE `done`, the run must end `cancelled` and exactly one
// partial assistant row must be committed (turnRunner drain, keep-the-partial).
//
// Two scenarios: the model call honours the stop (the normal drain), and the model call IGNORES it
// (a test-only preload strips the AbortSignal from the gateway fetch, so the engine never finishes
// the turn): the drain deadline is reached and the runner's forced end must still leave one row, a
// `cancelled` run and a `done` frame, from ONE shutdown owner.
//   PGPORT=<own pg17> PGUSER=ai_prism PGPASSWORD=ai_prism PGDATABASE=ai_prism PGHOST=127.0.0.1 \
//     node --test tests/appkit-shutdown.test.mjs
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startFakeGateway } from '../scripts/fake-gateway.mjs'
import { disposableDbSkipReason } from './helpers/disposableDb.mjs'
import { requirePgPort } from './helpers/requirePgPort.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BUDGET_MS = 15_000
// An unset PGPORT is not "the default": the pg default 5432 is somebody's own Postgres. Outside CI the test names its database or does not run.
const noPort = (() => {
  if (process.env.CI) return ''
  try {
    requirePgPort(process.env)
    return ''
  } catch (e) {
    return `${e.message}; this test never falls back to the pg default 5432`
  }
})()
const skip = noPort || disposableDbSkipReason(process.env) || false
const work = mkdtempSync(path.join(tmpdir(), 'ai-prism-shutdown-'))
let distBuild = ''
const conn = (database) => ({ host: process.env.PGHOST || '127.0.0.1', port: Number(process.env.PGPORT), user: process.env.PGUSER || 'ai_prism', password: process.env.PGPASSWORD || 'ai_prism', database })
async function withClient(database, fn) {
  const pg = (await import('pg')).default
  const c = new pg.Client(conn(database))
  await c.connect()
  try {
    return await fn(c)
  } finally {
    await c.end()
  }
}
const BASE_DB = process.env.PGDATABASE || 'ai_prism'

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

/** SCIM /Me (AppKit's boot call) answered here; every other path goes to the fake gateway. */
async function startFront(gwUrl, email) {
  const srv = createServer((req, res) => void handle(req, res))
  const handle = async (req, res) => {
    if (req.url.startsWith('/api/2.0/preview/scim/v2/Me')) {
      res.writeHead(200, { 'content-type': 'application/json', 'x-databricks-org-id': '1234567890123456' })
      return res.end(JSON.stringify({ id: '42', userName: email, active: true, emails: [{ value: email, primary: true }] }))
    }
    const chunks = []
    for await (const c of req) chunks.push(c)
    const up = await fetch(gwUrl + req.url, { method: req.method, headers: { 'content-type': req.headers['content-type'] || 'application/json', authorization: req.headers.authorization || '' }, body: chunks.length ? Buffer.concat(chunks) : undefined }).catch(() => null)
    if (!up) { res.writeHead(502); return res.end() }
    res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json' })
    if (!up.body) return res.end()
    res.on('close', () => up.body.cancel().catch(() => {}))
    try { for await (const c of up.body) res.write(c) } catch { /* upstream went away */ }
    res.end()
  }
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r) }) }
}


/** Test-only preload: the gateway fetch loses its AbortSignal, so the engine cannot honour the stop (the deadline path). */
const IGNORE_ABORT_PRELOAD = `
const real = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = String(input?.url ?? input)
  if (init?.signal && url.includes('/serving-endpoints/chat/completions')) {
    const { signal: _dropped, ...rest } = init
    return real(input, rest)
  }
  return real(input, init)
}
`

before(async () => {
  if (skip) return
  const mod = await import('../scripts/build-appkit.mjs')
  distBuild = path.join(work, 'build')
  await mod.buildServer({ outdir: distBuild })
})

after(() => rmSync(work, { recursive: true, force: true }))

/** Boots the bundled AppKit app (own database, gateway, workspace stand-in); `stop()` cleans all of it up. */
async function startScenario(tag, { ignoreAbort }) {
  const email = `shutdown-${tag}-${process.pid}-${Date.now()}@example.com`
  const db = `ai_prism_shutdown_${tag}_${process.pid}`
  const dir = path.join(work, `app-${tag}`)
  mkdirSync(path.join(dir, 'server-dist'), { recursive: true })
  for (const e of readdirSync(distBuild, { withFileTypes: true })) if (e.isFile() && !/^legacy/.test(e.name)) cpSync(path.join(distBuild, e.name), path.join(dir, 'server-dist', e.name))
  cpSync(path.join(ROOT, 'server', 'migrations'), path.join(dir, 'server', 'migrations'), { recursive: true }) // the deploy ships server/
  mkdirSync(path.join(dir, 'client', 'dist'), { recursive: true })
  writeFileSync(path.join(dir, 'client', 'dist', 'index.html'), '<!doctype html><div id="root"></div>')
  // its own database: the shared test one carries state from other suites (turn limits, budgets)
  await withClient(BASE_DB, (c) => c.query(`CREATE DATABASE ${db}`))
  await withClient(db, (c) => c.query('CREATE EXTENSION IF NOT EXISTS vector'))
  const gw = await startFakeGateway({ port: 0 })
  const front = await startFront(gw.url, email)
  const port = await freePort()
  const home = path.join(dir, 'home')
  mkdirSync(home, { recursive: true })
  writeFileSync(path.join(home, 'empty-databrickscfg'), '')
  const preload = path.join(dir, 'ignore-abort.mjs')
  writeFileSync(preload, IGNORE_ABORT_PRELOAD)
  // no DATABRICKS_APP_*: those switch on the Lakebase per-user-role guard, which refuses the superuser the CI database uses
  const env = {
    PATH: process.env.PATH, HOME: home, NODE_ENV: 'production', PORT: String(port),
    DATABRICKS_HOST: front.url, DATABRICKS_TOKEN: 'fake-token', DATABRICKS_CONFIG_FILE: path.join(home, 'empty-databrickscfg'),
    PGHOST: process.env.PGHOST || '127.0.0.1', PGPORT: process.env.PGPORT, PGUSER: process.env.PGUSER || 'ai_prism', PGPASSWORD: process.env.PGPASSWORD || 'ai_prism',
    PGDATABASE: db, PGSSLMODE: 'disable', LOCAL_PGVECTOR: '1',
    ...(ignoreAbort ? { NODE_OPTIONS: `--import=${preload}` } : {}),
  }
  const child = spawn(process.execPath, ['server-dist/appkit.mjs'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const out = { text: '' }
  child.stdout.on('data', (d) => (out.text += d))
  child.stderr.on('data', (d) => (out.text += d))
  const exited = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal, at: Date.now() })))
  const app = { child, exited, base: `http://127.0.0.1:${port}`, email, db, gw, out }
  app.stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') // only the child this scenario started
    await front.close()
    await gw.close()
    await withClient(BASE_DB, (c) => c.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`))
  }
  for (let i = 0; i < 90; i++) {
    const r = await fetch(`${app.base}/health`).catch(() => null)
    if (r?.ok) return app
    await new Promise((r2) => setTimeout(r2, 500))
  }
  await app.stop()
  throw new Error(`app did not boot:\n${out.text.slice(-2000)}`)
}

/** Starts a streamed chat turn whose model call is parked mid-answer, SIGTERMs the app, and returns everything to assert on. */
async function sigtermDuringTurn(app, { events = false } = {}) {
  const headers = { 'x-forwarded-email': app.email, 'x-forwarded-access-token': 'user-token' }
  const models = await (await fetch(`${app.base}/api/models`, { headers })).json()
  const model = (models.models || models)[0]?.id || (models.models || models)[0]
  // only the turn's own model call is parked: other streamed calls (intent classifier, title) must go through
  const held = app.gw.hold((r) => r.method === 'POST' && r.path === '/serving-endpoints/chat/completions' && r.body?.stream && r.body?.model === model, { head: 4 })
  const form = new FormData()
  form.append('payload', JSON.stringify({ prompt: 'Tell me a long story', model, temperature: 0, enabledTools: [] }))
  // node:http, not fetch: undici does not resolve a multipart POST whose SSE answer is still open
  const r0 = new Response(form)
  const buf = Buffer.from(await r0.arrayBuffer())
  const u = new URL(app.base)
  let seen = ''
  let sessionId = null
  let status = 0
  const clientEnded = new Promise((resolve) => {
    const rq = httpRequest({ host: u.hostname, port: u.port, method: 'POST', path: '/api/chat', headers: { ...headers, 'content-type': r0.headers.get('content-type'), 'content-length': buf.length } }, (rs) => {
      status = rs.statusCode
      rs.on('data', (d) => {
        seen += d.toString()
        sessionId ??= seen.match(/"sessionId":\s*"?(\d+)/)?.[1] ?? null
      })
      rs.on('end', () => resolve('end'))
      rs.on('error', () => resolve('reset'))
    })
    rq.on('error', () => resolve('reset'))
    rq.end(buf)
  })
  await Promise.race([held.entered, new Promise((_, rej) => setTimeout(() => rej(new Error('the model stream was never opened')), 15_000).unref())])
  for (let i = 0; i < 100 && !(seen.includes('"token"') && sessionId); i++) await new Promise((r) => setTimeout(r, 50))
  assert.ok(status === 0 || status === 200, `chat answered ${status}`)
  assert.ok(sessionId && seen.includes('"token"'), 'a token reached the client before SIGTERM')

  // RS-7: an open /api/events stream must be told `bye` by the same shutdown
  let evSeen = ''
  let evEnded = Promise.resolve('none')
  if (events) {
    evEnded = new Promise((resolve) => {
      const rq = httpRequest({ host: u.hostname, port: u.port, method: 'GET', path: '/api/events', headers }, (rs) => {
        rs.on('data', (d) => (evSeen += d.toString()))
        rs.on('end', () => resolve('end'))
        rs.on('error', () => resolve('reset'))
      })
      rq.on('error', () => resolve('reset'))
      rq.end()
    })
    for (let i = 0; i < 100 && !evSeen.includes('ready'); i++) await new Promise((r) => setTimeout(r, 50))
    assert.ok(evSeen.includes('ready'), `the events stream opened (saw: ${evSeen.slice(0, 200)})`)
  }
  const t0 = Date.now()
  app.child.kill('SIGTERM')
  const timer = setTimeout(() => app.child.kill('SIGKILL'), BUDGET_MS + 3000)
  const exit = await app.exited
  clearTimeout(timer)
  held.release()
  const clientEnd = await clientEnded
  const eventsEnd = await evEnded
  return { eventsEnd, eventsFrames: [...evSeen.matchAll(/^data: (.+)$/gm)].map((m) => JSON.parse(m[1])), sessionId, took: exit.at - t0, exit, clientEnd, frames: [...seen.matchAll(/^data: (.+)$/gm)].map((m) => JSON.parse(m[1])) }
}

/** The acceptance outcomes, each on its own, for either scenario. `errorCode` is what the run records. */
async function assertShutdownOutcome(app, r, errorCode) {
  assert.equal(r.exit.signal, null, `exited by itself, not killed (took ${r.took} ms)\n${app.out.text.slice(-1500)}`)
  assert.ok(r.took < BUDGET_MS, `shutdown took ${r.took} ms, budget ${BUDGET_MS} ms`)
  assert.equal(r.clientEnd, 'end', 'the SSE response ended cleanly (not reset)')
  assert.equal(r.frames.filter((f) => f.type === 'done').length, 1, `the client received exactly one SSE done frame; saw: ${r.frames.map((f) => f.type).join(',')}`)
  await withClient(app.db, async (db) => {
    await db.query("SELECT set_config('app.user_email', $1, false)", [app.email]) // RLS: the owner's rows
    const run = await db.query('SELECT status, error_code FROM ai_prism.turn_runs WHERE session_id = $1', [r.sessionId])
    assert.deepEqual(run.rows, [{ status: 'cancelled', error_code: errorCode }], 'the run ended cancelled')
    const { rows } = await db.query(`SELECT m.content FROM ai_prism.chat_messages m WHERE m.session_id = $1 AND m.role = 'assistant'`, [r.sessionId])
    assert.equal(rows.length, 1, 'the partial assistant answer is committed exactly once')
    assert.match(String(rows[0].content), /^OK/, 'the committed answer carries what had streamed')
  })
}

void test('SIGTERM with a turn streaming over SSE: exits inside the 15 s AppKit budget, cancelled run, one partial row, SSE done', { skip }, async () => {
  const app = await startScenario('normal', { ignoreAbort: false })
  try {
    const r = await sigtermDuringTurn(app)
    await assertShutdownOutcome(app, r, null)
  } finally {
    await app.stop()
  }
})

void test('SIGTERM when the model call IGNORES the stop: the drain deadline force-ends the run once (one row, cancelled, SSE done) inside the budget', { skip }, async () => {
  const app = await startScenario('ignore', { ignoreAbort: true })
  try {
    const r = await sigtermDuringTurn(app)
    await assertShutdownOutcome(app, r, 'shutdown_deadline')
    assert.ok(r.took >= 7_000, `the deadline path was taken (shutdown took ${r.took} ms)`)
    const logged = (app.out.text.match(/turn: drain deadline reached/g) || []).length
    assert.equal(logged, 1, 'one shutdown owner: the deadline was reached and reported once')
  } finally {
    await app.stop()
  }
})

void test('SIGTERM under createApp drains the detached turn AND tells an open /api/events stream `bye` (one lifecycle plugin)', { skip }, async () => {
  const app = await startScenario('events', { ignoreAbort: false })
  try {
    const r = await sigtermDuringTurn(app, { events: true })
    await assertShutdownOutcome(app, r, null)
    assert.equal(r.eventsEnd, 'end', 'the events stream ended cleanly')
    assert.deepEqual(r.eventsFrames.filter((f) => f.type === 'bye'), [{ type: 'bye', reason: 'shutdown' }], `one bye frame; saw: ${r.eventsFrames.map((f) => f.type).join(',')}`)
  } finally {
    await app.stop()
  }
})
