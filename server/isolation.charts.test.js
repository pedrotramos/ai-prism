// update_chart AT THE DATABASE (design-charts §R.5, CH4): the read behind the tool (server/chartTools.ts readChatChartTx) runs as the app role
// (ai_prism_app: not the owner, no BYPASSRLS) in a transaction carrying the identity exactly as server/db/pool.ts withTx sets it. What is proven:
//   - the owner reads the stored spec of a chart of THIS chat (a control: the probes below are not empty because of a broken connection);
//   - another user's chart, another session of the same user, a deleted message and a malformed id are ALL the same null (no oracle);
//   - nothing is written by the read.
//
//   node --test server/isolation.charts.test.js     (a local Postgres with pgvector; skipped without one)
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_PGVECTOR = '1'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const ALICE = `ch4-alice-${stamp}@test.invalid`
const BOB = `ch4-bob-${stamp}@test.invalid`

const opts = (database, user = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${e.code || e.message})`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const quiet = { log() {}, warn() {}, info() {}, error() {} }

const createdDbs = []
async function superuser(sql, params = [], database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}
async function scratch() {
  const name = `ch4_db_${stamp}_${createdDbs.length + 1}`
  await superuser(`CREATE DATABASE ${name}`)
  createdDbs.push(name)
  const c = new pg.Client(opts(name))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    const { migrateUp } = await import('./db/migrate.ts')
    const { applyAppGrants } = await import('./db/grants.ts')
    await migrateUp(c, { log: quiet })
    await applyAppGrants(c, { role: APP_ROLE, log: quiet })
  } finally {
    await c.end().catch(() => {})
  }
  return name
}

let DB
let raw
let app
const fx = {}
const { readChatChartTx } = await import('./chartTools.ts')

const SPEC = { v: 2, type: 'bar', data: { series: [{ name: 'Receita', data: [{ label: 'Sul', value: 30 }, { label: 'Norte', value: 10 }] }] }, format: { title: 'Sul lidera' } }

before(async () => {
  if (SKIP) return
  DB = await scratch()
  raw = new pg.Client(opts(DB))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  app = new pg.Client(opts(DB, APP_ROLE))
  await app.connect()
  await app.query(`SET search_path TO ai_prism, public`)
  await seed()
})
after(async () => {
  await app?.end().catch(() => {})
  await raw?.end().catch(() => {})
  if (SKIP) return
  for (const name of createdDbs) {
    await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]).catch(() => {})
    await superuser(`DROP DATABASE IF EXISTS ${name}`).catch(() => {})
  }
})

const q = async (sql, params = []) => (await raw.query(sql, params)).rows
const session = async (email, title) => String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, $2, 'm') RETURNING id`, [email, title]))[0].id)
const message = async (sessionId, blocks) => String((await q(`INSERT INTO chat_messages (session_id, role, content, blocks) VALUES ($1, 'assistant', 'x', $2) RETURNING id`, [sessionId, JSON.stringify(blocks)]))[0].id)
const stamped = (id) => [{ type: 'chart', v: 2, spec: SPEC, chartId: `c:${id}:0` }]

async function seed() {
  fx.aChat1 = await session(ALICE, 'alice one')
  fx.aChat2 = await session(ALICE, 'alice two')
  fx.bChat = await session(BOB, 'bob one')
  fx.aMsg = await message(fx.aChat1, [])
  await q(`UPDATE chat_messages SET blocks = $2 WHERE id = $1`, [fx.aMsg, JSON.stringify(stamped(fx.aMsg))])
  fx.bMsg = await message(fx.bChat, [])
  await q(`UPDATE chat_messages SET blocks = $2 WHERE id = $1`, [fx.bMsg, JSON.stringify(stamped(fx.bMsg))])
  fx.goneMsg = await message(fx.aChat1, [])
  await q(`UPDATE chat_messages SET blocks = $2 WHERE id = $1`, [fx.goneMsg, JSON.stringify(stamped(fx.goneMsg))])
  await q(`DELETE FROM chat_messages WHERE id = $1`, [fx.goneMsg])
  // a chart stored as the table fallback (it could not be drawn) is not editable
  fx.fatalMsg = await message(fx.aChat1, [])
  await q(`UPDATE chat_messages SET blocks = $2 WHERE id = $1`, [fx.fatalMsg, JSON.stringify([{ type: 'chart', v: 2, fatal: true, chartId: `c:${fx.fatalMsg}:0`, spec: { v: 2, type: 'table', data: SPEC.data } }])])
}

/** fn(app) inside a transaction carrying this identity (rolled back). */
async function asIdentity(email, fn) {
  await app.query('BEGIN')
  try {
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.user_groups', '[]', true)`, [email ?? ''])
    return await fn(app)
  } finally {
    await app.query('ROLLBACK')
  }
}
const read = (email, sessionId, id) => asIdentity(email, (c) => readChatChartTx(c, email, sessionId, id))

test('the owner reads the stored spec of a chart of this chat (control)', { skip: SKIP }, async () => {
  const spec = await read(ALICE, fx.aChat1, `c:${fx.aMsg}:0`)
  assert.deepEqual(spec, SPEC)
})

test("another user's chart is the same null, by its own session id or by the owner's", { skip: SKIP }, async () => {
  assert.equal(await read(ALICE, fx.bChat, `c:${fx.bMsg}:0`), null, "Alice names Bob's chat and message")
  assert.equal(await read(ALICE, fx.aChat1, `c:${fx.bMsg}:0`), null, "Alice's chat, Bob's message")
  assert.equal(await read(BOB, fx.aChat1, `c:${fx.aMsg}:0`), null, "Bob names Alice's chat and message")
})

test("another session of the same user is null: the chart must belong to the turn's chat", { skip: SKIP }, async () => {
  assert.equal(await read(ALICE, fx.aChat2, `c:${fx.aMsg}:0`), null)
})

test('a deleted message, a table fallback, a wrong index and a malformed id are null, and nothing was written', { skip: SKIP }, async () => {
  const before = (await q(`SELECT count(*)::int AS n FROM chat_messages`))[0].n
  for (const id of [`c:${fx.goneMsg}:0`, `c:${fx.fatalMsg}:0`, `c:${fx.aMsg}:5`, `c:${fx.aMsg}`, `c:${fx.aMsg}:0; DROP TABLE chat_messages`, 'c:abc:0', '', `d:${fx.aMsg}:0:0`, null, 7]) {
    assert.equal(await read(ALICE, fx.aChat1, id), null, String(id))
  }
  assert.equal((await q(`SELECT count(*)::int AS n FROM chat_messages`))[0].n, before)
})
