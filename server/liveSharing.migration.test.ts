// Migration 0030_live_sharing (ui-polish-r3 SH7): up adds the maxRole cap, the F1 policies and the per-rank column guard on top of 0027; down
// removes exactly those and gives 0027 its policies, functions and guard back; up again is the identity; the body is idempotent. The
// switch parity (F4 of the SH5 review): the SQL functions and server/domains/artifacts/sharingPolicy.ts normalizeSharing read the same defaults.
//
// A scratch database on the local test server; no Postgres with pgvector → skipped.
//
//   node --test server/liveSharing.migration.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { normalizeSharing } from './domains/artifacts/sharingPolicy.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')
const MIGRATIONS = path.join(HERE, 'migrations')
const THIS = 30
const ups = () => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.up.sql')).map((f) => Number(f.slice(0, 4)))
// these tests pin the schema AT 0030: later migrations (0031 rewrites two of 0030's functions) have their own test
const ABOVE = (n: number) => ups().filter((v) => v > n && v <= THIS).sort((a, b) => a - b)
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh7-migrations-'))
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

/** Every policy, trigger and function of the schema, with the source of the ones 0030 replaces, to compare two schema levels. */
async function level(c: pg.Client) {
  const q = async (sql: string) => (await c.query(sql)).rows
  return {
    policies: (await q(`SELECT polrelid::regclass::text || '.' || polname AS n FROM pg_policy WHERE polrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace) ORDER BY 1`)).map((r) => r.n),
    triggers: (await q(`SELECT tgrelid::regclass::text || '.' || tgname AS n FROM pg_trigger WHERE tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace) AND NOT tgisinternal ORDER BY 1`)).map((r) => r.n),
    functions: (await q(`SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS n FROM pg_proc p WHERE p.pronamespace = 'ai_prism'::regnamespace ORDER BY 1`)).map((r) => r.n),
    bodies: Object.fromEntries((await q(`SELECT proname, prosrc FROM pg_proc WHERE pronamespace = 'ai_prism'::regnamespace AND proname IN ('aipj_session_guard', 'aip_share_rank', 'aip_my_live_session_ids', 'aip_my_live_artifact_ids') ORDER BY 1`)).map((r) => [r.proname, r.prosrc])),
  }
}

test('0030 up: the maxRole cap, the two F1 policies and the per-rank column guard; down removes exactly them and gives 0027 its functions and guard back; up again is the identity', { skip: SKIP }, async () => {
  const c = await connect(`sh7m_db_${stamp}`)
  const r = await connect(`sh7m_ref_${stamp}`)
  try {
    const { migrateDown, migrateUp } = await import('./db/migrate.ts')
    await migrateUp(r, { dir: upTo(PREV()), log: quiet })
    const before = await level(r) // the schema WITHOUT 0030 (every migration below it)
    await migrateUp(c, { dir: upTo(THIS), log: quiet })
    const up = await level(c)
    assert.ok(up.functions.includes('aip_sharing_max_rank()'))
    // (policies of tables a LATER migration creates are not this migration's: only tables that already existed without 0030 count)
    const tableOf = (p: string) => p.split('.')[0]
    assert.deepEqual(up.policies.filter((p) => !before.policies.includes(p) && before.policies.some((b) => tableOf(b) === tableOf(p))), ['chat_messages.aips_live_post_update', 'chat_sessions.aips_live_post_update'], 'F1: UPDATE live(2) on the session and on the poster’s own messages')
    assert.ok(up.triggers.includes('shares.aips_live_share_chat_lock'), 'F2: the share-insert trigger that serializes a live share with a project attach exists after up')
    assert.ok(!before.triggers.includes('shares.aips_live_share_chat_lock'), '…and does not exist without 0030')
    for (const fn of ['aip_share_rank', 'aip_my_live_session_ids', 'aip_my_live_artifact_ids']) assert.match(up.bodies[fn]!, /aip_sharing_max_rank/, `${fn} is capped by maxRole`)
    assert.match(up.bodies.aipj_session_guard!, /may not change/)
    assert.match(up.bodies.aipj_session_guard!, /only the creator of a chat moves it into a project/, '0027’s rule stays')
    // a second run of the body changes nothing
    const body = fs.readFileSync(path.join(MIGRATIONS, '0030_live_sharing.up.sql'), 'utf8')
    await c.query('BEGIN')
    await c.query(body)
    await c.query(body)
    await c.query('COMMIT')
    assert.deepEqual(await level(c), up, 'idempotent')

    // down through the runner: every migration above the previous one, newest first
    const d = await migrateDown(c, { to: PREV(), dir: upTo(THIS), log: quiet })
    assert.deepEqual(d.reverted, ABOVE(PREV()).reverse())
    assert.deepEqual(await level(c), before, 'down: the schema as it was without 0030, 0027’s function bodies and guard included')
    assert.ok(!(await level(c)).triggers.includes('shares.aips_live_share_chat_lock'), 'down: the F2 trigger is gone')
    // down is idempotent run alone
    await c.query('BEGIN')
    await c.query(fs.readFileSync(path.join(MIGRATIONS, '0030_live_sharing.down.sql'), 'utf8'))
    await c.query('COMMIT')
    assert.deepEqual(await level(c), before)
    const u = await migrateUp(c, { dir: upTo(THIS), log: quiet })
    assert.deepEqual(u.applied, ABOVE(PREV()))
    assert.deepEqual(await level(c), up, 'up again: the identity')
  } finally {
    await c.end().catch(() => {})
    await r.end().catch(() => {})
  }
})

test('0030 down drops by exact name: a hand-made policy or function that merely looks like it is left alone', { skip: SKIP }, async () => {
  const c = await connect(`sh7m_name_${stamp}`)
  try {
    const { migrateUp } = await import('./db/migrate.ts')
    await migrateUp(c, { log: quiet })
    // a lookalike on another table and another function of a similar name: the down must not sweep them
    await c.query(`CREATE POLICY aips_live_post_update_mine ON ai_prism.usage_ledger FOR SELECT USING (false)`)
    await c.query(`CREATE FUNCTION ai_prism.aip_sharing_max_rank_mine() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$`)
    await c.query('BEGIN')
    await c.query(fs.readFileSync(path.join(MIGRATIONS, '0030_live_sharing.down.sql'), 'utf8'))
    await c.query('COMMIT')
    const l = await level(c)
    assert.ok(l.policies.includes('usage_ledger.aips_live_post_update_mine'))
    assert.ok(l.functions.includes('aip_sharing_max_rank_mine()'))
    assert.ok(!l.policies.includes('chat_sessions.aips_live_post_update'))
    assert.ok(!l.functions.includes('aip_sharing_max_rank()'))
  } finally {
    await c.end().catch(() => {})
  }
})

// ---- F4 (SH5 review): the switch defaults live in two places; they must agree --------------------------------------------

test('parity: aip_sharing_on / aip_sharing_max_rank read app_settings["sharing"] exactly as normalizeSharing does (no row, a wrong type, an unknown word, each key)', { skip: SKIP }, async () => {
  const c = await connect(`sh7m_par_${stamp}`)
  try {
    const { migrateUp } = await import('./db/migrate.ts')
    await migrateUp(c, { log: quiet })
    const inputs: unknown[] = [
      undefined, // no row
      {},
      null,
      'on',
      [],
      42,
      { live: 'on' },
      { live: 'off' },
      { live: 'garbage' },
      { live: true },
      { live: 1 },
      { snapshot: 'off' },
      { snapshot: 'off', live: 'on' },
      { chats: 'off', live: 'on' },
      { artifacts: 'off', live: 'on' },
      { live: 'on', chats: 'maybe', artifacts: 5 },
      { maxRole: 'view' },
      { maxRole: 'edit' },
      { maxRole: 'manage' },
      { maxRole: 'owner' },
      { maxRole: 3 },
      { maxRole: null },
      { maxRole: 'EDIT' },
    ]
    const rank = { view: 1, edit: 2, manage: 3 } as const
    for (const input of inputs) {
      await c.query(`DELETE FROM ai_prism.app_settings WHERE key = 'sharing'`)
      if (input !== undefined) await c.query(`INSERT INTO ai_prism.app_settings (key, value, updated_by_hash) VALUES ('sharing', $1::jsonb, 'test')`, [JSON.stringify(input)])
      const p = normalizeSharing(input)
      for (const mode of ['snapshot', 'live'] as const) {
        for (const [kind, key] of [['chat', 'chats'], ['artifact', 'artifacts']] as const) {
          const sql = (await c.query(`SELECT ai_prism.aip_sharing_on($1, $2) AS on`, [mode, kind])).rows[0].on
          assert.equal(sql, p[mode] === 'on' && p[key] === 'on', `${JSON.stringify(input)} ${mode}/${kind}`)
        }
      }
      const max = (await c.query(`SELECT ai_prism.aip_sharing_max_rank() AS r`)).rows[0].r
      assert.equal(max, rank[p.maxRole], `${JSON.stringify(input)} maxRole`)
    }
  } finally {
    await c.end().catch(() => {})
  }
})
