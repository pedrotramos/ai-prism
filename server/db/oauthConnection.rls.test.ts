// runner-t7 (D60): the optional OAuth connection on a real Postgres. app_settings['oauth_connection'] is read by everyone and written only
// with the admin flag, with its admin_audit row ('oauth_connection.update') in the same transaction; the health row can be moved ONLY through
// ai_prism.oauth_connection_report(ok, code), which sets the three health fields and nothing else (migration 0042).
// Same harness as egressSettings.rls.test.ts; skipped without a local Postgres with pgvector.
//
//   node --test server/db/oauthConnection.rls.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'

import { migrateUp } from './migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './grants.ts'
import { readOauthSettings, writeOauthSettingsTx, readOauthHealth, reportOauthHealth, OAUTH_CONNECTION_KEY } from './oauthConnection.ts'

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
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
  const name = `ocn_${kind}_${stamp}_${++seq}`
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
  const owner = `ocn_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = `ocn_db_${stamp}_${++seq}`
  await admin(`CREATE DATABASE ${db} OWNER ${dep}`)
  createdDbs.push(db)
  await admin(`CREATE EXTENSION IF NOT EXISTS vector`, db)
  await as(db, dep, (c) => prepareOwnerHandoff(c, { role: sp, owner }))
  await as(db, sp, (c) => migrateUp(c, { log: quiet, ownerRole: owner }))
  await as(db, dep, (c) => applyAppGrants(c, { role: sp, owner } as any))
  return { db, sp }
}

// writeExternalAssetOrigins uses withTx (the pooled app identity); the RLS proof drives the same SQL through the SP role with
// the identity set the way withTx sets it.
async function asApp<T>(d: { db: string; sp: string }, who: { email: string; admin: boolean }, fn: (c: pg.Client) => Promise<T>) {
  return as(d.db, d.sp, async (c) => {
    await c.query('BEGIN')
    try {
      await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true)`, [who.email, who.admin ? 'on' : 'off'])
      const r = await fn(c)
      await c.query('COMMIT')
      return r
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {})
      throw e
    }
  })
}

const ON = { enabled: true, features: { offlineSchedules: true, budgetUsage: false } }
const WRITE_SQL = `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ($1, $2::jsonb, 'h', NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`

test('settings: everyone reads (absent = disabled); only an admin writes; the write and ONE oauth_connection.update audit row share a transaction', { skip: SKIP }, async () => {
  const d = await deployment()
  const user = { email: 'bob@test.invalid', admin: false }
  const adm = { email: 'ana@test.invalid', admin: true }
  assert.deepEqual(await asApp(d, user, (c) => readOauthSettings(c)), { enabled: false, features: { offlineSchedules: false, budgetUsage: false } })
  await assert.rejects(asApp(d, user, (c) => c.query(WRITE_SQL, [OAUTH_CONNECTION_KEY, JSON.stringify(ON)])), /row-level security|permission denied/i)
  await assert.rejects(asApp(d, user, (c) => writeOauthSettingsTx(c, user.email, ON)))
  await asApp(d, adm, (c) => writeOauthSettingsTx(c, adm.email, ON))
  assert.deepEqual(await asApp(d, user, (c) => readOauthSettings(c)), ON)
  const rows = await as(d.db, SUPERUSER, async (c) => {
    await c.query(`SELECT set_config('app.is_admin', 'on', false)`)
    return (await c.query(`SELECT action, target, details FROM admin_audit WHERE action = 'oauth_connection.update'`)).rows
  })
  assert.equal(rows.length, 1, 'the refused writes left no audit row')
  assert.deepEqual(rows[0].details.features, { offlineSchedules: true, budgetUsage: false })
  assert.equal(JSON.stringify(rows[0]).includes('bob@test.invalid'), false)
})

test('AC4 health: oauth_connection_report() sets only last_ok_at / last_error_at / last_error_code, as the app role, with no admin flag', { skip: SKIP }, async () => {
  const d = await deployment()
  const user = { email: 'bob@test.invalid', admin: false }
  assert.deepEqual(await asApp(d, user, (c) => readOauthHealth(c)), { lastOkAt: null, lastErrorAt: null, lastErrorCode: null })
  await asApp(d, user, (c) => reportOauthHealth(c, false, 'timeout'))
  let h = await asApp(d, user, (c) => readOauthHealth(c))
  assert.equal(h.lastErrorCode, 'timeout')
  assert.ok(h.lastErrorAt && h.lastOkAt === null)
  await asApp(d, user, (c) => reportOauthHealth(c, true, null))
  h = await asApp(d, user, (c) => readOauthHealth(c))
  assert.ok(h.lastOkAt)
  assert.equal(h.lastErrorCode, 'timeout', 'a success does not erase the last error: the window compares the two times')
  // a code that is not a fixed code is refused (it could carry text)
  await assert.rejects(asApp(d, user, (c) => reportOauthHealth(c, false, 'Bearer abc.def')), /invalid|check|violates/i)
  // A syntactically safe code that is not in the published fixed-code set must also be rejected.
  await assert.rejects(asApp(d, user, (c) => reportOauthHealth(c, false, 'forged_health_status')), /invalid|check|violates/i)
  // the table itself is read-only for the app role: no direct write, update or delete, admin or not
  for (const who of [user, { email: 'ana@test.invalid', admin: true }]) {
    for (const sql of [
      `UPDATE oauth_connection_health SET last_error_code = 'x'`,
      `INSERT INTO oauth_connection_health (id, last_error_code) VALUES (2, 'x')`,
      `DELETE FROM oauth_connection_health`,
    ]) {
      const n = await asApp(d, who, async (c) => {
        try {
          return (await c.query(sql)).rowCount
        } catch {
          return 0 // denied by a policy error is as good as 0 rows
        }
      })
      assert.equal(n, 0, `${who.email}: ${sql}`)
    }
  }
  h = await asApp(d, user, (c) => readOauthHealth(c))
  assert.equal(h.lastErrorCode, 'timeout')
  // the function touches no other table: app_settings still has no oauth key
  assert.deepEqual(await asApp(d, user, (c) => readOauthSettings(c)), { enabled: false, features: { offlineSchedules: false, budgetUsage: false } })
})
