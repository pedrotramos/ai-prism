// F5 (design-2-1 §4.6, §4.10): user_events + user_event_heads (migration 0062), server/db/userEvents.ts and two EventHubs on one real Postgres, under the
// app role (no BYPASSRLS, not the owner) with the identity set the way withTx sets it. Skipped without a local Postgres with pgvector.
//
//   PGPORT=<port> node --test server/db/userEvents.pg.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import pg from 'pg'

import { migrateUp, migrateDown } from './migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './grants.ts'
import { publishUserEvent, readUserEventsTx, eventHeadsTx, sweepUserEventsTx } from './userEvents.ts'
import { EventHub } from '../domains/events/hub.ts'
import type { EventStore } from '../domains/events/hub.ts'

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
  const name = `ue_${kind}_${stamp}_${++seq}`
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
  const owner = `ue_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = `ue_db_${stamp}_${++seq}`
  await admin(`CREATE DATABASE ${db} OWNER ${dep}`)
  createdDbs.push(db)
  await admin(`CREATE EXTENSION IF NOT EXISTS vector`, db)
  await as(db, dep, (c) => prepareOwnerHandoff(c, { role: sp, owner }))
  await as(db, sp, (c) => migrateUp(c, { log: quiet, ownerRole: owner }))
  await as(db, dep, (c) => applyAppGrants(c, { role: sp, owner } as any))
  return { db, sp }
}
type Dep = { db: string; sp: string }

async function asApp<T>(d: Dep, email: string, fn: (c: pg.Client) => Promise<T>) {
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
const PAY = { scheduleId: '7', runId: 'r1', sessionId: '9', status: 'succeeded' }
const pub = (d: Dep, email: string, kind: any = 'schedule_run_finished', payload: any = PAY) => asApp(d, email, (c) => publishUserEvent(c, email, { kind, payload }))
const sql = (n: string) => fs.readFileSync(new URL(`../migrations/${n}`, import.meta.url), 'utf8')

test('0062: both tables ENABLE + FORCE RLS; up twice changes nothing; down drops tables and function and is idempotent; up again restores', { skip: SKIP }, async () => {
  const d = await deployment()
  await as(d.db, SUPERUSER, async (c) => {
    const flags = async () => (await c.query(`SELECT relname, relrowsecurity r, relforcerowsecurity f FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace AND relname IN ('user_events','user_event_heads') ORDER BY 1`)).rows
    assert.deepEqual((await flags()).map((r) => [r.relname, r.r, r.f]), [['user_event_heads', true, true], ['user_events', true, true]])
    await c.query(sql('0062_user_events.up.sql')) // idempotent
    assert.equal((await flags()).length, 2)
    await c.query(sql('0062_user_events.down.sql'))
    assert.deepEqual(await flags(), [])
    assert.equal((await c.query(`SELECT 1 FROM pg_proc WHERE proname = 'aip_user_event_heads'`)).rows.length, 0, 'the function is dropped')
    await c.query(sql('0062_user_events.down.sql'))
    await c.query(sql('0062_user_events.up.sql'))
    assert.equal((await flags()).length, 2)
    assert.equal((await c.query(`SELECT 1 FROM pg_proc WHERE proname = 'aip_user_event_heads'`)).rows.length, 1)
  })
})

test('migrateDown --to 61 then migrateUp round-trips 0062 through the runner', { skip: SKIP }, async () => {
  const dep = await role('rt', 'CREATEROLE')
  const sp = await role('rtsp')
  const owner = `ue_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = `ue_db_${stamp}_${++seq}`
  await admin(`CREATE DATABASE ${db} OWNER ${dep}`)
  createdDbs.push(db)
  await admin(`CREATE EXTENSION IF NOT EXISTS vector`, db)
  await as(db, dep, (c) => prepareOwnerHandoff(c, { role: sp, owner }))
  await as(db, sp, (c) => migrateUp(c, { log: quiet, ownerRole: owner }))
  const down = await as(db, sp, (c) => migrateDown(c, { log: quiet, ownerRole: owner, to: 61 }))
  assert.ok(down.reverted.includes(62))
  await as(db, sp, async (c) => assert.equal((await c.query(`SELECT to_regclass('ai_prism.user_events') AS t`)).rows[0].t, null))
  await as(db, sp, (c) => migrateUp(c, { log: quiet, ownerRole: owner }))
  await as(db, sp, async (c) => assert.notEqual((await c.query(`SELECT to_regclass('ai_prism.user_events') AS t`)).rows[0].t, null))
})

test('RLS: B reads 0 of A rows and cannot insert or bump A; no identity = no rows; no UPDATE/DELETE of events by an owner', { skip: SKIP }, async () => {
  const d = await deployment()
  assert.equal(await pub(d, ANA), 1)
  assert.equal(await pub(d, ANA), 2)
  assert.equal((await asApp(d, BIA, (c) => c.query(`SELECT * FROM user_events`))).rows.length, 0)
  assert.equal((await asApp(d, BIA, (c) => c.query(`SELECT * FROM user_event_heads`))).rows.length, 0)
  assert.equal((await asApp(d, ANA, (c) => c.query(`SELECT * FROM user_events`))).rows.length, 2)
  await assert.rejects(asApp(d, BIA, (c) => c.query(`INSERT INTO user_events (user_email, seq, kind, payload) VALUES ($1, 99, 'turn_finished', '{}')`, [ANA])), /row-level security/i)
  await assert.rejects(asApp(d, BIA, (c) => publishUserEvent(c, ANA, { kind: 'turn_finished', payload: {} })), /row-level security/i)
  assert.equal((await asApp(d, ANA, (c) => c.query(`UPDATE user_events SET kind = 'x' WHERE true`))).rowCount, 0)
  assert.equal((await asApp(d, ANA, (c) => c.query(`DELETE FROM user_events`))).rowCount, 0)
  assert.equal((await as(d.db, d.sp, (c) => c.query(`SELECT count(*)::int n FROM user_events`))).rows[0].n, 0, 'no identity, no rows')
})

test('aip_user_event_heads returns only the e-mails asked, seq numbers only, to any identity (RLS-free definer)', { skip: SKIP }, async () => {
  const d = await deployment()
  await pub(d, ANA); await pub(d, ANA); await pub(d, BIA)
  const heads = await asApp(d, 'someone@test.invalid', (c) => eventHeadsTx(c, [ANA, 'nobody@test.invalid']))
  assert.deepEqual([...heads.entries()], [[ANA, 2]])
  const cols = await asApp(d, ANA, (c) => c.query(`SELECT * FROM ai_prism.aip_user_event_heads(ARRAY[$1]::text[])`, [BIA]))
  assert.deepEqual(Object.keys(cols.rows[0]).sort(), ['last_seq', 'user_email'])
  assert.equal((await asApp(d, ANA, (c) => eventHeadsTx(c, []))).size, 0)
})

test('readUserEventsTx: ordered after the cursor, with head and oldest; a user with no events reads head 0, oldest null', { skip: SKIP }, async () => {
  const d = await deployment()
  for (let i = 0; i < 5; i++) await pub(d, ANA)
  const r = await asApp(d, ANA, (c) => readUserEventsTx(c, ANA, 2, 2))
  assert.deepEqual(r.events.map((e) => e.seq), [3, 4])
  assert.equal(r.head, 5)
  assert.equal(r.oldest, 1)
  assert.deepEqual(r.events[0]!.payload, PAY)
  assert.equal(r.events[0]!.kind, 'schedule_run_finished')
  const none = await asApp(d, BIA, (c) => readUserEventsTx(c, BIA, 0, 10))
  assert.deepEqual([none.events.length, none.head, none.oldest], [0, 0, null])
  // defence in depth: asking for another user's e-mail under my identity returns nothing
  assert.equal((await asApp(d, BIA, (c) => readUserEventsTx(c, ANA, 0, 10))).events.length, 0)
})

test('2 concurrent producers for one user get seq 1 and 2 in COMMIT order, no gap, even when the first commits late', { skip: SKIP }, async () => {
  const d = await deployment()
  const open = async () => {
    const c = new pg.Client(opts(d.db, d.sp))
    await c.connect()
    await c.query(`SET search_path TO ai_prism, public`)
    await c.query('BEGIN')
    await c.query(`SELECT set_config('app.user_email', $1, true)`, [ANA])
    return c
  }
  const c1 = await open(), c2 = await open()
  try {
    const s1 = await publishUserEvent(c1, ANA, { kind: 'turn_finished', payload: { runId: 'a', sessionId: '1', status: 'succeeded' } })
    let second: number | null = null
    const p2 = publishUserEvent(c2, ANA, { kind: 'turn_finished', payload: { runId: 'b', sessionId: '1', status: 'succeeded' } }).then((n) => (second = n))
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(second, null, 'the second producer waits on the head row lock until the first commits')
    await c1.query('COMMIT')
    await p2
    await c2.query('COMMIT')
    assert.deepEqual([s1, second], [1, 2])
    const rows = (await asApp(d, ANA, (c) => c.query(`SELECT seq, payload->>'runId' AS run FROM user_events ORDER BY seq`))).rows
    assert.deepEqual(rows.map((r) => [Number(r.seq), r.run]), [[1, 'a'], [2, 'b']])
  } finally {
    await c1.end().catch(() => {})
    await c2.end().catch(() => {})
  }
})

test('a rolled-back producer leaves no gap and no event (the outbox shares the producer transaction)', { skip: SKIP }, async () => {
  const d = await deployment()
  await assert.rejects(asApp(d, ANA, async (c) => { await publishUserEvent(c, ANA, { kind: 'turn_finished', payload: {} }); throw new Error('boom') }), /boom/)
  assert.equal(await pub(d, ANA), 1)
})

test('publishUserEvent refuses a kind outside the contract and a payload with a non-scalar value (ids and statuses only)', { skip: SKIP }, async () => {
  const d = await deployment()
  await assert.rejects(asApp(d, ANA, (c) => publishUserEvent(c, ANA, { kind: 'chat_text' as any, payload: {} })), /kind/)
  await assert.rejects(asApp(d, ANA, (c) => publishUserEvent(c, ANA, { kind: 'turn_finished', payload: { title: { a: 1 } } as any })), /payload/)
})

test('sweep: keeps the newest 500 per user, drops rows older than 7 days; runs as the maintenance identity only', { skip: SKIP }, async () => {
  const d = await deployment()
  for (let i = 0; i < 6; i++) await pub(d, ANA)
  await pub(d, BIA)
  await as(d.db, SUPERUSER, (c) => c.query(`UPDATE ai_prism.user_events SET created_at = now() - interval '8 days' WHERE user_email = $1 AND seq <= 2`, [ANA]))
  assert.equal(await asApp(d, ANA, (c) => sweepUserEventsTx(c, { keepPerUser: 500, maxAgeDays: 7 })), 0, 'an owner identity deletes nothing')
  assert.equal((await as(d.db, SUPERUSER, (c) => c.query(`SELECT count(*)::int n FROM ai_prism.user_events WHERE user_email = $1`, [ANA]))).rows[0].n, 6, 'an owner identity deletes nothing')
  const n = await as(d.db, d.sp, async (c) => {
    await c.query('BEGIN')
    await c.query(`SELECT set_config('app.maintenance', 'on', true)`)
    const x = await sweepUserEventsTx(c, { keepPerUser: 500, maxAgeDays: 7 })
    await c.query('COMMIT')
    return x
  })
  assert.equal(n, 2)
  const k = await as(d.db, d.sp, async (c) => {
    await c.query('BEGIN')
    await c.query(`SELECT set_config('app.maintenance', 'on', true)`)
    const x = await sweepUserEventsTx(c, { keepPerUser: 2, maxAgeDays: 7 })
    await c.query('COMMIT')
    return x
  })
  assert.equal(k, 2, 'beyond the newest 2 of ana (4 left): 2 more go; bia keeps her 1')
  assert.deepEqual((await asApp(d, ANA, (c) => c.query(`SELECT seq FROM user_events ORDER BY seq`))).rows.map((r) => Number(r.seq)), [5, 6])
  assert.equal((await asApp(d, BIA, (c) => c.query(`SELECT 1 FROM user_events`))).rows.length, 1)
})

test('two hubs on one Postgres (pollMs 50): an event produced through hub A reaches a subscriber on hub B in < 500 ms, exactly once', { skip: SKIP }, async () => {
  const d = await deployment()
  const store: EventStore = {
    read: (email, _t, after, limit) => asApp(d, email, (c) => readUserEventsTx(c, email, after, limit)),
    heads: (emails) => asApp(d, 'hub@test.invalid', (c) => eventHeadsTx(c, emails)),
  }
  const mk = () => new EventHub({ pollMs: 50, maxLifeMs: 60_000, maxPerUser: 4, maxTotal: 100, store })
  const hubA = mk(), hubB = mk()
  const got: number[] = []
  const ready = { type: '' }
  const off = await hubB.subscribe(ANA, 't', 0, { send: (seq) => void got.push(seq), control: (e) => void (ready.type = e.type), end() {} })
  assert.equal(ready.type, 'ready')
  const t0 = Date.now()
  await asApp(d, ANA, (c) => publishUserEvent(c, ANA, { kind: 'schedule_run_finished', payload: PAY }))
  hubA.notifyLocal(ANA) // no local subscriber on A: a no-op by design; B finds it by polling
  while (!got.length && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10))
  assert.ok(Date.now() - t0 < 500, `delivered in ${Date.now() - t0} ms`)
  await new Promise((r) => setTimeout(r, 250))
  assert.deepEqual(got, [1], 'exactly once')
  off()
  await hubA.close('shutdown'); await hubB.close('shutdown')
})

test('B1: aip_user_event_heads is not executable by PUBLIC; a role with only schema USAGE cannot read heads; the app role (hub path) still can', { skip: SKIP }, async () => {
  const d = await deployment()
  await pub(d, ANA)
  const nobody = await role('nobody')
  await as(d.db, SUPERUSER, (c) => c.query(`GRANT USAGE ON SCHEMA ai_prism TO ${nobody}`))
  const sig = `ai_prism.aip_user_event_heads(text[])`
  await as(d.db, SUPERUSER, async (c) => {
    assert.equal((await c.query(`SELECT has_function_privilege($1, '${sig}', 'EXECUTE') AS ok`, [nobody])).rows[0].ok, false, 'a USAGE-only role has no EXECUTE')
    assert.equal((await c.query(`SELECT has_function_privilege($1, '${sig}', 'EXECUTE') AS ok`, [d.sp])).rows[0].ok, true, 'the app role has it')
  })
  await assert.rejects(as(d.db, nobody, (c) => c.query(`SELECT * FROM ${sig.replace('(text[])', '')}(ARRAY['ana@test.invalid']::text[])`)), /permission denied/i)
  const heads = await asApp(d, 'hub@test.invalid', (c) => eventHeadsTx(c, [ANA]))
  assert.deepEqual([...heads.entries()], [[ANA, 1]], 'the hub path works')
})
