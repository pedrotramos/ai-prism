// Migration 0061 (sched-g-t8): the jobs-based schedules path is retired, so schedule_bridges is dropped. The down file recreates it EMPTY with the same columns,
// FORCE RLS and the two policies 0054 made (owner ALL, scheduler read), so a rollback to 0060 leaves the old code a working table.
//
//   PGPORT=<port> node --test server/db/scheduleBridgesRetired.rls.test.ts       (skipped without a local Postgres with pgvector)
import { revertedAbove } from '../../tests/helpers/migrationVersions.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
const ADMIN_DB = env.PGDATABASE || 'ai_prism'
const SUPERUSER = env.PGUSER
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const SCRATCH = `sgb8_${stamp}`
const conn = (database: string, user = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason(): Promise<string | null> {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(conn(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string }).code})`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = await skipReason()
const skip = SKIP || false

let raw: pg.Client // the superuser on the scratch database: fixtures and raw checks, past RLS
const quiet = { log() {}, warn() {} }

async function setup() {
  const adm = new pg.Client(conn(ADMIN_DB))
  await adm.connect()
  try {
    const hasRole = await adm.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await adm.query(fs.readFileSync(path.join(HERE, '..', '..', 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    await adm.query(`CREATE DATABASE ${SCRATCH}`)
  } finally {
    await adm.end()
  }
  raw = new pg.Client(conn(SCRATCH))
  await raw.connect()
  await raw.query(`CREATE EXTENSION IF NOT EXISTS vector`)
  const { migrateUp } = await import('./migrate.ts')
  const { applyAppGrants } = await import('./grants.ts')
  await migrateUp(raw, { log: quiet })
  await applyAppGrants(raw, { role: APP_ROLE, log: quiet })
}
if (!SKIP) await setup()

after(async () => {
  if (SKIP) return
  await raw?.end().catch(() => {})
  const adm = new pg.Client(conn(ADMIN_DB))
  await adm.connect().catch(() => {})
  await adm.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${SCRATCH}' AND pid <> pg_backend_pid()`).catch(() => {})
  await adm.query(`DROP DATABASE IF EXISTS ${SCRATCH}`).catch(() => {})
  await adm.end().catch(() => {})
})


const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows
const MIG = (f: string) => fs.readFileSync(path.join(HERE, '..', 'migrations', f), 'utf8')
const exists = async () => (await q(`SELECT 1 FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace AND relname = 'schedule_bridges'`)).length
const ANA = 'ana@test.invalid'
const BOB = 'bob@test.invalid'
async function asApp<T>(email: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client(conn(SCRATCH, APP_ROLE))
  await c.connect()
  try {
    await c.query('BEGIN')
    await c.query(`SET LOCAL search_path TO ai_prism, public`)
    await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.scheduler', 'off', true)`, [email])
    const r = await fn(c)
    await c.query('COMMIT')
    return r
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    await c.end().catch(() => {})
  }
}

test('0061 up: schedule_bridges is gone on a fully migrated database, and 0054 still owns the other four schedule tables', { skip }, async () => {
  assert.equal(await exists(), 0)
  for (const t of ['schedules', 'schedule_contents', 'schedule_runs', 'schedule_dispatches', 'schedule_grants']) {
    assert.equal((await q(`SELECT 1 FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace AND relname = $1`, [t])).length, 1, t)
  }
})

test('0061 down recreates schedule_bridges EMPTY with the original columns, FORCE RLS and the two policies; up drops it again (rows and all)', { skip }, async () => {
  const { migrateDown, migrateUp } = await import('./migrate.ts')
  const { applyAppGrants } = await import('./grants.ts')
  const down = await migrateDown(raw, { log: quiet, to: 60 })
  assert.deepEqual(down.reverted, revertedAbove(60)) // every migration above 0060, derived from the files
  assert.equal(await exists(), 1)
  assert.equal((await q(`SELECT count(*)::int AS n FROM ai_prism.schedule_bridges`))[0].n, 0, 'recreated EMPTY')
  const cols = await q(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name = 'schedule_bridges' ORDER BY ordinal_position`)
  assert.deepEqual(cols.map((c) => [c.column_name, c.data_type, c.is_nullable]), [
    ['owner_email', 'text', 'NO'], ['job_id', 'bigint', 'NO'], ['script_version', 'integer', 'NO'], ['state', 'text', 'NO'], ['code', 'text', 'YES'],
    ['verified_at', 'timestamp with time zone', 'YES'], ['registered_at', 'timestamp with time zone', 'NO'],
  ])
  const rel = (await q(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace AND relname = 'schedule_bridges'`))[0]
  assert.deepEqual([rel.relrowsecurity, rel.relforcerowsecurity], [true, true])
  const pol = await q(`SELECT polname, polcmd FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE c.relname = 'schedule_bridges' ORDER BY polname`)
  assert.deepEqual(pol.map((p) => [p.polname, p.polcmd]), [['aisc_bridges_owner', '*'], ['aisc_bridges_sched_read', 'r']])
  assert.equal((await q(`SELECT conname FROM pg_constraint WHERE conrelid = 'ai_prism.schedule_bridges'::regclass AND contype = 'c'`)).length, 2, 'the state and code CHECKs')
  // the policies work: the owner's own row, nobody else's
  await applyAppGrants(raw, { role: APP_ROLE, log: quiet })
  await asApp(ANA, (c) => c.query(`INSERT INTO ai_prism.schedule_bridges (owner_email, job_id) VALUES ($1, 42)`, [ANA]))
  assert.equal((await asApp(BOB, (c) => c.query(`SELECT 1 FROM ai_prism.schedule_bridges`))).rowCount, 0)
  assert.equal((await asApp(ANA, (c) => c.query(`SELECT 1 FROM ai_prism.schedule_bridges`))).rowCount, 1)
  await migrateUp(raw, { log: quiet })
  assert.equal(await exists(), 0, 'up drops the table even with a row in it')
})

test('both 0061 files are idempotent (each runs twice)', { skip }, async () => {
  const up = MIG('0061_drop_schedule_bridges.up.sql')
  const dn = MIG('0061_drop_schedule_bridges.down.sql')
  await raw.query(up)
  await raw.query(up)
  assert.equal(await exists(), 0)
  await raw.query(dn)
  await raw.query(dn)
  assert.equal(await exists(), 1)
  assert.equal((await q(`SELECT count(*)::int AS n FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE c.relname = 'schedule_bridges'`))[0].n, 2)
  await raw.query(up)
  assert.equal(await exists(), 0)
})
