// Migration 0037_model_routing (v2-scope routing T4): chat_messages gains `model_route JSONB` (the per-answer routing
// record). DDL only, idempotent. Up adds the column and no table, policy or function; down drops it (the disclosure history is
// the only loss); up again is the identity; the body can run twice.
//
// A scratch database on the local test server; no Postgres with pgvector → skipped.
//
//   node --test server/modelRouting.migration.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')
const MIGRATIONS = path.join(HERE, 'migrations')
const THIS = 37
const ups = () => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.up.sql')).map((f) => Number(f.slice(0, 4)))
const PREV = () => Math.max(...ups().filter((v) => v < THIS))

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
const ADMIN_DB = env.PGDATABASE || 'ai_prism'
const SUPERUSER = env.PGUSER
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const opts = (database: string, user = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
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
const created: string[] = []
const tmpDirs: string[] = []

async function superuser(sql: string, database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql)
  } finally {
    await c.end().catch(() => {})
  }
}
after(async () => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
  if (SKIP) return
  for (const name of created) {
    await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${name}' AND pid <> pg_backend_pid()`).catch(() => {})
    await superuser(`DROP DATABASE IF EXISTS ${name}`).catch(() => {})
  }
})
const upTo = (max: number) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-t4-migrations-'))
  tmpDirs.push(dir)
  for (const f of fs.readdirSync(MIGRATIONS)) if (Number(f.slice(0, 4)) <= max) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f))
  return dir
}
async function connect(db: string) {
  await superuser(`CREATE DATABASE ${db}`)
  created.push(db)
  const c = new pg.Client(opts(db))
  await c.connect()
  const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
  if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
  return c
}

async function level(c: pg.Client) {
  const q = async (sql: string) => (await c.query(sql)).rows
  return {
    column: (await q(`SELECT data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name = 'chat_messages' AND column_name = 'model_route'`))[0] ?? null,
    tables: (await q(`SELECT tablename FROM pg_tables WHERE schemaname = 'ai_prism' ORDER BY 1`)).map((r) => r.tablename),
    policies: (await q(`SELECT polrelid::regclass::text || '.' || polname AS n FROM pg_policy WHERE polrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace) ORDER BY 1`)).map((r) => r.n),
    functions: (await q(`SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS n FROM pg_proc p WHERE p.pronamespace = 'ai_prism'::regnamespace ORDER BY 1`)).map((r) => r.n),
  }
}

test('0037 up adds chat_messages.model_route (jsonb, nullable) and nothing else; down drops it; up again is the identity; the body is idempotent', { skip: SKIP }, async () => {
  const c = await connect(`rt4_db_${stamp}`)
  const r = await connect(`rt4_ref_${stamp}`)
  try {
    assert.ok(fs.existsSync(path.join(MIGRATIONS, '0037_model_routing.up.sql')), '0037_model_routing.up.sql exists')
    assert.ok(fs.existsSync(path.join(MIGRATIONS, '0037_model_routing.down.sql')), '0037_model_routing.down.sql exists')
    const { migrateDown, migrateUp } = await import('./db/migrate.ts')
    await migrateUp(r, { dir: upTo(PREV()), log: quiet })
    const before = await level(r)
    assert.equal(before.column, null, 'no column before 0037')

    const first = await migrateUp(c, { dir: upTo(THIS), log: quiet })
    assert.ok(first.applied.includes(THIS), JSON.stringify(first))
    const up = await level(c)
    assert.deepEqual(up.column, { data_type: 'jsonb', is_nullable: 'YES' })
    assert.deepEqual(up.tables, before.tables, 'no table is added')
    assert.deepEqual(up.policies, before.policies, 'no policy is added: the column rides the existing chat_messages policies')
    assert.deepEqual(up.functions, before.functions, 'no function is added')

    // idempotent body
    const body = fs.readFileSync(path.join(MIGRATIONS, '0037_model_routing.up.sql'), 'utf8')
    await c.query('BEGIN')
    await c.query(body)
    await c.query(body)
    await c.query('COMMIT')
    assert.deepEqual(await level(c), up, 'idempotent')

    // a row that carries a record, then down: the column (and only it) goes
    await c.query(`INSERT INTO chat_sessions (id, user_email, title, model) VALUES (910037, 'o@x.invalid', 't', 'm')`)
    await c.query(`INSERT INTO chat_messages (session_id, role, content, model_route) VALUES (910037, 'assistant', 'x', '{"v":1}'::jsonb)`)
    const d = await migrateDown(c, { to: PREV(), log: quiet })
    assert.deepEqual(d.reverted, [THIS])
    assert.deepEqual(await level(c), before, 'down: the schema as it was without 0037')
    assert.equal((await c.query(`SELECT count(*)::int AS n FROM chat_messages WHERE session_id = 910037`)).rows[0].n, 1, 'the message itself stays')
    // down alone is idempotent
    await c.query('BEGIN')
    await c.query(fs.readFileSync(path.join(MIGRATIONS, '0037_model_routing.down.sql'), 'utf8'))
    await c.query('COMMIT')
    assert.deepEqual(await level(c), before)

    const u = await migrateUp(c, { dir: upTo(THIS), log: quiet })
    assert.deepEqual(u.applied, [THIS])
    assert.deepEqual(await level(c), up, 'up again: the identity')
  } finally {
    await c.end().catch(() => {})
    await r.end().catch(() => {})
  }
})
