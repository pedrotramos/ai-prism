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
import { createServer } from 'node:http'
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
const EMAIL = 'shutdown-test@example.com'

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
  gw = await startFakeGateway({ port: 0 })
  front = await startFront(gw.url)
  const port = await freePort()
  const home = path.join(work, 'home')
  mkdirSync(home, { recursive: true })
  writeFileSync(path.join(home, 'empty-databrickscfg'), '')
  const env = {
    PATH: process.env.PATH, HOME: home, NODE_ENV: 'production', PORT: String(port), DATABRICKS_APP_NAME: 'ai-prism',
    DATABRICKS_HOST: front.url, DATABRICKS_TOKEN: 'fake-token', DATABRICKS_CONFIG_FILE: path.join(home, 'empty-databrickscfg'),
    PGHOST: process.env.PGHOST || '127.0.0.1', PGPORT: process.env.PGPORT, PGUSER: process.env.PGUSER || 'ai_prism', PGPASSWORD: process.env.PGPASSWORD || 'ai_prism',
    PGDATABASE: process.env.PGDATABASE || 'ai_prism', PGSSLMODE: 'disable', LOCAL_PGVECTOR: '1',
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
  rmSync(work, { recursive: true, force: true })
})

const headers = { 'x-forwarded-email': EMAIL, 'x-forwarded-access-token': 'user-token' }

void test('SIGTERM with a turn streaming over SSE: exits inside the 15 s AppKit budget and commits the partial answer', { skip }, async () => {
  const held = gw.hold((r) => r.method === 'POST' && r.path === '/serving-endpoints/chat/completions' && r.body?.stream, { head: 4 })
  const models = await (await fetch(`${app.base}/api/models`, { headers })).json()
  const model = (models.models || models)[0]?.id || (models.models || models)[0]
  const form = new FormData()
  form.append('payload', JSON.stringify({ prompt: 'Tell me a long story', model, temperature: 0, enabledTools: [] }))
  const res = await fetch(`${app.base}/api/chat`, { method: 'POST', headers, body: form })
  assert.equal(res.status, 200, `${await res.clone().text()}\n${appOutput.slice(-1500)}`)
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let seen = ''
  let sessionId = null
  const clientEnded = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return 'end'
        seen += dec.decode(value, { stream: true })
        sessionId ??= seen.match(/"sessionId":\s*"?(\d+)/)?.[1] ?? null
      }
    } catch { return 'reset' }
  })()
  await held.entered
  for (let i = 0; i < 100 && !(seen.includes('"token"') && sessionId); i++) await new Promise((r) => setTimeout(r, 50))
  assert.ok(sessionId && seen.includes('"token"'), 'a token reached the client before SIGTERM')

  const t0 = Date.now()
  app.child.kill('SIGTERM')
  const timer = setTimeout(() => app.child.kill('SIGKILL'), BUDGET_MS + 3000)
  const exit = await app.exited
  clearTimeout(timer)
  const took = exit.at - t0
  held.release()
  await clientEnded
  assert.equal(exit.signal, null, `exited by itself, not killed (took ${took} ms)\n${appOutput.slice(-1500)}`)
  assert.ok(took < BUDGET_MS, `shutdown took ${took} ms, budget ${BUDGET_MS} ms`)

  const pg = (await import('pg')).default
  const db = new pg.Client({ host: process.env.PGHOST || '127.0.0.1', port: Number(process.env.PGPORT), user: process.env.PGUSER || 'ai_prism', password: process.env.PGPASSWORD || 'ai_prism', database: process.env.PGDATABASE || 'ai_prism' })
  await db.connect()
  try {
    await db.query("SELECT set_config('app.user_email', $1, false)", [EMAIL]) // RLS: the owner's rows
    const run = await db.query('SELECT status, error_code FROM ai_prism.turn_runs WHERE session_id = $1', [sessionId])
    console.log(`# turn_run: ${JSON.stringify(run.rows)}; client saw: ${seen.replace(/\s+/g, ' ').slice(-300)}`)
    const { rows } = await db.query(`SELECT m.role, m.content FROM ai_prism.chat_messages m JOIN ai_prism.chat_sessions s ON s.id = m.session_id WHERE s.id = $1 AND m.role = 'assistant'`, [sessionId])
    console.log(`# shutdown took ${took} ms; assistant rows: ${JSON.stringify(rows.map((r) => ({ chars: String(r.content || '').length })))}`)
    assert.equal(rows.length, 1, 'the partial answer was committed before the process exited')
    assert.ok(String(rows[0].content).length > 0)
  } finally {
    await db.end()
  }
})
