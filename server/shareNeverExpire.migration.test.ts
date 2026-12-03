// Migration 0031_share_never_expires (w1-share): up drops NOT NULL on shares.expires_at and rewrites every share-liveness check
// (aip_share_valid, aip_admin_list_shares, the chat-session guard) to `expires_at IS NULL OR expires_at > now()`; down gives each its
// previous body back, stamps a finite expiry on every NULL row, then restores NOT NULL; up again is the identity; the body is idempotent.
//
// A scratch database on the local test server; no Postgres with pgvector → skipped.
//
//   node --test server/shareNeverExpire.migration.test.ts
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
const THIS = 31
const ups = () => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.up.sql')).map((f) => Number(f.slice(0, 4)))
const ABOVE = (n: number) => ups().filter((v) => v > n).sort((a, b) => a - b)
const PREV = () => Math.max(...ups().filter((v) => v < THIS))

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w1s-migrations-'))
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

const NAMES = ['aip_share_valid', 'aip_admin_list_shares', 'aipj_session_guard']
async function level(c: pg.Client) {
  const q = async (sql: string) => (await c.query(sql)).rows
  return {
    nullable: (await q(`SELECT is_nullable FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name = 'shares' AND column_name = 'expires_at'`))[0].is_nullable,
    policies: (await q(`SELECT polrelid::regclass::text || '.' || polname AS n FROM pg_policy WHERE polrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace) ORDER BY 1`)).map((r) => r.n),
    functions: (await q(`SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS n FROM pg_proc p WHERE p.pronamespace = 'ai_prism'::regnamespace ORDER BY 1`)).map((r) => r.n),
    bodies: Object.fromEntries((await q(`SELECT proname, prosrc FROM pg_proc WHERE pronamespace = 'ai_prism'::regnamespace AND proname = ANY($1::text[]) ORDER BY 1`.replace('$1', `ARRAY['${NAMES.join("','")}']`))).map((r) => [r.proname, r.prosrc])),
  }
}

test('0031 up: expires_at accepts NULL and every liveness check treats NULL as never expiring; down restores the bodies, stamps a finite expiry on NULL rows and NOT NULL; up again is the identity', { skip: SKIP }, async () => {
  const c = await connect(`w1s_db_${stamp}`)
  const r = await connect(`w1s_ref_${stamp}`)
  try {
    const { migrateDown, migrateUp } = await import('./db/migrate.ts')
    await migrateUp(r, { dir: upTo(PREV()), log: quiet })
    const before = await level(r)
    assert.equal(before.nullable, 'NO')
    await migrateUp(c, { log: quiet })
    const up = await level(c)
    assert.equal(up.nullable, 'YES', 'expires_at may be NULL')
    // scoped to the share tables 0031 touches: a LATER migration (new tables, new policies) must not break this guard
    const ofShares = (ps: string[]) => ps.filter((p) => /^shares?(_recipients)?\./.test(p))
    assert.deepEqual(ofShares(up.policies), ofShares(before.policies), 'no policy is added or dropped on the share tables')
    assert.deepEqual(up.functions, before.functions, 'no function is added or dropped')
    for (const fn of NAMES) {
      assert.match(up.bodies[fn]!, /expires_at IS NULL OR [a-z.]*expires_at > now\(\)/, `${fn}: NULL is live`)
      assert.notEqual(up.bodies[fn], before.bodies[fn])
    }
    // no share-liveness check left that rejects NULL: every ai_prism function that reads shares.expires_at has the NULL branch
    const bad = await c.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'ai_prism'::regnamespace AND prosrc ~ 'expires_at > now\\(\\)' AND prosrc !~ 'expires_at IS NULL OR'`)
    assert.deepEqual(bad.rows, [])
    // idempotent body
    const body = fs.readFileSync(path.join(MIGRATIONS, '0031_share_never_expires.up.sql'), 'utf8')
    await c.query('BEGIN')
    await c.query(body)
    await c.query(body)
    await c.query('COMMIT')
    assert.deepEqual(await level(c), up, 'idempotent')

    // a NULL row, then down: it gets a finite expiry and NOT NULL is back
    await c.query(`INSERT INTO chat_sessions (id, user_email, title, model) VALUES (910001, 'o@x.invalid', 't', 'm')`)
    await c.query(`INSERT INTO shares (token, mode, kind, session_id, title, created_by, expires_at, snapshot) VALUES ('NEVERTOKEN000000000000', 'snapshot', 'chat', 910001, 't', 'o@x.invalid', NULL, '{"v":1,"messages":[],"artifacts":[],"images":[]}'::jsonb)`)
    const d = await migrateDown(c, { to: PREV(), log: quiet })
    assert.deepEqual(d.reverted, ABOVE(PREV()).reverse(), 'every migration above the previous one, newest first (a later one rides along)')
    assert.deepEqual(await level(c), before, 'down: the schema as it was without 0031')
    const row = (await c.query(`SELECT expires_at > now() AS future FROM shares WHERE token = 'NEVERTOKEN000000000000'`)).rows[0]
    assert.equal(row.future, true, 'the NULL row got a finite, future expiry')
    // down alone is idempotent
    await c.query('BEGIN')
    await c.query(fs.readFileSync(path.join(MIGRATIONS, '0031_share_never_expires.down.sql'), 'utf8'))
    await c.query('COMMIT')
    assert.deepEqual(await level(c), before)
    const u = await migrateUp(c, { log: quiet })
    assert.deepEqual(u.applied, ABOVE(PREV()))
    assert.deepEqual(await level(c), up, 'up again: the identity')
  } finally {
    await c.end().catch(() => {})
    await r.end().catch(() => {})
  }
})
