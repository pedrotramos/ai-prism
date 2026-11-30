// Migration 0026_shares (ui-polish-r3 SH5): up creates the tables, functions, triggers and policies; down removes exactly them and gives
// aipj_session_guard its 0005 body back; up again is the identity; the body is idempotent; the share tables stay ENABLE without FORCE.
//
// A scratch database on the local test server; no Postgres with pgvector → skipped.
//
//   node --test server/shares.migration.test.ts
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
const THIS = 26
const MIGRATIONS_ABOVE = (n: number) => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.up.sql')).map((f) => Number(f.slice(0, 4))).filter((v) => v > n).sort((a, b) => a - b)

const env = process.env
env.PGHOST ||= '127.0.0.1'
env.PGPORT ||= '55432'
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
  if (SKIP) return
  for (const name of created) {
    await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${name}' AND pid <> pg_backend_pid()`).catch(() => {})
    await superuser(`DROP DATABASE IF EXISTS ${name}`).catch(() => {})
  }
})

/** Everything 0026 owns or touches, read back from the catalog (the policies and triggers by name, the functions by signature). */
async function state(c: pg.Client) {
  const q = async (sql: string) => (await c.query(sql)).rows
  return {
    tables: await q(`SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced FROM pg_class c WHERE c.relnamespace = 'ai_prism'::regnamespace AND c.relname IN ('shares', 'share_recipients') ORDER BY 1`),
    policies: await q(`SELECT polrelid::regclass::text AS t, polname, polcmd, polpermissive FROM pg_policy WHERE polname LIKE 'aips\\_%' OR polname = 'aipa_share_audit_insert' ORDER BY 1, 2, 3`),
    allPolicies: (await q(`SELECT polrelid::regclass::text || '.' || polname AS n FROM pg_policy WHERE polrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace) ORDER BY 1`)).map((r) => r.n),
    triggers: await q(`SELECT tgrelid::regclass::text AS t, tgname FROM pg_trigger WHERE tgname LIKE 'aips\\_%' AND NOT tgisinternal ORDER BY 1, 2`),
    functions: (await q(`SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS sig FROM pg_proc p WHERE p.pronamespace = 'ai_prism'::regnamespace AND (p.proname LIKE 'aips\\_%' OR p.proname ~ '^aip_(sharing_on|share_valid|my_share_ids|share_rank|my_live_)') ORDER BY 1`)).map((r) => r.sig),
    guard: (await q(`SELECT prosrc FROM pg_proc WHERE proname = 'aipj_session_guard' AND pronamespace = 'ai_prism'::regnamespace`))[0]?.prosrc as string,
  }
}

test('0026: up creates the share tables, six functions, the guards and the aips_ policies; down removes exactly them; up again is the identity', { skip: SKIP }, async () => {
  const name = `sh5m_db_${stamp}`
  await superuser(`CREATE DATABASE ${name}`)
  created.push(name)
  const c = new pg.Client(opts(name))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    const { migrateDown, migrateUp } = await import('./db/migrate.ts')
    const upOpts = { log: quiet }
    await migrateUp(c, upOpts)
    const up = await state(c)
    assert.deepEqual(up.tables, [{ relname: 'share_recipients', rls: true, forced: false }, { relname: 'shares', rls: true, forced: false }])
    assert.deepEqual(up.functions.filter((f) => /^aip_/.test(f)), [
      'aip_my_live_artifact_ids(akind text, min_rank integer)',
      'aip_my_live_session_ids(min_rank integer)',
      'aip_my_share_ids()',
      'aip_share_rank(sid bigint)',
      'aip_share_valid(s shares)',
      'aip_sharing_on(m text, k text)',
    ])
    assert.deepEqual(up.triggers.map((t) => `${t.t}.${t.tgname}`), [
      'chat_decks.aips_artifact_guard',
      'chat_decks.aips_artifact_share_cleanup',
      'chat_documents.aips_artifact_guard',
      'chat_documents.aips_artifact_share_cleanup',
      'chat_images.aips_artifact_guard',
      'chat_images.aips_artifact_share_cleanup',
      'chat_spreadsheets.aips_artifact_guard',
      'chat_spreadsheets.aips_artifact_share_cleanup',
      'share_recipients.aips_recipient_role_guard',
      'shares.aips_share_guard',
    ])
    assert.ok(up.policies.some((p) => p.polname === 'aips_owner_delete_gate' && p.polpermissive === false), 'the delete gate is restrictive')
    assert.ok(up.policies.some((p) => p.polname === 'aipa_share_audit_insert'))
    assert.match(up.guard, /only the creator of a chat moves it into a project/)

    // the body is idempotent: running it again changes nothing
    const body = fs.readFileSync(path.join(MIGRATIONS, '0026_shares.up.sql'), 'utf8')
    await c.query('BEGIN')
    await c.query(body)
    await c.query(body)
    await c.query('COMMIT')
    assert.deepEqual(await state(c), up)

    // down reverts every migration above the previous one, newest first, and takes exactly 0026's objects with it
    const before = MIGRATIONS_ABOVE(THIS - 1)
    assert.ok(before.includes(THIS))
    const prev = Math.max(...fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.up.sql')).map((f) => Number(f.slice(0, 4))).filter((v) => v < THIS))
    const downOpts = { to: prev, log: quiet }
    const d = await migrateDown(c, downOpts)
    assert.deepEqual(d.reverted, MIGRATIONS_ABOVE(prev).reverse())
    const down = await state(c)
    assert.deepEqual(down.tables, [])
    assert.deepEqual(down.policies, [])
    assert.deepEqual(down.triggers, [])
    assert.deepEqual(down.functions, [])
    assert.doesNotMatch(down.guard, /only the creator of a chat moves it into a project/)
    assert.match(down.guard, /moving a chat out of a project needs the manage role/)
    // nothing of 0003 / 0005 / 0008 / 0012 / 0020 went with it
    assert.deepEqual(down.allPolicies, up.allPolicies.filter((n) => !/\.aips_|\.aipa_share_audit_insert$/.test(n)))
    // a second down is a no-op, and up again restores exactly the state above
    await c.query('BEGIN')
    await c.query(fs.readFileSync(path.join(MIGRATIONS, '0026_shares.down.sql'), 'utf8'))
    await c.query('COMMIT')
    const u = await migrateUp(c, upOpts)
    assert.deepEqual(u.applied, MIGRATIONS_ABOVE(prev))
    assert.deepEqual(await state(c), up)
  } finally {
    await c.end().catch(() => {})
  }
})
