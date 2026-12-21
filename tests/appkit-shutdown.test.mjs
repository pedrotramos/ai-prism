// RS-5: SIGTERM with a turn in flight under AppKit (0.115.x lifecycle budget: 10 s per plugin,
// 15 s total, 2 s per closing phase). The bundled AppKit boot runs against a real Postgres, a
// workspace stand-in (SCIM /Me) in front of the fake AI Gateway, with the model stream HELD
// open mid-answer. On SIGTERM the process must exit by itself inside the 15 s budget (no
// SIGKILL), and the partial answer must be committed (turnRunner drain, keep-the-partial).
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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BUDGET_MS = 15_000
const skip = disposableDbSkipReason(process.env) || false
const work = mkdtempSync(path.join(tmpdir(), 'ai-prism-shutdown-'))
const EMAIL = `shutdown-${process.pid}-${Date.now()}@example.com` // a fresh user per run: no turn_limit from a previous run

const DB = `ai_prism_shutdown_${process.pid}`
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
let dbCreated = false
let gw
let front
let app
let appOutput = ''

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
async function startFront(gwUrl) {
  const srv = createServer((req, res) => void handle(req, res))
  const handle = async (req, res) => {
    if (req.url.startsWith('/api/2.0/preview/scim/v2/Me')) {
      res.writeHead(200, { 'content-type': 'application/json', 'x-databricks-org-id': '1234567890123456' })
      return res.end(JSON.stringify({ id: '42', userName: EMAIL, active: true, emails: [{ value: EMAIL, primary: true }] }))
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

before(async () => {
  if (skip) return
  const mod = await import('../scripts/build-appkit.mjs')
  const outdir = path.join(work, 'build')
  await mod.buildServer({ outdir })
  const dir = path.join(work, 'app')
  mkdirSync(path.join(dir, 'server-dist'), { recursive: true })
  for (const e of readdirSync(outdir, { withFileTypes: true })) if (e.isFile() && !/^legacy/.test(e.name)) cpSync(path.join(outdir, e.name), path.join(dir, 'server-dist', e.name))
  cpSync(path.join(ROOT, 'server', 'migrations'), path.join(dir, 'server', 'migrations'), { recursive: true }) // the deploy ships server/
  mkdirSync(path.join(dir, 'client', 'dist'), { recursive: true })
  writeFileSync(path.join(dir, 'client', 'dist', 'index.html'), '<!doctype html><div id="root"></div>')
  // its own database: the shared test one carries state from other suites (turn limits, budgets)
  await withClient(process.env.PGDATABASE || 'ai_prism', (c) => c.query(`CREATE DATABASE ${DB}`))
  dbCreated = true
  await withClient(DB, (c) => c.query('CREATE EXTENSION IF NOT EXISTS vector'))
  gw = await startFakeGateway({ port: 0 })
  front = await startFront(gw.url)
  const port = await freePort()
  const home = path.join(work, 'home')
  mkdirSync(home, { recursive: true })
  writeFileSync(path.join(home, 'empty-databrickscfg'), '')
  // no DATABRICKS_APP_*: those switch on the Lakebase per-user-role guard, which refuses the superuser the CI database uses
  const env = {
    PATH: process.env.PATH, HOME: home, NODE_ENV: 'production', PORT: String(port),
    DATABRICKS_HOST: front.url, DATABRICKS_TOKEN: 'fake-token', DATABRICKS_CONFIG_FILE: path.join(home, 'empty-databrickscfg'),
    PGHOST: process.env.PGHOST || '127.0.0.1', PGPORT: process.env.PGPORT, PGUSER: process.env.PGUSER || 'ai_prism', PGPASSWORD: process.env.PGPASSWORD || 'ai_prism',
    PGDATABASE: DB, PGSSLMODE: 'disable', LOCAL_PGVECTOR: '1',
  }
  const child = spawn(process.execPath, ['server-dist/index.cjs'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', (d) => (appOutput += d))
  child.stderr.on('data', (d) => (appOutput += d))
  const exited = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal, at: Date.now() })))
  app = { child, exited, base: `http://127.0.0.1:${port}` }
  for (let i = 0; i < 90; i++) {
    const r = await fetch(`${app.base}/health`).catch(() => null)
    if (r?.ok) return
    await new Promise((r2) => setTimeout(r2, 500))
  }
  throw new Error(`app did not boot:\n${appOutput.slice(-2000)}`)
})

after(async () => {
  if (app?.child.exitCode === null && app.child.signalCode === null) app.child.kill('SIGKILL')
  await front?.close()
  await gw?.close()
  if (dbCreated) await withClient(process.env.PGDATABASE || 'ai_prism', (c) => c.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`))
  rmSync(work, { recursive: true, force: true })
})

const headers = { 'x-forwarded-email': EMAIL, 'x-forwarded-access-token': 'user-token' }

void test('SIGTERM with a turn streaming over SSE: exits inside the 15 s AppKit budget and commits the partial answer', { skip }, async () => {
  const models = await (await fetch(`${app.base}/api/models`, { headers })).json()
  const model = (models.models || models)[0]?.id || (models.models || models)[0]
  // only the turn's own model call is parked: other streamed calls (intent classifier, title) must go through
  const held = gw.hold((r) => r.method === 'POST' && r.path === '/serving-endpoints/chat/completions' && r.body?.stream && r.body?.model === model, { head: 4 })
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
  assert.ok(status === 0 || status === 200, `chat answered ${status}`)
  await Promise.race([held.entered, new Promise((_, rej) => setTimeout(() => rej(new Error('the model stream was never opened')), 15_000).unref())])
  for (let i = 0; i < 100 && !(seen.includes('"token"') && sessionId); i++) await new Promise((r) => setTimeout(r, 50))
  assert.ok(sessionId && seen.includes('"token"'), 'a token reached the client before SIGTERM')

  const t0 = Date.now()
  app.child.kill('SIGTERM')
  const timer = setTimeout(() => app.child.kill('SIGKILL'), BUDGET_MS + 3000)
  const exit = await app.exited
  clearTimeout(timer)
  const took = exit.at - t0
  held.release()
  const clientEnd = await clientEnded
  assert.equal(exit.signal, null, `exited by itself, not killed (took ${took} ms)\n${appOutput.slice(-1500)}`)
  assert.ok(took < BUDGET_MS, `shutdown took ${took} ms, budget ${BUDGET_MS} ms`)

  // the three acceptance outcomes, each on its own: the client's stream ends with an SSE `done` frame, the run is
  // `cancelled` (not `running`, not `failed`), and the partial assistant answer is committed
  assert.equal(clientEnd, 'end', 'the SSE response ended cleanly (not reset)')
  const frames = [...seen.matchAll(/^data: (.+)$/gm)].map((m) => JSON.parse(m[1]))
  assert.ok(frames.some((f) => f.type === 'done'), `the client received an SSE done frame; saw: ${frames.map((f) => f.type).join(',')}`)
  await withClient(DB, async (db) => {
    await db.query("SELECT set_config('app.user_email', $1, false)", [EMAIL]) // RLS: the owner's rows
    const run = await db.query('SELECT status, error_code FROM ai_prism.turn_runs WHERE session_id = $1', [sessionId])
    assert.deepEqual(run.rows, [{ status: 'cancelled', error_code: null }], 'the run ended cancelled')
    const { rows } = await db.query(`SELECT m.content FROM ai_prism.chat_messages m WHERE m.session_id = $1 AND m.role = 'assistant'`, [sessionId])
    assert.equal(rows.length, 1, 'the partial assistant answer is committed exactly once')
    assert.match(String(rows[0].content), /^OK/, 'the committed answer carries what had streamed')
  })
})
