// aip_sched_key_carriers under the REAL deployment roles (QA r2/1): the migration owner is a non-superuser role WITHOUT bypassrls, the app SP is a different role,
// and FORCE row-level security binds both. The definer-only policy aisg_definer_sched (0056) is what lets the function read schedule_grants, so this is the test
// that proves the policy, which a superuser-owned scratch database (server/db/scheduleTokenKeys.rls.test.ts) cannot: a superuser owner bypasses every policy.
// Same harness as oauthConnection.rls.test.ts; skipped without a local Postgres with pgvector.
//   PGPORT=<port> node --test server/db/scheduleKeyCarriers.owner.rls.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'

import { migrateUp } from './migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './grants.ts'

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
  const name = `skc_${kind}_${stamp}_${++seq}`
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
  const owner = `skc_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = `skc_db_${stamp}_${++seq}`
  await admin(`CREATE DATABASE ${db} OWNER ${dep}`)
  createdDbs.push(db)
  await admin(`CREATE EXTENSION IF NOT EXISTS vector`, db)
  await as(db, dep, (c) => prepareOwnerHandoff(c, { role: sp, owner }))
  await as(db, sp, (c) => migrateUp(c, { log: quiet, ownerRole: owner }))
  await as(db, dep, (c) => applyAppGrants(c, { role: sp, owner } as never))
  return { db, sp, owner }
}

type Who = { email?: string; admin?: boolean; scheduler?: boolean }
async function asApp<T>(d: { db: string; sp: string }, who: Who, fn: (c: pg.Client) => Promise<T>) {
  return as(d.db, d.sp, async (c) => {
    await c.query('BEGIN')
    try {
      await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true), set_config('app.scheduler', $3, true)`, [who.email ?? '', who.admin ? 'on' : 'off', who.scheduler ? 'on' : 'off'])
      const r = await fn(c)
      await c.query('COMMIT')
      return r
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {})
      throw e
    }
  })
}

test('the migration owner is a non-superuser without bypassrls, the SP is another role, and both are bound by FORCE RLS', { skip: SKIP }, async () => {
  const d = await deployment()
  const r = (await admin(`SELECT pg_get_userbyid(c.relowner) AS owner, o.rolsuper, o.rolbypassrls, c.relforcerowsecurity FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner WHERE c.relnamespace = 'ai_prism'::regnamespace AND c.relname = 'schedule_grants'`, d.db)).rows[0]
  assert.equal(r.owner, d.owner)
  assert.deepEqual([r.rolsuper, r.rolbypassrls, r.relforcerowsecurity], [false, false, true])
  const f = (await admin(`SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef FROM pg_proc p WHERE p.proname = 'aip_sched_key_carriers' AND p.pronamespace = 'ai_prism'::regnamespace`, d.db)).rows[0]
  assert.deepEqual([f.owner, f.prosecdef], [d.owner, true])
})

test('r2/1 as the real owner role: the scheduler identity gets the carriers (schedule or not), everyone else an error; a plain SELECT still sees no row', { skip: SKIP }, async () => {
  const d = await deployment()
  const env1 = Buffer.concat([Buffer.from([1]), Buffer.alloc(40, 7)])
  for (const [o, key, state] of [['ana@test.invalid', 'k1', 'active'], ['bob@test.invalid', 'k2', 'active'], ['cleo@test.invalid', 'k1', 'active'], ['dan@test.invalid', 'k1', 'invalid']] as const) {
    await asApp(d, { email: o }, (c) =>
      c.query(`INSERT INTO schedule_grants (owner_email, client_id_hash, key_id, enc_refresh, scopes, subject_hash, state, code, granted_at, session_expires_at) VALUES ($1, $2, $3, $4, '{sql}', $2, $5, CASE WHEN $5 = 'invalid' THEN 'grant_revoked' END, now(), now() + interval '365 days')`, [o, 'c'.repeat(64), key, env1, state])
    )
  }
  const rows = await asApp(d, { scheduler: true }, async (c) => (await c.query(`SELECT * FROM aip_sched_key_carriers('k1')`)).rows)
  assert.deepEqual(rows.map((x) => x.owner_email), ['ana@test.invalid', 'cleo@test.invalid'])
  assert.deepEqual(Object.keys(rows[0]), ['owner_email'])
  for (const who of [{}, { email: 'ana@test.invalid' }, { admin: true, email: 'adm@test.invalid' }, { scheduler: true, email: 'ana@test.invalid' }]) {
    await assert.rejects(asApp(d, who, (c) => c.query(`SELECT * FROM aip_sched_key_carriers('k1')`)), /scheduler identity/, JSON.stringify(who))
  }
  for (const who of [{ scheduler: true }, { scheduler: true, admin: true }, {}, { email: 'bob@test.invalid' }]) {
    const n = await asApp(d, who, async (c) => (await c.query(`SELECT count(*)::int AS n FROM schedule_grants WHERE owner_email <> $1`, [who.email ?? ''])).rows[0].n)
    assert.equal(n, 0, `${JSON.stringify(who)} sees no other row`)
  }
  // a SELECT by the SP role (current_user = session_user) is never admitted by the definer-only policy, whatever the flags
  assert.equal(await asApp(d, { scheduler: true }, async (c) => (await c.query(`SELECT count(*)::int AS n FROM schedule_grants`)).rows[0].n), 0)
})

test('r4 the fence under the real owner role: the definer-only policies admit the function (read and FOR SHARE) for every identity, expose a boolean, and the lock blocks closing the fence', { skip: SKIP }, async () => {
  const d = await deployment()
  await asApp(d, { scheduler: true }, async (c) => {
    await c.query(`INSERT INTO schedule_token_keys (key_id, created_at) VALUES ('k1', now()), ('k2', now())`)
    await c.query(`UPDATE schedule_token_keys SET retired_at = now() WHERE key_id = 'k2'`)
  })
  for (const who of [{}, { email: 'ana@test.invalid' }, { email: 'adm@test.invalid', admin: true }, { scheduler: true }]) {
    const r = await asApp(d, who, async (c) => ({
      k1: (await c.query(`SELECT aip_token_key_fence('k1') AS ok`)).rows[0].ok,
      k2: (await c.query(`SELECT aip_token_key_fence('k2') AS ok`)).rows[0].ok,
      live: (await c.query(`SELECT key_id FROM aip_token_keys_live()`)).rows.map((x) => x.key_id)
    }))
    assert.deepEqual(r, { k1: true, k2: false, live: ['k1'] }, JSON.stringify(who))
  }
  // an ordinary statement of a plain user still sees no row of the table (the definer policies need current_user <> session_user)
  for (const who of [{ email: 'ana@test.invalid' }, {}]) assert.equal(await asApp(d, who, async (c) => (await c.query(`SELECT count(*)::int AS n FROM schedule_token_keys`)).rows[0].n), 0)
  // the seal holds the key row: closing the fence waits (lock_timeout), which proves FOR SHARE ran under the owner role and its UPDATE policy
  const a = new pg.Client(opts(d.db, d.sp))
  await a.connect()
  try {
    await a.query('BEGIN')
    await a.query(`SET LOCAL search_path TO ai_prism, public`)
    assert.equal((await a.query(`SELECT aip_token_key_fence('k1') AS ok`)).rows[0].ok, true)
    await assert.rejects(
      asApp(d, { scheduler: true }, async (c) => {
        await c.query(`SET LOCAL lock_timeout = '300ms'`)
        await c.query(`UPDATE schedule_token_keys SET retired_at = now() WHERE key_id = 'k1'`)
      }),
      /lock timeout|could not obtain lock/i
    )
    await a.query('COMMIT')
  } finally {
    await a.end().catch(() => {})
  }
  await asApp(d, { scheduler: true }, (c) => c.query(`UPDATE schedule_token_keys SET retired_at = now() WHERE key_id = 'k1'`))
  assert.equal(await asApp(d, { email: 'ana@test.invalid' }, async (c) => (await c.query(`SELECT aip_token_key_fence('k1') AS ok`)).rows[0].ok), false)
})

test('sched-k 0057 under the real owner role: aip_token_key_refs is a definer function that every identity may call, it returns addresses and liveness only, and a plain statement still sees no row', { skip: SKIP }, async () => {
  const d = await deployment()
  await asApp(d, { scheduler: true }, async (c) => {
    await c.query(`INSERT INTO schedule_token_keys (key_id, created_at, backend, store_ref) VALUES ('k1', now(), 'uc', NULL), ('k2', now(), 'secret_scope', 'aiprism-x-schedule-keys/schedules_token_key_k2_0123456789ab')`)
    await c.query(`UPDATE schedule_token_keys SET retired_at = now() WHERE key_id = 'k1'`)
  })
  for (const who of [{}, { email: 'ana@test.invalid' }, { email: 'adm@test.invalid', admin: true }, { scheduler: true }]) {
    const r = await asApp(d, who, async (c) => (await c.query(`SELECT * FROM aip_token_key_refs() ORDER BY key_id`)))
    assert.deepEqual(r.fields.map((f) => f.name), ['key_id', 'backend', 'store_ref', 'live'], JSON.stringify(who))
    assert.deepEqual(r.rows.map((x) => [x.key_id, x.backend, x.live]), [['k1', 'uc', false], ['k2', 'secret_scope', true]], JSON.stringify(who))
  }
  for (const who of [{ email: 'ana@test.invalid' }, {}, { email: 'adm@test.invalid', admin: true }]) assert.equal(await asApp(d, who, async (c) => (await c.query(`SELECT count(*)::int AS n FROM schedule_token_keys`)).rows[0].n), 0)
  const f = (await admin(`SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef FROM pg_proc p WHERE p.proname = 'aip_token_key_refs' AND p.pronamespace = 'ai_prism'::regnamespace`, d.db)).rows[0]
  assert.deepEqual([f.owner, f.prosecdef], [d.owner, true])
  // the app role cannot write the new columns outside the scheduler identity
  await assert.rejects(asApp(d, { email: 'ana@test.invalid' }, (c) => c.query(`INSERT INTO schedule_token_keys (key_id, backend, store_ref) VALUES ('k9', 'uc', NULL)`)), /row-level security|permission denied/i)
})
