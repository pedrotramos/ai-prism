// The real routes behind "Cópia antiga · abrir a atual" and the "Todos" tab (versioning-v6, design-versioning.md §4.6, §4.8, §12 delta m), over HTTP against a scratch
// database with db.js connected as the NON-OWNER app role (row-level security on, like production). Only the artifact routes are mounted; auth is the real middleware
// in local-dev mode (x-forwarded-email). This replaces V4's mocked /state answer with the real one. No Postgres with pgvector → skipped.
//
//   node --test tests/routes/artifacts.state.test.mjs
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..', '..')

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
env.LOCAL_PGVECTOR = '1'
env.APPKIT_BOOT = '1'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME
delete env.DATABRICKS_APP_PORT
delete env.DATABRICKS_APP_URL
delete env.DATABRICKS_HOST

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const who = (n) => `v6r-${n}-${stamp}@test.invalid`
const OWNER = who('owner')
const BOB = who('bob')
const CAROL = who('carol')
const DBNAME = `v6r_db_${stamp}`

const opts = (database, user = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })
async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local (set ISOLATION_TEST_ANY_HOST=1)`
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${e.code || e.message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const quiet = { log() {}, warn() {}, info() {}, error() {} }
async function superuser(sql, params = [], database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}

let raw, server, base
const fx = {}

before(async () => {
  if (SKIP) return
  await superuser(`CREATE DATABASE ${DBNAME}`)
  const c = new pg.Client(opts(DBNAME))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    const { migrateUp } = await import('../../server/db/migrate.ts')
    const { applyAppGrants } = await import('../../server/db/grants.ts')
    await migrateUp(c, { log: quiet })
    await applyAppGrants(c, { role: APP_ROLE, log: quiet })
  } finally {
    await c.end().catch(() => {})
  }
  raw = new pg.Client(opts(DBNAME))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  env.PGDATABASE = DBNAME
  env.PGUSER = APP_ROLE
  const { default: express } = await import('express')
  const { default: registerArtifactRoutes } = await import('../../server/domains/artifacts/routes/artifacts.ts')
  const { default: registerArtifactVersionRoutes } = await import('../../server/domains/artifacts/routes/artifactVersions.ts')
  const app = express()
  app.use(express.json({ limit: '5mb' }))
  registerArtifactRoutes(app)
  registerArtifactVersionRoutes(app)
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve)
  })
  base = `http://127.0.0.1:${server.address().port}`
  await seed()
})
after(async () => {
  if (server) {
    await new Promise((r) => {
      server.close(r)
      server.closeAllConnections()
    })
  }
  await raw?.end().catch(() => {})
  if (SKIP) return
  await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [DBNAME]).catch(() => {})
  await superuser(`DROP DATABASE IF EXISTS ${DBNAME}`).catch(() => {})
})

const q = async (sql, params = []) => (await raw.query(sql, params)).rows
async function get(p, email) {
  const res = await fetch(`${base}${p}`, { headers: { 'x-forwarded-email': email } })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, body: json, text }
}
const sess = async (email) => String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'chat', 'm') RETURNING id`, [email]))[0].id)
const deck = async (email, s, title) => String((await q(`INSERT INTO chat_decks (session_id, user_email, title, slides) VALUES ($1, $2, $3, '["<section>x</section>"]'::jsonb) RETURNING id`, [s, email, title]))[0].id)
let seq = 0
async function liveShare(artifactId, sessionId, by, to) {
  const id = String((await q(`INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at) VALUES ($1, 'live', 'artifact', $2, 'deck', $3, 't', lower($4::text), now() + interval '30 days') RETURNING id`, [`v6r${stamp}${++seq}`.padEnd(22, 'x').slice(0, 22), sessionId, artifactId, by]))[0].id)
  await q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, 'view', lower($3::text))`, [id, to, by])
}
async function seed() {
  await q(`INSERT INTO app_settings (key, value, updated_by_hash) VALUES ('sharing', '{"live":"on"}'::jsonb, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`)
  const s = await sess(OWNER)
  fx.s = s
  fx.head = await deck(OWNER, s, 'Current deck')
  fx.old = await deck(OWNER, s, 'Old copy')
  await q(`UPDATE chat_decks SET superseded_by = $2 WHERE id = $1`, [fx.old, fx.head])
  fx.cOld = await deck(CAROL, await sess(CAROL), 'Carol old')
  fx.bobHead = await deck(BOB, await sess(BOB), 'Bob head')
  await q(`UPDATE chat_decks SET superseded_by = $2 WHERE id = $1`, [fx.cOld, fx.bobHead])
  await liveShare(fx.cOld, (await q(`SELECT session_id FROM chat_decks WHERE id = $1`, [fx.cOld]))[0].session_id, CAROL, OWNER)
}

test('GET /state of a superseded copy carries supersededBy as a string id for its owner; the head carries none', { skip: SKIP }, async () => {
  const old = await get(`/api/artifacts/deck/${fx.old}/state`, OWNER)
  assert.equal(old.status, 200)
  assert.equal(old.body.supersededBy, fx.head)
  assert.equal(typeof old.body.supersededBy, 'string')
  const head = await get(`/api/artifacts/deck/${fx.head}/state`, OWNER)
  assert.equal(head.status, 200)
  assert.ok(!('supersededBy' in head.body), head.text)
})

test('GET /state: a caller who reads the old copy but cannot reach the successor gets no supersededBy (and a stranger gets 404)', { skip: SKIP }, async () => {
  // OWNER reads Carol's old copy through a live share; its successor is BOB's head, which OWNER cannot reach
  const viaShare = await get(`/api/artifacts/deck/${fx.cOld}/state`, OWNER)
  assert.equal(viaShare.status, 200, viaShare.text)
  assert.ok(!('supersededBy' in viaShare.body), viaShare.text)
  assert.ok(!viaShare.text.includes(fx.bobHead))
  assert.equal((await get(`/api/artifacts/deck/${fx.old}/state`, BOB)).status, 404)
})

test('GET /api/artifacts?scope=all over HTTP: the superseded copy is hidden, the received one is listed with its access, and an unknown scope is still 400', { skip: SKIP }, async () => {
  const r = await get('/api/artifacts?scope=all&limit=50', OWNER)
  assert.equal(r.status, 200, r.text)
  const byId = Object.fromEntries(r.body.items.map((i) => [`${i.kind}:${i.id}`, i]))
  assert.equal(byId[`deck:${fx.head}`].access, 'owner')
  assert.ok(!byId[`deck:${fx.old}`], 'the copy replaced by an artifact she reaches is hidden')
  assert.equal(byId[`deck:${fx.cOld}`].access, 'all_versions', 'a superseded copy whose successor she cannot reach is listed')
  assert.equal((await get('/api/artifacts?scope=everything', OWNER)).status, 400)
})
