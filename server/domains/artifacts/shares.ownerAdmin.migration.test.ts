// Migration 0029_share_owner_admin (ui-polish-r3 SH6): up adds the two source-owner policies, the two admin functions and the narrower
// share guard; down removes exactly them (by name) and gives aips_share_guard its 0027 body back; up again is the identity; the body is
// idempotent. A scratch database on the local test server; no Postgres with pgvector → skipped.
//
//   node --test server/domains/artifacts/shares.ownerAdmin.migration.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..', '..', '..')
const MIGRATIONS = path.join(HERE, '..', '..', 'migrations')
const THIS = 29
// these tests pin the schema AT 0027: they migrate a scratch database up to 0027 only (later migrations have their own test)


const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../../tests/helpers/requirePgPort.mjs'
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

/** Everything 0027 owns or touches, read back from the catalog (the policies and triggers by name, the functions by signature). */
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

/** The policies, triggers and function signatures of a database, to compare two schema levels. */
async function level(c: pg.Client) {
  const s = await state(c)
  return { policies: s.allPolicies, triggers: (await c.query(`SELECT tgrelid::regclass::text || '.' || tgname AS n FROM pg_trigger WHERE tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace) AND NOT tgisinternal ORDER BY 1`)).rows.map((r) => r.n), functions: (await c.query(`SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS n FROM pg_proc p WHERE p.pronamespace = 'ai_prism'::regnamespace ORDER BY 1`)).rows.map((r) => r.n) }
}
const upTo = (max: number) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh6-migrations-'))
  tmpDirs.push(dir)
  for (const f of fs.readdirSync(MIGRATIONS)) if (Number(f.slice(0, 4)) <= max) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f))
  return dir
}
const tmpDirs: string[] = []
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
})

test('0029: up adds two policies and two definer functions and narrows the guard; down removes exactly them; up again is the identity; the body is idempotent', { skip: SKIP }, async () => {
  const ref = `sh6m_ref_${stamp}`
  const name = `sh6m_db_${stamp}`
  for (const n of [ref, name]) {
    await superuser(`CREATE DATABASE ${n}`)
    created.push(n)
  }
  const { migrateDown, migrateUp } = await import('../../db/migrate.ts')
  const connect = async (db: string) => {
    const c = new pg.Client(opts(db))
    await c.connect()
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    return c
  }
  const r = await connect(ref)
  const c = await connect(name)
  try {
    await migrateUp(r, { dir: upTo(28), log: quiet })
    const at28 = await level(r)
    await migrateUp(c, { dir: upTo(THIS), log: quiet })
    const at29 = await level(c)
    const guardOf = async (cl: pg.Client) => (await cl.query(`SELECT prosrc FROM pg_proc WHERE proname = 'aips_share_guard' AND pronamespace = 'ai_prism'::regnamespace`)).rows[0].prosrc as string
    assert.match(await guardOf(c), /only the share''s creator changes its expiry/)
    assert.deepEqual(
      at29.policies.filter((p) => !at28.policies.includes(p)),
      ['shares.aips_source_owner_read', 'shares.aips_source_owner_revoke']
    )
    assert.deepEqual(
      at29.functions.filter((f) => !at28.functions.includes(f)),
      ['aip_admin_list_shares(p_limit integer, p_before_at timestamp with time zone, p_before_id bigint)', 'aip_admin_revoke_share(sid bigint)']
    )
    // the body alone, twice: idempotent
    const upSql = fs.readFileSync(path.join(MIGRATIONS, '0029_share_owner_admin.up.sql'), 'utf8')
    const downSql = fs.readFileSync(path.join(MIGRATIONS, '0029_share_owner_admin.down.sql'), 'utf8')
    await c.query(upSql)
    await c.query(upSql)
    assert.deepEqual(await level(c), at29)
    // down: exactly the schema of 0028, the guard of 0027 again; twice is a no-op
    await c.query(downSql)
    await c.query(downSql)
    assert.deepEqual(await level(c), at28)
    assert.doesNotMatch(await guardOf(c), /only the share''s creator changes its expiry/)
    assert.match(await guardOf(c), /a revoked share cannot be revoked again or restored/)
    await c.query(upSql)
    assert.deepEqual(await level(c), at29, 'up again: the schema of 0029')
    // through the runner: down --to 28 reverts only 0029, and no migration number below it is touched
    const d = await migrateDown(c, { to: 28, dir: upTo(THIS), log: quiet })
    assert.deepEqual(d.reverted, [29])
    assert.deepEqual(await level(c), at28)
  } finally {
    await c.end().catch(() => {})
    await r.end().catch(() => {})
  }
})
