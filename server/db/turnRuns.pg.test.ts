// runner-t1 (v2-scope, design-runner.md §4.2/§4.3/§4.5): turn_runs + turn_events (migration 0039) and server/db/turnRuns.ts on a real Postgres,
// under the app role (no BYPASSRLS, not the owner) with the identity set the way withTx sets it. Time is injected (`now`), never slept.
// Same harness as server/db/tour.rls.test.ts; skipped without a local Postgres with pgvector.
//
//   PGPORT=<port> node --test server/db/turnRuns.pg.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import pg from 'pg'

import { migrateUp } from './migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './grants.ts'
import { insertOwnedMessage } from '../ownerScopedWrites.ts'
import {
  activeTurnForSessionTx,
  appendTurnEventsTx,
  countActiveTurnRunsTx,
  touchTurnRunTx,
  turnRunMetaTx,
  createTurnRunTx,
  finishTurnRunTx,
  readTurnEventsTx,
  recoverExpiredTx,
  salvageTurnRunTx,
  requestCancelTx,
  TurnSeqError,
} from './turnRuns.ts'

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
  const name = `tr_${kind}_${stamp}_${++seq}`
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
  const owner = `tr_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = `tr_db_${stamp}_${++seq}`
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
const T0 = new Date('2030-01-01T00:00:00.000Z')
const at = (ms: number) => new Date(T0.getTime() + ms)
// The recovery policies of a SHARED chat read the SERVER clock (nothing a caller can set), so a test cannot make another member's lease lapse by passing
// `now`: it moves that lease into the past, as the superuser, the way a dead process's lease would have aged.
const expireOnServerClock = (d: Dep, runId: string) =>
  as(d.db, SUPERUSER, (c) => c.query(`UPDATE ai_prism.turn_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [runId]))
const session = (d: Dep, email: string) =>
  asApp(d, email, async (c) => (await c.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [email])).rows[0].id as string)
const start = (d: Dep, email: string, sessionId: string, extra: Record<string, unknown> = {}) =>
  asApp(d, email, (c) => createTurnRunTx(c, email, { sessionId, route: 'chat', runAs: 'user', instanceId: 'inst-1', leaseMs: 60_000, now: T0, ...extra }))
const ev = (n: number, from = 1) => ({ seqFrom: from, seqTo: from + n - 1, events: Array.from({ length: n }, (_, i) => ({ type: 'token', text: `t${from + i}` })) })

// 0040 (runner-t2) adds the aitr_maint_* policies of the lazy sweep on top; they are left out of this 0039-only round trip (server/maintenance.pg.test.ts + rls.test.js cover them)
test('0039 up twice changes nothing; the two owner policies in the InitPlan form (plus the two recover policies), ENABLE + FORCE on both tables; down round-trips', { skip: SKIP }, async () => {
  const d = await deployment()
  const sql = (n: string) => fs.readFileSync(new URL(`../migrations/${n}`, import.meta.url), 'utf8')
  const state = async (c: pg.Client) =>
    (
      await c.query(
        `SELECT k.relname, k.relrowsecurity AS rls, k.relforcerowsecurity AS forced, p.polname, pg_get_expr(p.polqual, p.polrelid) AS q, pg_get_expr(p.polwithcheck, p.polrelid) AS w
           FROM pg_class k LEFT JOIN pg_policy p ON p.polrelid = k.oid
          WHERE k.relnamespace = 'ai_prism'::regnamespace AND k.relname IN ('turn_runs', 'turn_events') AND coalesce(p.polname, '') NOT LIKE 'aitr\\_maint\\_%' ORDER BY k.relname, p.polname`
      )
    ).rows
  await as(d.db, SUPERUSER, async (c) => {
    const first = await state(c)
    assert.deepEqual(first.map((r) => [r.relname, r.polname, r.rls, r.forced]), [
      ['turn_events', 'aitr_events_owner', true, true],
      ['turn_runs', 'aitr_runs_owner', true, true],
      ['turn_runs', 'aitr_runs_recover', true, true],
      ['turn_runs', 'aitr_runs_recover_read', true, true],
    ])
    for (const r of first.filter((x) => x.polname.endsWith('_owner'))) {
      assert.match(r.q, /owner_email = \( ?SELECT NULLIF\(current_setting\('app\.user_email'::text, true\), ''::text\)/i, `${r.polname}: the owner test is an InitPlan (SELECT ...)`)
      assert.match(r.w, /SELECT NULLIF\(current_setting/i)
      assert.match(r.w, /chat_sessions|turn_runs/, `${r.polname}: WITH CHECK also names the parent row`)
    }
    await c.query(sql('0039_turn_runs.up.sql')) // a second apply changes nothing
    assert.deepEqual(await state(c), first)
    await c.query(sql('0039_turn_runs.down.sql'))
    assert.deepEqual(await state(c), [], 'down drops both tables (and their policies)')
    await c.query(sql('0039_turn_runs.down.sql')) // down is idempotent
    await c.query(sql('0039_turn_runs.up.sql'))
    assert.deepEqual(await state(c), first, 'up again recreates the same shape')
  })
})

test('a second createTurnRun for the same session is busy; another session, or after the first ends, is not', { skip: SKIP }, async () => {
  const d = await deployment()
  const s1 = await session(d, ANA)
  const s2 = await session(d, ANA)
  const first = await start(d, ANA, s1)
  assert.ok(typeof first === 'object' && /^[0-9a-f-]{36}$/.test(first.runId))
  assert.equal(await start(d, ANA, s1, { instanceId: 'inst-2' }), 'busy')
  assert.ok(typeof (await start(d, ANA, s2)) === 'object', 'another session is free')
  assert.equal(await asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, first.runId, 'inst-1', { status: 'succeeded', errorCode: null, messageId: '7', now: at(1000) })), true)
  assert.ok(typeof (await start(d, ANA, s1, { now: at(2000) })) === 'object', 'a finished run frees the session')
})

test('createTurnRun recovers an expired lease of the session first ($now), so a crashed run does not block the next turn', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const a = (await start(d, ANA, s, { leaseMs: 60_000 })) as { runId: string }
  assert.equal(await start(d, ANA, s, { now: at(59_000) }), 'busy', 'the lease is still live')
  const b = await start(d, ANA, s, { now: at(61_000), instanceId: 'inst-2' })
  assert.ok(typeof b === 'object' && b.runId !== a.runId, 'the expired run was recovered in the same transaction')
  const old = await asApp(d, ANA, (c) => readTurnEventsTx(c, ANA, a.runId, 0))
  assert.equal(old?.status, 'interrupted')
})

test('appendTurnEvents stores the batch, returns cancelRequested and leaseHeld, extends the lease and is idempotent per batch', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const { runId } = (await start(d, ANA, s)) as { runId: string }
  const append = (batch: ReturnType<typeof ev>, instance = 'inst-1', now = at(1000)) => asApp(d, ANA, (c) => appendTurnEventsTx(c, ANA, runId, instance, batch, 60_000, now))
  assert.deepEqual(await append(ev(3)), { cancelRequested: false, leaseHeld: true })
  assert.deepEqual(await append(ev(3)), { cancelRequested: false, leaseHeld: true }, 'a retried batch (same seqFrom) is not stored twice')
  assert.deepEqual(await append(ev(2, 4)), { cancelRequested: false, leaseHeld: true })
  const r = await asApp(d, ANA, (c) => readTurnEventsTx(c, ANA, runId, 0))
  assert.deepEqual(r?.events.map((e) => e.seq), [1, 2, 3, 4, 5])
  assert.equal(r?.lastSeq, 5)
  assert.equal(r?.status, 'running')
  // the lease moved: still live 59 s after the last flush, expired after 61 s
  assert.equal(await asApp(d, ANA, (c) => recoverExpiredTx(c, ANA, { runId, now: at(1000 + 59_000) })), 0)
  // a cancel request shows on the next flush
  assert.equal(await asApp(d, ANA, (c) => requestCancelTx(c, ANA, runId, at(2000))), 'cancelling')
  assert.deepEqual(await append(ev(1, 6), 'inst-1', at(3000)), { cancelRequested: true, leaseHeld: true })
  // another instance does not hold the lease: nothing is stored
  assert.deepEqual(await append(ev(1, 7), 'inst-9', at(3000)), { cancelRequested: false, leaseHeld: false })
  assert.equal((await asApp(d, ANA, (c) => readTurnEventsTx(c, ANA, runId, 0)))?.lastSeq, 6)
  // rejects a malformed batch
  await assert.rejects(asApp(d, ANA, (c) => appendTurnEventsTx(c, ANA, runId, 'inst-1', { seqFrom: 5, seqTo: 4, events: [] }, 60_000, at(1))), /seq/i)
})

test('readTurnEvents: after=N returns seq > N in order with their numbers, limit pages, an unknown or foreign run is null', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const { runId } = (await start(d, ANA, s)) as { runId: string }
  for (const [n, from] of [[3, 1], [4, 4], [2, 8]] as const) await asApp(d, ANA, (c) => appendTurnEventsTx(c, ANA, runId, 'inst-1', ev(n, from), 60_000, at(1)))
  const read = (after: number, limit?: number) => asApp(d, ANA, (c) => readTurnEventsTx(c, ANA, runId, after, limit))
  assert.deepEqual((await read(5))?.events.map((e) => e.seq), [6, 7, 8, 9])
  assert.deepEqual((await read(5))?.events[0], { seq: 6, event: { type: 'token', text: 't6' } })
  assert.deepEqual((await read(0, 4))?.events.map((e) => e.seq), [1, 2, 3, 4], 'limit cuts inside a batch')
  assert.deepEqual((await read(4, 4))?.events.map((e) => e.seq), [5, 6, 7, 8])
  assert.deepEqual((await read(9))?.events, [])
  assert.equal(await asApp(d, ANA, (c) => readTurnEventsTx(c, ANA, '00000000-0000-4000-8000-000000000000', 0)), null)
  assert.equal(await asApp(d, BIA, (c) => readTurnEventsTx(c, BIA, runId, 0)), null, "B reads nothing of A's run")
})

test('recoverExpired takes $now: only a lapsed running lease becomes interrupted; its events stay readable; scoped by session or run', { skip: SKIP }, async () => {
  const d = await deployment()
  const s1 = await session(d, ANA)
  const s2 = await session(d, ANA)
  const r1 = (await start(d, ANA, s1)) as { runId: string }
  const r2 = (await start(d, ANA, s2)) as { runId: string }
  await asApp(d, ANA, (c) => appendTurnEventsTx(c, ANA, r1.runId, 'inst-1', ev(2), 60_000, at(0)))
  assert.equal(await asApp(d, ANA, (c) => recoverExpiredTx(c, ANA, { sessionId: s1, now: at(59_999) })), 0, 'not yet')
  assert.equal(await asApp(d, ANA, (c) => recoverExpiredTx(c, ANA, { sessionId: s1, now: at(60_001) })), 1)
  assert.equal(await asApp(d, ANA, (c) => recoverExpiredTx(c, ANA, { sessionId: s1, now: at(60_001) })), 0, 'only once')
  const a = await asApp(d, ANA, (c) => readTurnEventsTx(c, ANA, r1.runId, 0))
  assert.equal(a?.status, 'interrupted')
  assert.deepEqual(a?.events.map((e) => e.seq), [1, 2])
  const b = await asApp(d, ANA, (c) => readTurnEventsTx(c, ANA, r2.runId, 0))
  assert.equal(b?.status, 'running', 'the other session is untouched')
  assert.equal(await asApp(d, ANA, (c) => recoverExpiredTx(c, ANA, { runId: r2.runId, now: at(61_000) })), 1)
  // a run that was interrupted no longer holds the lease
  assert.deepEqual(await asApp(d, ANA, (c) => appendTurnEventsTx(c, ANA, r1.runId, 'inst-1', ev(1, 3), 60_000, at(61_000))), { cancelRequested: false, leaseHeld: false })
})

test('finishTurnRun is guarded by instance and by running; requestCancel answers cancelling / not_running / not_found', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const { runId } = (await start(d, ANA, s)) as { runId: string }
  const fin = (instance: string, status: string, errorCode: string | null = null) =>
    asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, runId, instance, { status: status as 'failed', errorCode, messageId: null, now: at(5000) }))
  assert.equal(await fin('inst-9', 'succeeded'), false, "another instance cannot finish the run")
  await assert.rejects(fin('inst-1', 'running'), /status/i, 'running is not a final status')
  await assert.rejects(fin('inst-1', 'failed', 'Boom: secret message'), /error_code|check|code/i, 'only a code, never a message, is stored')
  assert.equal(await fin('inst-1', 'failed', 'db_error'), true)
  assert.equal(await fin('inst-1', 'succeeded'), false, 'a finished run is final')
  assert.equal(await asApp(d, ANA, (c) => requestCancelTx(c, ANA, runId, at(6000))), 'not_running')
  assert.equal(await asApp(d, ANA, (c) => requestCancelTx(c, ANA, '00000000-0000-4000-8000-000000000000', at(6000))), 'not_found')
  const row = (await as(d.db, SUPERUSER, (c) => c.query(`SELECT status, error_code, finished_at FROM ai_prism.turn_runs WHERE id = $1`, [runId]))).rows[0]
  assert.equal(row.status, 'failed')
  assert.equal(row.error_code, 'db_error')
  assert.equal(new Date(row.finished_at).getTime(), at(5000).getTime())
})

test('activeTurnForSession: the running run of the session; a recently failed one only when asked; nothing for another session', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const other = await session(d, ANA)
  assert.equal(await asApp(d, ANA, (c) => activeTurnForSessionTx(c, ANA, s, { now: T0 })), null)
  const { runId } = (await start(d, ANA, s)) as { runId: string }
  await asApp(d, ANA, (c) => appendTurnEventsTx(c, ANA, runId, 'inst-1', ev(4), 60_000, at(1)))
  assert.deepEqual(await asApp(d, ANA, (c) => activeTurnForSessionTx(c, ANA, s, { now: at(2) })), { runId, status: 'running', lastSeq: 4 })
  assert.equal(await asApp(d, ANA, (c) => activeTurnForSessionTx(c, ANA, other, { now: at(2) })), null)
  await asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, runId, 'inst-1', { status: 'interrupted', errorCode: 'turn_interrupted', messageId: null, now: at(10_000) }))
  assert.equal(await asApp(d, ANA, (c) => activeTurnForSessionTx(c, ANA, s, { now: at(11_000) })), null, 'finished runs are not active')
  assert.deepEqual(await asApp(d, ANA, (c) => activeTurnForSessionTx(c, ANA, s, { now: at(11_000), recentEndedMs: 60_000 })), { runId, status: 'interrupted', lastSeq: 4 })
  assert.equal(await asApp(d, ANA, (c) => activeTurnForSessionTx(c, ANA, s, { now: at(71_000), recentEndedMs: 60_000 })), null, 'older than the window')
})

test("owner scoping: B cannot create a run in A's session, read, cancel, append to or finish A's run; both tables are invisible to B", { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const { runId } = (await start(d, ANA, s)) as { runId: string }
  await asApp(d, ANA, (c) => appendTurnEventsTx(c, ANA, runId, 'inst-1', ev(2), 60_000, at(1)))
  await assert.rejects(start(d, BIA, s), /row-level security/i, "B cannot start a run in A's chat")
  assert.equal(await asApp(d, BIA, (c) => requestCancelTx(c, BIA, runId, at(2))), 'not_found')
  assert.equal(await asApp(d, BIA, (c) => activeTurnForSessionTx(c, BIA, s, { now: at(2) })), null)
  assert.equal(await asApp(d, BIA, (c) => recoverExpiredTx(c, BIA, { runId, now: at(10_000_000) })), 0)
  assert.equal(await asApp(d, BIA, (c) => finishTurnRunTx(c, BIA, runId, 'inst-1', { status: 'cancelled', errorCode: null, messageId: null, now: at(3) })), false)
  assert.deepEqual(await asApp(d, BIA, (c) => appendTurnEventsTx(c, BIA, runId, 'inst-1', ev(1, 3), 60_000, at(3))), { cancelRequested: false, leaseHeld: false })
  for (const t of ['turn_runs', 'turn_events']) {
    assert.equal(await asApp(d, BIA, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n), 0, `${t}: B sees none`)
    assert.equal(await asApp(d, ANA, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n), 1, `${t}: A sees hers`)
  }
  // nothing of A's changed
  const row = (await as(d.db, SUPERUSER, (c) => c.query(`SELECT status, cancel_requested_at, last_seq FROM ai_prism.turn_runs WHERE id = $1`, [runId]))).rows[0]
  assert.deepEqual(row, { status: 'running', cancel_requested_at: null, last_seq: 2 })
  // an events row cannot be written in A's name by B either
  await assert.rejects(asApp(d, BIA, (c) => c.query(`INSERT INTO turn_events (run_id, owner_email, seq_from, seq_to, events) VALUES ($1, $2, 9, 9, '[]')`, [runId, BIA])), /row-level security/i)
  // deleting the chat deletes its runs and events (the temporary chat that dies with its tab)
  await asApp(d, ANA, (c) => c.query(`DELETE FROM chat_sessions WHERE id = $1`, [s]))
  assert.equal((await as(d.db, SUPERUSER, (c) => c.query(`SELECT (SELECT count(*) FROM ai_prism.turn_runs)::int AS r, (SELECT count(*) FROM ai_prism.turn_events)::int AS e`))).rows[0].r, 0)
})

test("a project owner can start after another member's run lease expires", { skip: SKIP }, async () => {
  const d = await deployment()
  const projectId = (await admin(
    `INSERT INTO ai_prism.projects (name, created_by) VALUES ('turn-run-${stamp}', '${ANA}') RETURNING id`,
    d.db
  )).rows[0].id as string
  await admin(
    `INSERT INTO ai_prism.project_members (project_id, kind, principal, role, added_by) VALUES (${projectId}, 'user', '${BIA}', 'view', '${ANA}')`,
    d.db
  )
  const s = (await asApp(d, ANA, (c) => c.query(
    `INSERT INTO chat_sessions (user_email, title, model, project_id) VALUES ($1, 'shared', 'm', $2) RETURNING id`,
    [ANA, projectId]
  ))).rows[0].id as string
  const memberRun = await start(d, BIA, s, { now: T0 })
  assert.ok(typeof memberRun === 'object')
  const { runId } = memberRun as { runId: string }
  assert.equal((await asApp(d, BIA, (c) => readTurnEventsTx(c, BIA, runId, 0)))?.status, 'running')
  assert.equal(await asApp(d, ANA, (c) => readTurnEventsTx(c, ANA, runId, 0)), null, "the chat owner cannot attach to another member's live run")
  assert.equal(await asApp(d, ANA, (c) => recoverExpiredTx(c, ANA, { sessionId: s, now: at(61_000) })), 0)
  await expireOnServerClock(d, runId)
  const ownerRun = await start(d, ANA, s, { now: at(61_000), instanceId: 'owner-after-expiry' })
  assert.ok(typeof ownerRun === 'object', 'an expired run in the chat must not leave every other project member stuck busy')
})


test('appendTurnEvents rejects a seq range that does not match the event count', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const { runId } = (await start(d, ANA, s)) as { runId: string }
  await assert.rejects(
    asApp(d, ANA, (c) => appendTurnEventsTx(c, ANA, runId, 'inst-1', { seqFrom: 1, seqTo: 2, events: [{ type: 'token' }] }, 60_000, at(1))),
    /seq|event count/i
  )
})

test('shared chat: the recovery of a member run exposes no events and never touches a live run or an identity column', { skip: SKIP }, async () => {
  const d = await deployment()
  const projectId = (await admin(`INSERT INTO ai_prism.projects (name, created_by) VALUES ('turn-run-b-${stamp}', '${ANA}') RETURNING id`, d.db)).rows[0].id as string
  await admin(`INSERT INTO ai_prism.project_members (project_id, kind, principal, role, added_by) VALUES (${projectId}, 'user', '${BIA}', 'view', '${ANA}')`, d.db)
  const s = (await asApp(d, ANA, (c) => c.query(`INSERT INTO chat_sessions (user_email, title, model, project_id) VALUES ($1, 'shared', 'm', $2) RETURNING id`, [ANA, projectId]))).rows[0].id as string
  const { runId } = (await start(d, BIA, s, { now: T0 })) as { runId: string }
  await asApp(d, BIA, (c) => appendTurnEventsTx(c, BIA, runId, 'inst-1', ev(2), 60_000, at(1)))
  const raw = (email: string, sql: string, params: unknown[] = []) => asApp(d, email, async (c) => (await c.query(sql, params)).rows)
  // live (lease until T0+60s): the chat owner neither sees nor touches the row
  assert.equal(await asApp(d, ANA, (c) => start2(c, ANA, s, at(30_000))), 'busy', "a live member run still holds the chat")
  assert.deepEqual(await raw(ANA, `SELECT id FROM turn_runs WHERE id = $1`, [runId]), [], 'a live run is invisible to the chat owner')
  // the events are never visible to the chat owner, live or expired
  assert.deepEqual(await raw(ANA, `SELECT 1 FROM turn_events WHERE run_id = $1`, [runId]), [])
  // lapsed: the next creator recovers it (same transaction) and the member's events stay invisible
  await expireOnServerClock(d, runId)
  const mine = await asApp(d, ANA, (c) => start2(c, ANA, s, at(62_000)))
  assert.ok(typeof mine === 'object', 'the chat owner can start once the member lease lapsed')
  const after = await as(d.db, SUPERUSER, (c) => c.query(`SELECT status, error_code, finished_at IS NOT NULL AS fin FROM ai_prism.turn_runs WHERE id = $1`, [runId]))
  assert.deepEqual(after.rows[0], { status: 'interrupted', error_code: 'turn_interrupted', fin: true })
  assert.equal((await asApp(d, BIA, (c) => readTurnEventsTx(c, BIA, runId, 0)))?.events.length, 2, "the member's events are intact and hers")
  assert.deepEqual(await raw(ANA, `SELECT 1 FROM turn_events WHERE run_id = $1`, [runId]), [])
  // the recover policy cannot hand a lapsed run to another owner, nor edit anything but the end of it
  assert.equal(await asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, (mine as { runId: string }).runId, 'inst-x', { status: 'cancelled', errorCode: null, messageId: null, now: at(62_500) })), true)
  const r2 = ((await asApp(d, BIA, (c) => start2(c, BIA, s, at(63_000)))) as { runId: string }).runId
  await expireOnServerClock(d, r2)
  await assert.rejects(
    asApp(d, ANA, async (c) => {
      await c.query(`UPDATE turn_runs SET owner_email = $2, status = 'interrupted', error_code = 'turn_interrupted', finished_at = now() WHERE id = $1`, [r2, ANA])
    }),
    /immutable|row-level security/i,
    'the owner cannot be rewritten'
  )
})

function start2(c: pg.Client, email: string, sessionId: string, now: Date) {
  return createTurnRunTx(c, email, { sessionId, route: 'chat', runAs: 'user', instanceId: 'inst-x', leaseMs: 60_000, now })
}

test('appendTurnEvents refuses a batch that does not start at last_seq + 1 (typed error), stores nothing, and tolerates the retry of the last batch', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const { runId } = (await start(d, ANA, s)) as { runId: string }
  const append = (batch: { seqFrom: number; seqTo: number; events: { type: string }[] }) => asApp(d, ANA, (c) => appendTurnEventsTx(c, ANA, runId, 'inst-1', batch, 60_000, at(1)))
  const seqCode = (code: string) => (e: unknown) => e instanceof TurnSeqError && e.code === code
  await assert.rejects(append(ev(1, 2)), seqCode('turn_seq_gap'), 'the first batch must start at 1')
  await append(ev(3))
  await assert.rejects(append(ev(2, 5)), seqCode('turn_seq_gap'), 'a hole (4 missing)')
  await assert.rejects(append(ev(2, 3)), seqCode('turn_seq_gap'), 'an overlap with what is stored')
  await assert.rejects(append({ seqFrom: 4, seqTo: 6, events: [{ type: 'token' }] }), seqCode('turn_seq_invalid'), 'range and event count disagree')
  await assert.rejects(append({ seqFrom: 4, seqTo: 4, events: [] }), seqCode('turn_seq_invalid'), 'no events')
  assert.deepEqual(await append(ev(3)), { cancelRequested: false, leaseHeld: true }, 'a retry of the batch just stored is not an error')
  const r = await asApp(d, ANA, (c) => readTurnEventsTx(c, ANA, runId, 0))
  assert.deepEqual(r?.events.map((e) => e.seq), [1, 2, 3])
  assert.equal(r?.lastSeq, 3, 'nothing advanced the cursor past the events that exist')
  assert.deepEqual(await append(ev(2, 4)), { cancelRequested: false, leaseHeld: true }, 'the next contiguous batch is accepted')
})

test('a caller-set app.turn_now cannot expose or recover a live run in a shared chat', { skip: SKIP }, async () => {
  const d = await deployment()
  const projectId = (await admin(
    `INSERT INTO ai_prism.projects (name, created_by) VALUES ('turn-run-clock-${stamp}', '${ANA}') RETURNING id`,
    d.db
  )).rows[0].id as string
  await admin(
    `INSERT INTO ai_prism.project_members (project_id, kind, principal, role, added_by) VALUES (${projectId}, 'user', '${BIA}', 'view', '${ANA}')`,
    d.db
  )
  const s = (await asApp(d, ANA, (c) => c.query(
    `INSERT INTO chat_sessions (user_email, title, model, project_id) VALUES ($1, 'shared clock', 'm', $2) RETURNING id`,
    [ANA, projectId]
  ))).rows[0].id as string
  const { runId } = (await start(d, ANA, s)) as { runId: string }
  await asApp(d, ANA, (c) => appendTurnEventsTx(c, ANA, runId, 'inst-1', ev(1), 60_000, at(1)))

  // `app.turn_now` is a custom PostgreSQL setting; an ordinary app-role caller can set it in its own txn.
  const attempt = await asApp(d, BIA, async (c) => {
    await c.query(`SELECT set_config('app.turn_now', $1, true)`, [at(600_000).toISOString()])
    const visible = await c.query(`SELECT id FROM turn_runs WHERE id = $1`, [runId])
    const recovered = await c.query(
      `UPDATE turn_runs SET status = 'interrupted', error_code = 'turn_interrupted', finished_at = now() WHERE id = $1 RETURNING id`,
      [runId]
    )
    return { visibleCount: visible.rowCount, recoveredCount: recovered.rowCount }
  })
  const takeover = await start(d, BIA, s, { now: undefined, instanceId: 'member-takeover' })
  const state = await as(d.db, SUPERUSER, (c) => c.query(`SELECT status, owner_email FROM turn_runs WHERE id = $1`, [runId]))
  const memberEvents = await asApp(d, BIA, (c) => c.query(`SELECT count(*)::int AS n FROM turn_events WHERE run_id = $1`, [runId]))
  assert.deepEqual(
    { ...attempt, takeover: typeof takeover === 'object' ? 'created' : takeover, oldStatus: state.rows[0]?.status, oldOwner: state.rows[0]?.owner_email, memberEventCount: memberEvents.rows[0].n },
    { visibleCount: 0, recoveredCount: 0, takeover: 'busy', oldStatus: 'running', oldOwner: ANA, memberEventCount: 0 },
    'a caller-controlled clock must not make a live run visible, recoverable, or replaceable'
  )
})

test('recovery clock cannot expose or update runs in chats the member cannot see; trigger freezes a live shared run identity', { skip: SKIP }, async () => {
  const d = await deployment()
  const projectId = (await admin(
    `INSERT INTO ai_prism.projects (name, created_by) VALUES ('turn-run-boundary-${stamp}', '${ANA}') RETURNING id`,
    d.db
  )).rows[0].id as string
  await admin(
    `INSERT INTO ai_prism.project_members (project_id, kind, principal, role, added_by) VALUES (${projectId}, 'user', '${BIA}', 'view', '${ANA}')`,
    d.db
  )
  const shared = (await asApp(d, ANA, (c) => c.query(
    `INSERT INTO chat_sessions (user_email, title, model, project_id) VALUES ($1, 'shared', 'm', $2) RETURNING id`,
    [ANA, projectId]
  ))).rows[0].id as string
  const privateSession = await session(d, ANA)
  const { runId: sharedRun } = (await start(d, ANA, shared)) as { runId: string }
  const { runId: privateRun } = (await start(d, ANA, privateSession)) as { runId: string }
  await asApp(d, ANA, (c) => appendTurnEventsTx(c, ANA, sharedRun, 'inst-1', ev(1), 60_000, at(1)))

  const otherChat = await asApp(d, BIA, async (c) => {
    await c.query(`SELECT set_config('app.turn_now', $1, true)`, [at(600_000).toISOString()])
    const visible = await c.query(`SELECT id FROM turn_runs WHERE id = $1`, [privateRun])
    const changed = await c.query(
      `UPDATE turn_runs SET status = 'interrupted', error_code = 'turn_interrupted', finished_at = now() WHERE id = $1 RETURNING id`,
      [privateRun]
    )
    return { visible: visible.rowCount, changed: changed.rowCount }
  })
  assert.deepEqual(otherChat, { visible: 0, changed: 0 })
  // while the run is live the member cannot touch the row at all (0 rows), forged clock or not
  assert.equal(
    (await asApp(d, BIA, async (c) => {
      await c.query(`SELECT set_config('app.turn_now', $1, true)`, [at(600_000).toISOString()])
      return c.query(`UPDATE turn_runs SET session_id = $2 WHERE id = $1`, [sharedRun, privateSession])
    })).rowCount,
    0
  )
  // once its lease really lapsed (server clock) the row is reachable, and the trigger still freezes the identity columns
  await expireOnServerClock(d, sharedRun)
  await assert.rejects(
    asApp(d, BIA, (c) => c.query(`UPDATE turn_runs SET session_id = $2 WHERE id = $1`, [sharedRun, privateSession])),
    /identity columns are immutable/i
  )
  assert.equal((await asApp(d, BIA, (c) => c.query(`SELECT count(*)::int AS n FROM turn_events WHERE run_id = $1`, [sharedRun]))).rows[0].n, 0)
  assert.equal((await as(d.db, SUPERUSER, (c) => c.query(`SELECT status, session_id FROM turn_runs WHERE id = $1`, [sharedRun]))).rows[0].status, 'running')
})

test('a same-range retry with different event payload is rejected and cannot renew the lease', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const { runId } = (await start(d, ANA, s)) as { runId: string }
  const original = { seqFrom: 1, seqTo: 2, events: [{ type: 'token', text: 'original-a' }, { type: 'token', text: 'original-b' }] }
  await asApp(d, ANA, (c) => appendTurnEventsTx(c, ANA, runId, 'inst-1', original, 60_000, at(1_000)))
  const before = (await as(d.db, SUPERUSER, (c) => c.query(`SELECT lease_expires_at FROM turn_runs WHERE id = $1`, [runId]))).rows[0].lease_expires_at
  const changedRetry = { ...original, events: [{ type: 'token', text: 'different-a' }, { type: 'token', text: 'different-b' }] }
  let rejected = false
  let result: unknown
  try {
    result = await asApp(d, ANA, (c) => appendTurnEventsTx(c, ANA, runId, 'inst-1', changedRetry, 60_000, at(50_000)))
  } catch {
    rejected = true
  }
  const after = (await as(d.db, SUPERUSER, (c) => c.query(`SELECT lease_expires_at FROM turn_runs WHERE id = $1`, [runId]))).rows[0].lease_expires_at
  const events = await asApp(d, ANA, (c) => readTurnEventsTx(c, ANA, runId, 0))
  assert.deepEqual(
    { rejected, result, leaseUnchanged: new Date(after).getTime() === new Date(before).getTime(), events: events?.events },
    { rejected: true, result: undefined, leaseUnchanged: true, events: original.events.map((event, i) => ({ seq: i + 1, event })) },
    'only a retry with the same payload can be acknowledged as idempotent'
  )
})

test('a same-range retry with other events is a typed turn_seq_conflict; the identical retry stays idempotent and renews the lease', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const { runId } = (await start(d, ANA, s)) as { runId: string }
  const original = { seqFrom: 1, seqTo: 2, events: [{ type: 'token', text: 'a' }, { type: 'token', text: 'b' }] }
  const append = (batch: typeof original, ms: number) => asApp(d, ANA, (c) => appendTurnEventsTx(c, ANA, runId, 'inst-1', batch, 60_000, at(ms)))
  const lease = async () => new Date((await as(d.db, SUPERUSER, (c) => c.query(`SELECT lease_expires_at FROM ai_prism.turn_runs WHERE id = $1`, [runId]))).rows[0].lease_expires_at).getTime()
  await append(original, 1_000)
  assert.equal(await lease(), at(61_000).getTime())
  await assert.rejects(append({ ...original, events: [{ type: 'token', text: 'x' }, { type: 'token', text: 'b' }] }, 50_000), (e: unknown) => e instanceof TurnSeqError && e.code === 'turn_seq_conflict')
  assert.equal(await lease(), at(61_000).getTime(), 'a conflicting retry renews nothing')
  assert.deepEqual(await append(original, 20_000), { cancelRequested: false, leaseHeld: true }, 'the identical retry is acknowledged')
  assert.equal(await lease(), at(80_000).getTime(), 'and renews the lease')
  assert.deepEqual((await asApp(d, ANA, (c) => readTurnEventsTx(c, ANA, runId, 0)))?.events.map((e) => e.event), original.events, 'the stored events are the originals')
})

test('runner-t2: touchTurnRun renews the lease and reports a stop; countActiveTurnRuns counts the owner\'s live leases only; turnRunMeta is owner-scoped', { skip: SKIP }, async () => {
  const d = await deployment()
  const s1 = await session(d, ANA)
  const s2 = await session(d, ANA)
  const { runId } = (await start(d, ANA, s1)) as { runId: string }
  await start(d, ANA, s2, { leaseMs: 1_000 })
  assert.equal(await asApp(d, ANA, (c) => countActiveTurnRunsTx(c, ANA, at(500))), 2)
  assert.equal(await asApp(d, ANA, (c) => countActiveTurnRunsTx(c, ANA, at(5_000))), 1, 'the lapsed lease is not live')
  assert.equal(await asApp(d, BIA, (c) => countActiveTurnRunsTx(c, BIA, at(500))), 0)
  assert.deepEqual(await asApp(d, ANA, (c) => touchTurnRunTx(c, ANA, runId, 'inst-1', 60_000, at(10))), { cancelRequested: false, leaseHeld: true })
  assert.deepEqual(await asApp(d, ANA, (c) => touchTurnRunTx(c, ANA, runId, 'other-inst', 60_000, at(10))), { cancelRequested: false, leaseHeld: false }, 'only the holder renews')
  assert.deepEqual(await asApp(d, BIA, (c) => touchTurnRunTx(c, BIA, runId, 'inst-1', 60_000, at(10))), { cancelRequested: false, leaseHeld: false }, 'not another owner')
  await asApp(d, ANA, (c) => requestCancelTx(c, ANA, runId, at(20)))
  assert.deepEqual(await asApp(d, ANA, (c) => touchTurnRunTx(c, ANA, runId, 'inst-1', 60_000, at(30))), { cancelRequested: true, leaseHeld: true })
  const meta = await asApp(d, ANA, (c) => turnRunMetaTx(c, ANA, runId))
  assert.equal(meta?.route, 'chat')
  assert.equal(meta?.startedAt, T0.toISOString())
  assert.equal(await asApp(d, BIA, (c) => turnRunMetaTx(c, BIA, runId)), null)
})

test('runner-t2 QA r1: concurrent starts on different chats cannot exceed maxActive (check + insert under the per-owner advisory lock); the cap counts live leases only', { skip: SKIP }, async () => {
  const d = await deployment()
  const sids = await Promise.all([session(d, ANA), session(d, ANA), session(d, ANA), session(d, ANA)])
  const results = await Promise.all(sids.map((s, i) => start(d, ANA, s, { instanceId: `inst-${i}`, maxActive: 2 })))
  assert.equal(results.filter((r) => typeof r === 'object').length, 2, JSON.stringify(results))
  assert.equal(results.filter((r) => r === 'limit').length, 2)
  // another owner is not counted; a lapsed lease frees room
  const other = await session(d, BIA)
  assert.ok(typeof (await start(d, BIA, other, { maxActive: 2 })) === 'object')
  const s5 = await session(d, ANA)
  assert.equal(await start(d, ANA, s5, { maxActive: 2 }), 'limit')
  assert.ok(typeof (await start(d, ANA, s5, { maxActive: 2, now: at(120_000) })) === 'object', 'both earlier leases (60 s) have lapsed by then')
})

// RS-5 r2: the shutdown salvage (the drain deadline's last resort) writes ONE assistant row per run, guarded in SQL by the run id, however many
// callers race to it, and never after the run ended or when the engine already saved the turn's answer.
const salvage = async (d: Dep, email: string, runId: string, content: string, instanceId = 'inst-1') => {
  return asApp(d, email, (c) => salvageTurnRunTx(c, email, runId, instanceId, { content }))
}
const assistantRows = (d: Dep, email: string, sessionId: string) =>
  asApp(d, email, async (c) => (await c.query(`SELECT id, content FROM chat_messages WHERE session_id = $1 AND role = 'assistant' ORDER BY id`, [sessionId])).rows)

test('salvageTurnRun: two racing callers write exactly one assistant row, both get its id, and the run keeps it as message_id', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const run = (await start(d, ANA, s)) as { runId: string }
  const [a, b] = await Promise.all([salvage(d, ANA, run.runId, 'partial one'), salvage(d, ANA, run.runId, 'partial two')])
  const rows = await assistantRows(d, ANA, s)
  assert.equal(rows.length, 1, 'one assistant row for the run')
  assert.equal(a.messageId, rows[0].id)
  assert.equal(b.messageId, rows[0].id)
  assert.deepEqual([a.saved, b.saved].sort(), [false, true], 'exactly one of the two callers wrote it')
  const meta = await asApp(d, ANA, async (c) => (await c.query(`SELECT message_id FROM turn_runs WHERE id = $1`, [run.runId])).rows[0])
  assert.equal(String(meta.message_id), String(rows[0].id))
})

test('salvageTurnRun: a run that already ended, another instance\'s run and another owner\'s run get no row', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const run = (await start(d, ANA, s)) as { runId: string }
  assert.equal((await salvage(d, ANA, run.runId, 'x', 'inst-other')).saved, false, 'another instance does not hold the run')
  assert.equal((await salvage(d, BIA, run.runId, 'x')).saved, false, 'another owner cannot reach the run')
  await asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, run.runId, 'inst-1', { status: 'cancelled', errorCode: null, messageId: null, now: at(1000) }))
  assert.equal((await salvage(d, ANA, run.runId, 'late')).saved, false, 'an ended run is not salvaged')
  assert.equal((await assistantRows(d, ANA, s)).length, 0)
})

test('salvageTurnRun: when the engine already saved this turn\'s answer, the salvage adopts it instead of writing a second one', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const run = (await start(d, ANA, s, { now: new Date(Date.now() - 60_000) })) as { runId: string } // started_at on the real clock: the chat's rows are compared to it
  const saved = await asApp(d, ANA, async (c) => (await c.query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'assistant', 'the engine got there first') RETURNING id`, [s])).rows[0].id as string)
  const out = await salvage(d, ANA, run.runId, 'partial')
  assert.deepEqual(out, { messageId: saved, saved: false })
  assert.equal((await assistantRows(d, ANA, s)).length, 1)
})

test('r3 QA race: a late normal assistant insert while salvage is in flight still commits only one row', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const run = (await start(d, ANA, s, { now: new Date(Date.now() - 60_000) })) as { runId: string }
  const lockKey = 918273645
  await admin(`CREATE FUNCTION ai_prism.qa_pause_salvage() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.role = 'assistant' AND NEW.content = 'salvage-partial' THEN
        PERFORM pg_advisory_xact_lock(${lockKey});
      END IF;
      RETURN NEW;
    END
    $$`, d.db)
  await admin(`CREATE TRIGGER qa_pause_salvage BEFORE INSERT ON ai_prism.chat_messages FOR EACH ROW EXECUTE FUNCTION ai_prism.qa_pause_salvage()`, d.db)
  const blocker = new pg.Client(opts(d.db))
  await blocker.connect()
  let salvagePromise: Promise<{ messageId: string | null; saved: boolean }> | null = null
  try {
    await blocker.query(`SELECT pg_advisory_lock(${lockKey})`)
    salvagePromise = salvage(d, ANA, run.runId, 'salvage-partial')
    const expiresAt = Date.now() + 5000
    let blocked = false
    while (Date.now() < expiresAt) {
      const waiters = await admin(`SELECT 1 FROM pg_stat_activity WHERE datname = '${d.db}' AND usename = '${d.sp}' AND wait_event_type = 'Lock' AND state = 'active'`, d.db)
      if (waiters.rowCount) { blocked = true; break }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(blocked, 'salvage reached its INSERT after observing no existing answer')
    await asApp(d, ANA, (c) => insertOwnedMessage(c, ANA, { sessionId: s, role: 'assistant', content: 'late-engine-answer' }))
  } finally {
    await blocker.query(`SELECT pg_advisory_unlock(${lockKey})`).catch(() => {})
    await blocker.end()
    if (salvagePromise) await salvagePromise
  }
  assert.equal((await assistantRows(d, ANA, s)).length, 1, 'the normal answer and shutdown salvage cannot both persist')
})

// RS-5 r3: the engine's normal commit (commitTurnAnswer) and the shutdown salvage arbitrate on ONE key, turn_runs.message_id: the first to claim it
// wins and the other adopts the winner's row, whichever order they run in and however they interleave.
type Committed = { id: string; content: string; dropped?: boolean }
type RunRef = { id: string; instanceId: string }
type CommitFn = (c: pg.Client, email: string, a: { sessionId: string; message: { content: string }; run?: RunRef }) => Promise<Committed>
const commitNormal = async (d: Dep, email: string, sessionId: string, content: string, run?: RunRef): Promise<Committed> => {
  const m = (await import('./turnCommit.ts')) as unknown as { commitTurnAnswerTx: CommitFn }
  return asApp(d, email, (c) => m.commitTurnAnswerTx(c, email, { sessionId, message: { content }, ...(run ? { run } : {}) }))
}
const runMessage = (d: Dep, email: string, runId: string) =>
  asApp(d, email, async (c) => String((await c.query(`SELECT message_id FROM turn_runs WHERE id = $1`, [runId])).rows[0].message_id))
/** An identity transaction left open: the caller commits it. */
async function openTx(d: Dep, email: string) {
  const c = new pg.Client(opts(d.db, d.sp))
  await c.connect()
  await c.query(`SET search_path TO ai_prism, public`)
  await c.query('BEGIN')
  await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true)`, [email])
  return c
}
const waitUntilBlocked = async (d: Dep) => {
  for (let i = 0; i < 200; i++) {
    const w = await admin(`SELECT 1 FROM pg_stat_activity WHERE datname = '${d.db}' AND usename = '${d.sp}' AND wait_event_type = 'Lock' AND state = 'active'`, d.db)
    if (w.rowCount) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('the second writer never blocked on the first')
}

test('normal commit first, salvage second: one row, the engine\'s; the salvage adopts it and the run keeps its id', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const run = (await start(d, ANA, s, { now: new Date(Date.now() - 60_000) })) as { runId: string }
  const normal = await commitNormal(d, ANA, s, 'the engine answer', { id: run.runId, instanceId: 'inst-1' })
  const out = await salvage(d, ANA, run.runId, 'the partial')
  assert.deepEqual(out, { messageId: normal.id, saved: false })
  assert.deepEqual((await assistantRows(d, ANA, s)).map((r) => r.content), ['the engine answer'])
  assert.equal(await runMessage(d, ANA, run.runId), normal.id)
})

test('salvage first, normal commit second: one row, the salvage\'s; the engine\'s commit adopts it instead of writing a second', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const run = (await start(d, ANA, s, { now: new Date(Date.now() - 60_000) })) as { runId: string }
  const sv = await salvage(d, ANA, run.runId, 'the partial')
  const normal = await commitNormal(d, ANA, s, 'the engine answer', { id: run.runId, instanceId: 'inst-1' })
  assert.equal(normal.id, sv.messageId, 'the engine got the salvage row back')
  assert.equal(normal.content, 'the partial')
  assert.deepEqual((await assistantRows(d, ANA, s)).map((r) => r.content), ['the partial'])
})

test('salvage in flight (claimed, uncommitted), normal commit arrives: it waits for the salvage, then adopts', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const run = (await start(d, ANA, s, { now: new Date(Date.now() - 60_000) })) as { runId: string }
  const a = await openTx(d, ANA)
  const sv = await salvageTurnRunTx(a as never, ANA, run.runId, 'inst-1', { content: 'the partial' })
  assert.equal(sv.saved, true)
  const normalP = commitNormal(d, ANA, s, 'the engine answer', { id: run.runId, instanceId: 'inst-1' })
  await waitUntilBlocked(d)
  await a.query('COMMIT')
  await a.end()
  const normal = await normalP
  assert.equal(normal.id, sv.messageId)
  assert.deepEqual((await assistantRows(d, ANA, s)).map((r) => r.content), ['the partial'])
})

test('normal commit in flight (claimed, uncommitted), salvage arrives: it waits for the engine, then adopts', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const run = (await start(d, ANA, s, { now: new Date(Date.now() - 60_000) })) as { runId: string }
  const m = (await import('./turnCommit.ts')) as unknown as { commitTurnAnswerTx: CommitFn }
  const a = await openTx(d, ANA)
  const normal = await m.commitTurnAnswerTx(a, ANA, { sessionId: s, message: { content: 'the engine answer' }, run: { id: run.runId, instanceId: 'inst-1' } })
  const salvageP = salvage(d, ANA, run.runId, 'the partial')
  await waitUntilBlocked(d)
  await a.query('COMMIT')
  await a.end()
  assert.deepEqual(await salvageP, { messageId: normal.id, saved: false })
  assert.deepEqual((await assistantRows(d, ANA, s)).map((r) => r.content), ['the engine answer'])
})

test('a turn with no turn_runs row (the legacy boot) commits its answer as before', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const normal = await commitNormal(d, ANA, s, 'no run row here')
  assert.equal(normal.content, 'no run row here')
  assert.deepEqual((await assistantRows(d, ANA, s)).map((r) => r.content), ['no run row here'])
})

test('r4 QA: a late engine commit from an ended instance cannot claim the successor run', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const oldRun = (await start(d, ANA, s, { instanceId: 'old-instance' })) as { runId: string }
  await asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, oldRun.runId, 'old-instance', {
    status: 'interrupted', errorCode: 'turn_interrupted', messageId: null,
  }))
  const newRun = (await start(d, ANA, s, { instanceId: 'new-instance' })) as { runId: string }
  await commitNormal(d, ANA, s, 'stale answer from old instance')
  const messageId = await asApp(d, ANA, async (c) => (await c.query(
    `SELECT message_id FROM turn_runs WHERE id = $1`, [newRun.runId]
  )).rows[0].message_id)
  assert.equal(messageId, null, 'a commit from the ended instance must not claim the newer run')
})

// RS-5 r4: the engine claims ITS OWN run (id + instance + running), never the chat's current one.
test('stale run vs successor: a late commit from the ended run is dropped; the successor keeps its claim free and the chat gets no row', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const a = (await start(d, ANA, s, { instanceId: 'old-instance', now: new Date(Date.now() - 60_000) })) as { runId: string }
  await asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, a.runId, 'old-instance', { status: 'interrupted', errorCode: 'turn_interrupted', messageId: null }))
  const b = (await start(d, ANA, s, { instanceId: 'new-instance', now: new Date(Date.now() - 30_000) })) as { runId: string }
  const late = await commitNormal(d, ANA, s, 'stale answer', { id: a.runId, instanceId: 'old-instance' })
  assert.equal(late.dropped, true)
  assert.equal((await assistantRows(d, ANA, s)).length, 0, 'no assistant row written into a chat that has a newer run')
  assert.equal(await asApp(d, ANA, async (c) => (await c.query(`SELECT message_id FROM turn_runs WHERE id = $1`, [b.runId])).rows[0].message_id), null)
  const fresh = await commitNormal(d, ANA, s, 'the successor answer', { id: b.runId, instanceId: 'new-instance' })
  assert.equal(await runMessage(d, ANA, b.runId), fresh.id, 'the successor still claims its own answer')
})

test('a run held by ANOTHER instance is not this engine\'s run: its late commit is dropped when a run is live, and never claims it', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const live = (await start(d, ANA, s, { instanceId: 'inst-2', now: new Date(Date.now() - 60_000) })) as { runId: string }
  const late = await commitNormal(d, ANA, s, 'from the wrong instance', { id: live.runId, instanceId: 'inst-1' })
  assert.equal(late.dropped, true)
  assert.equal(await asApp(d, ANA, async (c) => (await c.query(`SELECT message_id FROM turn_runs WHERE id = $1`, [live.runId])).rows[0].message_id), null)
})

test('ended run, no successor, no recorded answer: the late commit is dropped too (nothing written, unclaimed)', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const a = (await start(d, ANA, s, { now: new Date(Date.now() - 60_000) })) as { runId: string }
  await asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, a.runId, 'inst-1', { status: 'interrupted', errorCode: 'turn_interrupted', messageId: null }))
  const late = await commitNormal(d, ANA, s, 'a late answer', { id: a.runId, instanceId: 'inst-1' })
  assert.equal(late.dropped, true)
  assert.equal((await assistantRows(d, ANA, s)).length, 0, 'without a fence the late row could land after a newer answer: it is not written')
})

test('ended run, no successor, answer already recorded on it (a salvaged, cancelled run): the late commit adopts that row', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const a = (await start(d, ANA, s, { now: new Date(Date.now() - 60_000) })) as { runId: string }
  const sv = await salvage(d, ANA, a.runId, 'the partial')
  await asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, a.runId, 'inst-1', { status: 'cancelled', errorCode: 'shutdown_deadline', messageId: sv.messageId }))
  const late = await commitNormal(d, ANA, s, 'the engine finally answers', { id: a.runId, instanceId: 'inst-1' })
  assert.equal(late.id, sv.messageId)
  assert.deepEqual((await assistantRows(d, ANA, s)).map((r) => r.content), ['the partial'])
})

// RS-5 r5: a late commit from an ended run is ALWAYS dropped, so it can never become the newest answer of a chat whose newer turn already completed.
const regenerate = async (d: Dep, s: string, runId: string, instanceId: string, content: string, variantGroup?: string) => {
  const m = (await import('./turnCommit.ts')) as unknown as {
    commitTurnAnswerTx: (c: pg.Client, email: string, a: { sessionId: string; run: RunRef; message: { content: string; variantGroup?: string } }) => Promise<Committed>
  }
  return asApp(d, ANA, (c) => m.commitTurnAnswerTx(c, ANA, { sessionId: s, run: { id: runId, instanceId }, message: { content, ...(variantGroup ? { variantGroup } : {}) } }))
}

test('r5 (QA kept probe, adapted): a late commit from an ended run, then a regenerate: exactly one assistant row, the regenerate\'s', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  await asApp(d, ANA, (c) => insertOwnedMessage(c, ANA, { sessionId: s, role: 'user', content: 'one user turn' }))
  const old = (await start(d, ANA, s, { now: new Date(Date.now() - 60_000) })) as { runId: string }
  await asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, old.runId, 'inst-1', { status: 'interrupted', errorCode: 'turn_interrupted', messageId: null }))
  const late = await commitNormal(d, ANA, s, 'late answer', { id: old.runId, instanceId: 'inst-1' })
  assert.equal(late.dropped, true)
  const next = (await start(d, ANA, s, { route: 'regenerate', instanceId: 'inst-2', now: new Date(Date.now() + 1_000) })) as { runId: string }
  await regenerate(d, s, next.runId, 'inst-2', 'regenerated answer')
  const rows = await asApp(d, ANA, async (c) => (await c.query(`SELECT content, active FROM chat_messages WHERE session_id = $1 AND role = 'assistant' ORDER BY id`, [s])).rows)
  assert.deepEqual(rows.map((r) => [r.content, r.active]), [['regenerated answer', true]])
})

test('r5: the successor completes FIRST, then the old run\'s late commit arrives: no new row, the successor\'s answer stays the newest', { skip: SKIP }, async () => {
  const d = await deployment()
  const s = await session(d, ANA)
  const old = (await start(d, ANA, s, { now: new Date(Date.now() - 60_000) })) as { runId: string }
  await asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, old.runId, 'inst-1', { status: 'interrupted', errorCode: 'turn_interrupted', messageId: null }))
  const next = (await start(d, ANA, s, { route: 'regenerate', instanceId: 'inst-2', now: new Date(Date.now() - 30_000) })) as { runId: string }
  const won = await regenerate(d, s, next.runId, 'inst-2', 'the successor answer')
  await asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, next.runId, 'inst-2', { status: 'succeeded', errorCode: null, messageId: won.id }))
  const late = await commitNormal(d, ANA, s, 'the old run finally answers', { id: old.runId, instanceId: 'inst-1' })
  assert.equal(late.dropped, true)
  assert.deepEqual((await assistantRows(d, ANA, s)).map((r) => [r.id, r.content]), [[won.id, 'the successor answer']])
})

test('F5: finishing a BACKGROUNDED run publishes ONE turn_finished (ids and status); a run in the foreground publishes nothing', { skip: SKIP }, async () => {
  const d = await deployment()
  const events = () => as(d.db, SUPERUSER, async (c) => (await c.query(`SELECT seq::int, kind, payload FROM ai_prism.user_events WHERE user_email = $1 ORDER BY seq`, [ANA])).rows)
  const s1 = await session(d, ANA)
  const fg = (await start(d, ANA, s1)) as { runId: string }
  await asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, fg.runId, 'inst-1', { status: 'succeeded', errorCode: null, messageId: null }))
  assert.deepEqual(await events(), [], 'a run the user watched needs no push')
  const s2 = await session(d, ANA)
  const bg = (await start(d, ANA, s2)) as { runId: string }
  await as(d.db, SUPERUSER, (c) => c.query(`UPDATE ai_prism.turn_runs SET backgrounded_at = now() WHERE id = $1`, [bg.runId]))
  assert.equal(await asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, bg.runId, 'inst-1', { status: 'failed', errorCode: 'gateway_error', messageId: null })), true)
  assert.equal(await asApp(d, ANA, (c) => finishTurnRunTx(c, ANA, bg.runId, 'inst-1', { status: 'failed', errorCode: 'gateway_error', messageId: null })), false)
  const ev = await events()
  assert.equal(ev.length, 1)
  assert.equal(ev[0].kind, 'turn_finished')
  assert.deepEqual(ev[0].payload, { runId: bg.runId, sessionId: s2, status: 'failed' })
})
