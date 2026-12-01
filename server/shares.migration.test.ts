// Migration 0027_shares (ui-polish-r3 SH5): up creates the tables, functions, triggers and policies; down removes exactly them and gives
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
const THIS = 27
// these tests pin the schema AT 0027: they migrate a scratch database up to 0027 only (later migrations have their own test)
const MIGRATIONS_ABOVE = (n: number) => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.up.sql')).map((f) => Number(f.slice(0, 4))).filter((v) => v > n && v <= THIS).sort((a, b) => a - b)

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh5-migrations-'))
  tmpDirs.push(dir)
  for (const f of fs.readdirSync(MIGRATIONS)) if (Number(f.slice(0, 4)) <= max) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f))
  return dir
}
const tmpDirs: string[] = []
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
})

test('0027 down drops ONLY what 0027 up created: the schema equals a database at 0026 (its four aips_ gates and the artifact.delete trigger stay); up again is the identity', { skip: SKIP }, async () => {
  const ref = `sh5m_ref_${stamp}`
  const name = `sh5m_down_${stamp}`
  for (const n of [ref, name]) {
    await superuser(`CREATE DATABASE ${n}`)
    created.push(n)
  }
  const { migrateUp } = await import('./db/migrate.ts')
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
    await migrateUp(r, { dir: upTo(26), log: quiet })
    const at26 = await level(r)
    assert.ok(at26.policies.some((p) => p === 'chat_decks.aips_owner_delete_gate') && at26.policies.some((p) => p === 'chat_decks.aips_session_owner_delete'), '0026 owns the delete gate and the owner delete policy')
    // the database as of 0027 (later migrations build on 0027's policies and functions, so their downs run first: their own tests)
    await migrateUp(c, { dir: upTo(THIS), log: quiet }) // THIS = 27: 0027 is the top here, later migrations (0028, 0029, 0030) have their own tests
    const at27 = await level(c)
    // 0027's own body run alone (not through the runner), twice: it must not touch 0026's policies
    const upSql = fs.readFileSync(path.join(MIGRATIONS, '0027_shares.up.sql'), 'utf8')
    const downSql = fs.readFileSync(path.join(MIGRATIONS, '0027_shares.down.sql'), 'utf8')
    await c.query(downSql)
    assert.deepEqual(await level(c), at26, 'down: exactly the schema of 0026, nothing of 0026 dropped')
    for (const t of ['chat_decks', 'chat_spreadsheets', 'chat_documents', 'chat_images']) {
      const p = (await c.query(`SELECT polname, polpermissive FROM pg_policy WHERE polrelid = 'ai_prism.${t}'::regclass AND polname IN ('aips_owner_delete_gate', 'aips_session_owner_delete') ORDER BY 1`)).rows
      assert.deepEqual(p, [{ polname: 'aips_owner_delete_gate', polpermissive: false }, { polname: 'aips_session_owner_delete', polpermissive: true }], t)
    }
    await c.query(downSql) // idempotent
    assert.deepEqual(await level(c), at26)
    await c.query(upSql)
    await c.query(upSql) // and the up body leaves 0026's policies as they were (it neither drops nor recreates them)
    assert.deepEqual(await level(c), at27, 'up again: the schema of 0027')
    // through the runner as well: down --to 26 reverts only 0027
    const { migrateDown } = await import('./db/migrate.ts')
    const dopts = { to: 26, dir: upTo(THIS), log: quiet }
    const d = await migrateDown(c, dopts)
    assert.deepEqual(d.reverted, MIGRATIONS_ABOVE(26).filter((v) => v <= 27).reverse()) // this database stops at 0027
    assert.deepEqual(await level(c), at26)
  } finally {
    await c.end().catch(() => {})
    await r.end().catch(() => {})
  }
})

test('0027: up creates the share tables, six functions, the guards and the aips_ policies; down removes exactly them; up again is the identity', { skip: SKIP }, async () => {
  const name = `sh5m_db_${stamp}`
  await superuser(`CREATE DATABASE ${name}`)
  created.push(name)
  const c = new pg.Client(opts(name))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    const { migrateDown, migrateUp } = await import('./db/migrate.ts')
    const upOpts = { dir: upTo(THIS), log: quiet }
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
      'shares.aips_live_share_chat_lock', // 0030 (SH7): serializes a live share with a project attach
      'shares.aips_share_guard',
    ])
    assert.ok(up.policies.some((p) => p.polname === 'aips_owner_delete_gate' && p.polpermissive === false), 'the delete gate is restrictive')
    assert.ok(up.policies.some((p) => p.polname === 'aipa_share_audit_insert'))
    assert.match(up.guard, /only the creator of a chat moves it into a project/)

    // the body is idempotent: running it again changes nothing
    const body = fs.readFileSync(path.join(MIGRATIONS, '0027_shares.up.sql'), 'utf8')
    await c.query('BEGIN')
    await c.query(body)
    await c.query(body)
    // 0030 replaces four of 0027's functions and its session guard: a replay of 0027 is followed by the later bodies, in order
    for (const f of fs.readdirSync(MIGRATIONS).filter((n) => n.endsWith('.up.sql') && Number(n.slice(0, 4)) > THIS).sort()) await c.query(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'))
    await c.query('COMMIT')
    assert.deepEqual(await state(c), up)

    // down reverts every migration above the previous one, newest first, and takes exactly 0027's objects with it
    const before = MIGRATIONS_ABOVE(THIS - 1)
    assert.ok(before.includes(THIS))
    const prev = Math.max(...fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.up.sql')).map((f) => Number(f.slice(0, 4))).filter((v) => v < THIS))
    const downOpts = { to: prev, dir: upTo(THIS), log: quiet }
    const d = await migrateDown(c, downOpts)
    assert.deepEqual(d.reverted, MIGRATIONS_ABOVE(prev).reverse())
    const down = await state(c)
    assert.deepEqual(down.tables, [])
    // the only aips_ policies left are 0026's: the permissive owner delete and the restrictive gate, on each of the four artifact tables
    assert.deepEqual(down.policies.map((p) => `${p.t}.${p.polname}`), ['chat_decks', 'chat_documents', 'chat_images', 'chat_spreadsheets'].flatMap((t) => [`${t}.aips_owner_delete_gate`, `${t}.aips_session_owner_delete`]))
    assert.deepEqual(down.triggers, [])
    assert.deepEqual(down.functions, [])
    assert.doesNotMatch(down.guard, /only the creator of a chat moves it into a project/)
    assert.match(down.guard, /moving a chat out of a project needs the manage role/)
    // nothing of 0003 / 0005 / 0008 / 0012 / 0020 went with it
    // only 0027's own policies go (0026's aips_session_owner_delete and aips_owner_delete_gate are NOT among them: see the test above)
    // (the down also reverted every migration ABOVE 0027, newest first: 0028's user_skill_prefs policy went before it)
    assert.deepEqual(down.allPolicies, up.allPolicies.filter((n) => !/^user_skill_prefs\./.test(n)).filter((n) => !/\.(aips_live_|aips_session_owner_(read|update)$|aips_(read|insert|update|delete|maint_read|maint_delete)$)|\.aipa_share_audit_insert$/.test(n)))
    // a second down is a no-op, and up again restores exactly the state above
    await c.query('BEGIN')
    await c.query(fs.readFileSync(path.join(MIGRATIONS, '0027_shares.down.sql'), 'utf8'))
    await c.query('COMMIT')
    const u = await migrateUp(c, upOpts)
    assert.deepEqual(u.applied, MIGRATIONS_ABOVE(prev))
    assert.deepEqual(await state(c), up)
  } finally {
    await c.end().catch(() => {})
  }
})
