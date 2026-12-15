// pgBridgeStore against a real Postgres as the non-owner app role with FORCE RLS (sched-t2, design-schedules-jobs.md 5.3): the SQL
// of the store matches the schedule_bridges table of migration 0054, and one user can never read, change or remove another's row.
// No local Postgres with pgvector -> skipped.
//   node --test server/scheduler/bridgeStore.pg.test.ts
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
env.LOCAL_DEV_MODE ||= '1'
env.LOCAL_PGVECTOR = '1'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
const ADMIN_DB = env.PGDATABASE || 'ai_prism'
const SUPERUSER = env.PGUSER
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const SCRATCH = `sch2_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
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

let raw: pg.Client
let store: typeof import('./bridgeStore.ts').pgBridgeStore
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
  const log = { log() {}, warn() {} }
  const { migrateUp } = await import('../db/migrate.ts')
  const { applyAppGrants } = await import('../db/grants.ts')
  await migrateUp(raw, { log })
  await applyAppGrants(raw, { role: APP_ROLE, log })
  env.PGDATABASE = SCRATCH
  env.PGUSER = APP_ROLE
  store = (await import('./bridgeStore.ts')).pgBridgeStore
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

const ANA = 'ana@test.invalid'
const BOB = 'bob@test.invalid'
const T0 = new Date('2026-12-14T12:00:00Z')
const row = (over: Record<string, unknown> = {}) => ({ jobId: 468738846816894, scriptVersion: 1, state: 'active' as const, code: null, verifiedAt: T0, registeredAt: T0, ...over })

test('read of nothing is null; upsert then read round-trips every column (a job id past 2^32 survives)', { skip }, async () => {
  assert.equal(await store.read(ANA, 'tok'), null)
  await store.upsert(ANA, 'tok', row())
  const got = await store.read(ANA, 'tok')
  assert.deepEqual(got, row())
})

test('upsert replaces the owners row (one row per owner), touch changes only state, code and the check time', { skip }, async () => {
  await store.upsert(ANA, 'tok', row({ jobId: 5, scriptVersion: 2 }))
  const later = new Date(T0.getTime() + 3600_000)
  await store.touch(ANA, 'tok', { state: 'broken', code: 'bridge_missing', verifiedAt: later })
  assert.deepEqual(await store.read(ANA, 'tok'), row({ jobId: 5, scriptVersion: 2, state: 'broken', code: 'bridge_missing', verifiedAt: later }))
  assert.equal((await raw.query(`SELECT count(*)::int AS n FROM schedule_bridges WHERE owner_email = $1`, [ANA])).rows[0].n, 1)
})

test('every refusal code fits the table (the code column is a lowercase word)', { skip }, async () => {
  const codes = ['not_run_as_owner', 'sp_permission_too_broad', 'sp_permission_missing', 'script_outside_home', 'script_outdated', 'owner_inactive', 'bridge_missing', 'serverless_unavailable', 'bridge_unverified']
  for (const code of codes) {
    await store.upsert(ANA, 'tok', row({ state: 'broken', code }))
    assert.equal((await store.read(ANA, 'tok'))?.code, code)
  }
})

test('isolation: another user reads nothing, touches nothing and removes nothing of the owners row', { skip }, async () => {
  await store.upsert(ANA, 'tok', row({ jobId: 11 }))
  assert.equal(await store.read(BOB, 'tok'), null)
  await store.touch(BOB, 'tok', { state: 'broken', code: 'bridge_missing', verifiedAt: T0 })
  assert.equal(await store.remove(BOB, 'tok'), false)
  assert.deepEqual((await store.read(ANA, 'tok'))?.state, 'active')
  assert.equal(await store.remove(ANA, 'tok'), true)
  assert.equal(await store.remove(ANA, 'tok'), false)
  assert.equal(await store.read(ANA, 'tok'), null)
})

test('a user cannot write a row for somebody else (the policy checks the owner)', { skip }, async () => {
  const { withTx } = await import('../db/pool.ts')
  type DbClient = import('../db/pool.ts').DbClient
  await assert.rejects(
    withTx(BOB, 'tok', (c: DbClient) => c.query(`INSERT INTO schedule_bridges (owner_email, job_id, script_version, state) VALUES ($1, 1, 1, 'active')`, [ANA])),
    /row-level security/
  )
})
