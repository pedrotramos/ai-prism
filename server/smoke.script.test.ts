// The post-deploy smoke (scripts/smoke.mjs, `npm run smoke`, the CI G-smoke gate) against the real server, the real Postgres and the fake gateway.
// The smoke reads the app's turn stream with its OWN reader; when the stream gained `id:` lines (runner-t2) that reader dropped every frame and
// CI failed at "chat turn (SSE, new session): stream sem evento meta com sessionId" while the whole node suite stayed green, because no test ran the
// script. This one does: it spawns it as CI does and expects every check to pass.
//
//   PGPORT=<port> node --test server/smoke.script.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any // the fakes and the HTTP/SSE replies here are untyped JSON that the assertions probe field by field

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')
const MIGRATIONS = path.join(HERE, 'migrations')

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
const SMOKE_EMAIL = 'smoke@example.com'
env.DATABRICKS_USER_EMAIL = SMOKE_EMAIL
env.DATABRICKS_USER_TOKEN = 'fake-token'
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
const A = `smk-a-${stamp}@test.invalid`
const B = `smk-b-${stamp}@test.invalid`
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
  const name = `smk_db_${stamp}_${createdDbs.length + 1}`
  await superuser(`CREATE DATABASE ${name}`)
  createdDbs.push(name)
  const c = new pg.Client(opts(name))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') {
      await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    }
    const { migrateUp } = await import('./db/migrate.ts')
    const { applyAppGrants } = await import('./db/grants.ts')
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
  const { startFakeGateway } = await import('../scripts/fake-gateway.mjs')
  gw = await startFakeGateway({ port: 0 })
  env.DATABRICKS_HOST = gw.url
}
// pure modules load without a database
const { app } = await import('./index.js')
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

const SCRIPT = path.join(REPO, 'scripts', 'smoke.mjs')

function runSmoke(url: string, extra: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], {
      env: { ...process.env, APP_URL: url, SMOKE_SKIP_SPA: '1', SMOKE_SKIP_ARTIFACT: '0', SMOKE_TIMEOUT_MS: '30000', SMOKE_EXPECT_EMAIL: SMOKE_EMAIL, ...extra },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => resolve({ code, out }))
  })
}

test('npm run smoke passes against the real server + fake gateway (the chat turn stream is readable by the smoke script)', { skip: SKIP, timeout: 120_000 }, async () => {
  const r = await runSmoke(base)
  assert.equal(r.code, 0, r.out.slice(-3000))
  assert.match(r.out, /chat turn/i)
  assert.doesNotMatch(r.out, /FAIL|stream sem evento meta/)
})
