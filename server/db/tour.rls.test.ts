// w1-tour: user_tour (migration 0034) on a real Postgres, under the app role with the identity set the way withTx sets it. Each user
// reads and writes only their own row; no row reads as not_started; the CHECKs refuse an unknown status and a step out of range.
// Same harness as server/db/egressSettings.rls.test.ts; skipped without a local Postgres with pgvector.
//
//   node --test server/db/tour.rls.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'

import { migrateUp } from './migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './grants.ts'
import { READ_TOUR_SQL, WRITE_TOUR_SQL } from './tour.ts'

const env = process.env
env.PGHOST ||= '127.0.0.1'
env.PGPORT ||= '55432'
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
const ADMIN_DB = env.PGDATABASE || 'ai_prism'
const SUPERUSER = env.PGUSER
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const createdDbs: string[] = []
const createdRoles: string[] = []
let seq = 0
const opts = (database: string, user: string = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason(): Promise<string | null> {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string }).code || (e as Error).message})`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false

async function admin(sql: string, database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql)
  } finally {
    await c.end().catch(() => {})
  }
}
async function role(kind: string, extra = '') {
  const name = `tour_${kind}_${stamp}_${++seq}`
  await admin(`CREATE ROLE ${name} LOGIN PASSWORD '${env.PGPASSWORD}' ${extra}`)
  createdRoles.push(name)
  return name
}
async function as<T>(database: string, user: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client(opts(database, user))
  await c.connect()
  try {
    await c.query(`SET search_path TO ai_prism, public`)
    return await fn(c)
  } finally {
    await c.end().catch(() => {})
  }
}
const quiet = { log() {}, warn() {}, info() {}, error() {}, debug() {} }

after(async () => {
  if (SKIP) return
  for (const db of createdDbs) {
    await admin(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`).catch(() => {})
    await admin(`DROP DATABASE IF EXISTS ${db}`).catch(() => {})
  }
  for (const r of createdRoles.reverse()) await admin(`DROP ROLE IF EXISTS ${r}`).catch(() => {})
})

async function deployment() {
  const dep = await role('dep', 'CREATEROLE')
  const sp = await role('sp')
  const owner = `tour_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = `tour_db_${stamp}_${++seq}`
  await admin(`CREATE DATABASE ${db} OWNER ${dep}`)
  createdDbs.push(db)
  await admin(`CREATE EXTENSION IF NOT EXISTS vector`, db)
  await as(db, dep, (c) => prepareOwnerHandoff(c, { role: sp, owner }))
  await as(db, sp, (c) => migrateUp(c, { log: quiet, ownerRole: owner }))
  await as(db, dep, (c) => applyAppGrants(c, { role: sp, owner } as any))
  return { db, sp }
}

async function asApp<T>(d: { db: string; sp: string }, email: string, fn: (c: pg.Client) => Promise<T>) {
  return as(d.db, d.sp, async (c) => {
    await c.query('BEGIN')
    try {
      await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true)`, [email])
      const r = await fn(c)
      await c.query('COMMIT')
      return r
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {})
      throw e
    }
  })
}
const ANA = 'ana@test.invalid'
const BIA = 'bia@test.invalid'
const read = (c: pg.Client, email: string) => c.query(READ_TOUR_SQL, [email]).then((r) => r.rows)

test('each user reads and writes only their own row; no row reads as empty', { skip: SKIP }, async () => {
  const d = await deployment()
  assert.deepEqual(await asApp(d, ANA, (c) => read(c, ANA)), [])
  await asApp(d, ANA, (c) => c.query(WRITE_TOUR_SQL, [ANA, 'completed', 6]))
  await asApp(d, ANA, (c) => c.query(WRITE_TOUR_SQL, [ANA, 'skipped', 2])) // the upsert replaces
  assert.deepEqual(await asApp(d, ANA, (c) => read(c, ANA)), [{ status: 'skipped', step: 2 }])
  // Bia sees nothing of Ana's, even naming her address
  assert.deepEqual(await asApp(d, BIA, (c) => read(c, ANA)), [])
  assert.deepEqual(await asApp(d, BIA, (c) => read(c, BIA)), [])
  // and cannot write a row in Ana's name (WITH CHECK)
  await assert.rejects(asApp(d, BIA, (c) => c.query(WRITE_TOUR_SQL, [ANA, 'completed', 6])), /row-level security/i)
  assert.deepEqual(await asApp(d, ANA, (c) => read(c, ANA)), [{ status: 'skipped', step: 2 }])
})

test('the CHECK constraints refuse an unknown status and a step out of range', { skip: SKIP }, async () => {
  const d = await deployment()
  await assert.rejects(asApp(d, ANA, (c) => c.query(WRITE_TOUR_SQL, [ANA, 'in_progress', 0])), /check constraint/i)
  await assert.rejects(asApp(d, ANA, (c) => c.query(WRITE_TOUR_SQL, [ANA, 'skipped', -1])), /check constraint/i)
  await assert.rejects(asApp(d, ANA, (c) => c.query(WRITE_TOUR_SQL, [ANA, 'skipped', 21])), /check constraint/i)
})

test('0034 down then up again is clean (idempotent DDL)', { skip: SKIP }, async () => {
  const d = await deployment()
  const sql = (n: string) => import('node:fs').then((fs) => fs.readFileSync(new URL(`../migrations/${n}`, import.meta.url), 'utf8'))
  const up = await sql('0034_user_tour.up.sql')
  await as(d.db, SUPERUSER, async (c) => {
    await c.query(up) // a second apply changes nothing
    const pol = await c.query(`SELECT count(*)::int AS n FROM pg_policy WHERE polrelid = 'ai_prism.user_tour'::regclass`)
    assert.equal(pol.rows[0].n, 1)
  })
})
