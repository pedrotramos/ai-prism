// Migration 0047_observability (v2-scope O2): up adds the five new aip_admin_* functions, aipo_definer_read on five tables and five indexes,
// widens the notification CHECK and drops 0029's two share functions; down is the exact schema of 0046 again, with 0029's functions back
// (their 0031 bodies: a NULL expiry is live) and the CHECK left wide (a down never touches rows); up again is the identity; the body is idempotent.
//
// A scratch database on the local test server; no Postgres with pgvector → skipped.
//
//   node --test server/domains/artifacts/shareNeverExpire.migration.test.ts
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
const THIS = 47
const ups = () => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.up.sql')).map((f) => Number(f.slice(0, 4)))
const ABOVE = (n: number) => ups().filter((v) => v > n).sort((a, b) => a - b)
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-migrations-'))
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
    policies: (await q(`SELECT polrelid::regclass::text || '.' || polname AS n FROM pg_policy WHERE polrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace) ORDER BY 1`)).map((r) => r.n),
    functions: (await q(`SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS n FROM pg_proc p WHERE p.pronamespace = 'ai_prism'::regnamespace ORDER BY 1`)).map((r) => r.n),
    indexes: (await q(`SELECT indexname FROM pg_indexes WHERE schemaname = 'ai_prism' ORDER BY 1`)).map((r) => r.indexname),
    check: (await q(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'ai_prism.user_notifications'::regclass AND conname = 'user_notifications_kind_check'`))[0].d as string,
  }
}
const NEW_FUNCTIONS = ['aip_admin_activity_breakdown', 'aip_admin_activity_days', 'aip_admin_first_artifact_version', 'aip_admin_list_shares_v2', 'aip_admin_revoke_share_v2']
const NEW_INDEXES = ['idx_admin_audit_action_target', 'idx_artifact_versions_created_at', 'idx_chat_messages_created_at', 'idx_chat_sessions_created_at', 'idx_chat_tool_calls_created_at']
const POLICY_TABLES = ['artifact_versions', 'chat_messages', 'chat_sessions', 'chat_tool_calls', 'share_versions']

test('0047 up adds the center’s functions, policies and indexes and drops 0029’s share functions; down is 0046 again (CHECK stays wide); up again is the identity; the body is idempotent', { skip: SKIP }, async () => {
  const c = await connect(`obs_db_${stamp}`)
  const r = await connect(`obs_ref_${stamp}`)
  try {
    const { migrateDown, migrateUp } = await import('./db/migrate.ts')
    await migrateUp(r, { dir: upTo(PREV()), log: quiet })
    const before = await level(r)
    assert.ok(!before.check.includes("'share.revoked'"))
    assert.ok(before.functions.some((f) => f.startsWith('aip_admin_list_shares(')) && before.functions.some((f) => f.startsWith('aip_admin_revoke_share(')))
    await migrateUp(c, { dir: upTo(THIS), log: quiet })
    const up = await level(c)
    for (const f of NEW_FUNCTIONS) assert.ok(up.functions.some((x) => x.startsWith(`${f}(`)), f)
    assert.ok(!up.functions.some((f) => f.startsWith('aip_admin_list_shares(') || f.startsWith('aip_admin_revoke_share(')), '0029’s two functions are gone')
    assert.deepEqual(up.policies.filter((p) => !before.policies.includes(p)), POLICY_TABLES.map((t) => `${t}.aipo_definer_read`))
    assert.deepEqual(up.indexes.filter((i) => !before.indexes.includes(i)), NEW_INDEXES)
    assert.ok(up.check.includes("'share.revoked'") && up.check.includes('agent.share.approved'))
    // the body alone, twice: idempotent
    const body = fs.readFileSync(path.join(MIGRATIONS, '0047_observability.up.sql'), 'utf8')
    await c.query('BEGIN')
    await c.query(body)
    await c.query(body)
    await c.query('COMMIT')
    assert.deepEqual(await level(c), up, 'idempotent')

    const d = await migrateDown(c, { to: PREV(), dir: upTo(THIS), log: quiet })
    assert.deepEqual(d.reverted, [47])
    const down = await level(c)
    assert.deepEqual({ ...down, check: '' }, { ...before, check: '' }, 'down: the schema of 0046 (functions, policies, indexes)')
    assert.ok(down.check.includes("'share.revoked'"), 'the widened CHECK stays')
    const list = (await c.query(`SELECT prosrc FROM pg_proc WHERE proname = 'aip_admin_list_shares' AND pronamespace = 'ai_prism'::regnamespace`)).rows[0].prosrc as string
    assert.match(list, /expires_at IS NULL OR s\.expires_at > now\(\)/, '0029’s list is back with the 0031 body')
    // down alone is idempotent
    await c.query('BEGIN')
    await c.query(fs.readFileSync(path.join(MIGRATIONS, '0047_observability.down.sql'), 'utf8'))
    await c.query('COMMIT')
    assert.deepEqual(await level(c), down)
    const u = await migrateUp(c, { dir: upTo(THIS), log: quiet })
    assert.deepEqual(u.applied, [47])
    assert.deepEqual(await level(c), up, 'up again: the identity')
  } finally {
    await c.end().catch(() => {})
    await r.end().catch(() => {})
  }
})
