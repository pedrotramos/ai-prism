// Scheduled-task tables and claim against a real Postgres as the non-owner app role with FORCE RLS (sched-t1, design-schedules-jobs.md §5.3, §14).
//
//   AC1 the RLS matrix: owner, another user, an admin, the scheduler identity and a request with no identity, on all five tables
//   AC2 two processes claim a slot exactly once
//   AC4 two schedules of one owner on one instant: one dispatch with two runs; two owners: two dispatches
//   AC6 a batch is capped at 5 runs; the sixth goes to a second dispatch
//   AC7 the down migration round-trips (and each file runs twice)
//   + missed slots collapse, an active run makes the slot an overlap, a stale dispatch fails lazily, finish bookkeeping and the failure threshold
//
// db.ts connects as ai_prism_app (scripts/ci/pg-roles.sql): no SUPERUSER, no BYPASSRLS, so the policies bind. No local Postgres with pgvector -> skipped.
//   node --test server/db/schedules.rls.test.ts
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
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const SCRATCH = `sch1_${stamp}`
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
let sched: typeof import('./agentScheduler.ts')
let S: typeof import('./schedules.ts')
const grantsLog = { log() {}, warn() {} }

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
  await migrateUp(raw, { log: grantsLog })
  await applyAppGrants(raw, { role: APP_ROLE, log: grantsLog })
  env.PGDATABASE = SCRATCH
  env.PGUSER = APP_ROLE
  sched = await import('./agentScheduler.ts')
  S = await import('./schedules.ts')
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

const MIN = 60_000
let seq = 0
const owner = (tag = 'o') => `${tag}-${stamp}-${++seq}@test.invalid`
const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows
const clean = async () => {
  await q(`DELETE FROM schedule_runs`)
  await q(`DELETE FROM schedule_dispatches`)
  await q(`DELETE FROM schedule_bridges`)
  await q(`DELETE FROM schedules`)
  // the claim is gated by the admin's envelope switch (sched-t7): every claim test runs with it on, and the gate itself is tested in schedulesAdmin.pg.test.ts
  await q(`INSERT INTO app_settings (key, value) VALUES ('schedules_enabled', 'true'::jsonb) ON CONFLICT (key) DO UPDATE SET value = 'true'::jsonb`)
}
const HOURLY = { freq: 'hourly' as const, minute: 0, tz: 'UTC' }

// A schedule due `dueInMs` from the database's now(). Inserted by the superuser (past RLS) so a test sets the exact slot instant.
async function seed(o: { owner?: string; dueAt?: string; dueInMs?: number; status?: string; cadence?: unknown } = {}) {
  const email = o.owner ?? owner()
  const r = await q(
    `INSERT INTO schedules (owner_email, cadence, status, paused_at, next_run_at)
     VALUES ($1, $2::jsonb, $3, CASE WHEN $3 = 'active' THEN NULL ELSE now() END, COALESCE($4::timestamptz, now() + ($5 || ' milliseconds')::interval)) RETURNING id::text`,
    [email, JSON.stringify(o.cadence ?? HOURLY), o.status ?? 'active', o.dueAt ?? null, String(o.dueInMs ?? -MIN)]
  )
  await q(`INSERT INTO schedule_contents (schedule_id, owner_email, name, prompt, language) VALUES ($1, $2, 'secret name', 'secret prompt', 'pt')`, [r[0].id, email])
  return { id: r[0].id as string, owner: email }
}
const NEXT = (c: any, after: Date, o: string) => S.nextSlot(c, after, o)
const CLAIM = { limit: 100, graceMs: 60 * MIN, staleMs: 30 * MIN, now: null as Date | null }
const claim = (o: Partial<typeof CLAIM> & { instanceId?: string } = {}) => sched.claimScheduleDispatches({ ...CLAIM, ...o, next: NEXT })

// ---- the app role with an identity set the way withTx / agentScheduler.ts set it, on its own connection ----
type Who = { email?: string; admin?: boolean; scheduler?: boolean }
async function asApp<T>(who: Who, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client(conn(SCRATCH, APP_ROLE))
  await c.connect()
  try {
    await c.query('BEGIN')
    await c.query(`SET LOCAL search_path TO ai_prism, public`)
    await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true), set_config('app.scheduler', $3, true)`, [who.email ?? '', who.admin ? 'on' : 'off', who.scheduler ? 'on' : 'off'])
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
const rows = (who: Who, sql: string, params: unknown[] = []) => asApp(who, async (c) => (await c.query(sql, params)).rows)
const count = async (who: Who, table: string) => (await rows(who, `SELECT count(*)::int AS n FROM ${table}`))[0].n as number
const denied = (p: Promise<unknown>) => assert.rejects(p, /row-level security|permission denied|schedules_guard|violates/i)
const TABLES = ['schedules', 'schedule_contents', 'schedule_runs', 'schedule_dispatches', 'schedule_bridges'] as const

async function fixture() {
  await clean()
  const ana = await seed({ owner: owner('ana') })
  const bob = await seed({ owner: owner('bob') })
  for (const s of [ana, bob]) {
    const d = (await q(`INSERT INTO schedule_dispatches (owner_email) VALUES ($1) RETURNING id`, [s.owner]))[0].id
    await q(`INSERT INTO schedule_runs (schedule_id, owner_email, dispatch_id, slot_at, status) VALUES ($1, $2, $3, now(), 'claimed')`, [s.id, s.owner, d])
    await q(`INSERT INTO schedule_bridges (owner_email, job_id, state) VALUES ($1, 42, 'active')`, [s.owner])
  }
  return { ana, bob }
}

test('AC1 all five tables have ENABLE + FORCE row-level security and are owned by the table owner, never the app role', { skip }, async () => {
  const r = await q(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) AS owner, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
       FROM pg_class c WHERE c.relnamespace = 'ai_prism'::regnamespace AND c.relname = ANY($1) ORDER BY 1`,
    [TABLES]
  )
  assert.equal(r.length, 5)
  for (const t of r) {
    assert.equal(t.relrowsecurity, true, t.relname)
    assert.equal(t.relforcerowsecurity, true, t.relname)
    assert.notEqual(t.owner, APP_ROLE, t.relname)
  }
  assert.deepEqual(Object.fromEntries(r.map((t) => [t.relname, t.policies])), { schedule_bridges: 2, schedule_contents: 1, schedule_dispatches: 5, schedule_runs: 5, schedules: 5 })
})

test('AC1 the matrix: the owner sees her rows only, another user none, an admin the schedule metadata only, the scheduler no content, no identity nothing', { skip }, async () => {
  const { ana, bob } = await fixture()
  const A = { email: ana.owner }
  const B = { email: bob.owner }
  const ADM = { email: owner('adm'), admin: true }
  const SCH = { scheduler: true }
  const NONE = {}
  // owner: one row of her own in every table
  for (const t of TABLES) assert.equal(await count(A, t), 1, `owner reads her ${t}`)
  assert.deepEqual((await rows(A, `SELECT name, prompt FROM schedule_contents`))[0], { name: 'secret name', prompt: 'secret prompt' })
  // another user: her rows, not Ana's (and Bob has his own)
  assert.deepEqual((await rows(B, `SELECT owner_email FROM schedules`)).map((r) => r.owner_email), [bob.owner])
  for (const t of TABLES) assert.equal(await count(B, t), 1, `bob reads his ${t} only`)
  assert.equal((await rows(B, `SELECT 1 FROM schedule_contents WHERE schedule_id = $1`, [ana.id])).length, 0)
  // an admin: every schedule's metadata, nothing of the content, the runs, the dispatches or the bridges
  assert.equal(await count(ADM, 'schedules'), 2)
  for (const t of ['schedule_contents', 'schedule_runs', 'schedule_dispatches', 'schedule_bridges'] as const) assert.equal(await count(ADM, t), 0, `an admin reads no ${t}`)
  // the scheduler identity: active schedules, runs, dispatches and bridges, but never a content row
  assert.equal(await count(SCH, 'schedules'), 2)
  assert.equal(await count(SCH, 'schedule_runs'), 2)
  assert.equal(await count(SCH, 'schedule_dispatches'), 2)
  assert.equal(await count(SCH, 'schedule_bridges'), 2)
  assert.equal(await count(SCH, 'schedule_contents'), 0, 'the scheduler cannot read contents')
  // the admin flag WITHOUT an identity and the scheduler flag WITH a user are not those roles
  assert.equal(await count({ admin: true }, 'schedules'), 0)
  assert.equal(await count({ scheduler: true, email: ana.owner }, 'schedule_dispatches'), 1, 'a user with the scheduler flag is still only the user')
  assert.equal(await count({ scheduler: true, email: ana.owner }, 'schedule_runs'), 1)
  // no identity: nothing
  for (const t of TABLES) assert.equal(await count(NONE, t), 0, `no identity reads no ${t}`)
})

test('AC1 writes: nobody writes another owner\'s rows; contents are owner-only for every other role; the guard limits admin and scheduler', { skip }, async () => {
  const { ana, bob } = await fixture()
  const A = { email: ana.owner }
  const B = { email: bob.owner }
  const ADM = { email: owner('adm'), admin: true }
  const SCH = { scheduler: true }
  // another user: no row matches, nothing inserted for someone else
  assert.equal((await asApp(B, (c) => c.query(`UPDATE schedules SET model = 'x' WHERE id = $1`, [ana.id]))).rowCount, 0)
  assert.equal((await asApp(B, (c) => c.query(`DELETE FROM schedule_contents WHERE schedule_id = $1`, [ana.id]))).rowCount, 0)
  await denied(asApp(B, (c) => c.query(`INSERT INTO schedules (owner_email, cadence) VALUES ($1, '{}'::jsonb)`, [ana.owner])))
  await denied(asApp(B, (c) => c.query(`INSERT INTO schedule_contents (schedule_id, owner_email, name, prompt) VALUES ($1, $2, 'n', 'p')`, [ana.id, ana.owner])))
  await denied(asApp(B, (c) => c.query(`INSERT INTO schedule_bridges (owner_email, job_id) VALUES ($1, 9)`, [ana.owner])))
  // an admin: no write on contents, runs, dispatches, bridges; on schedules only the pause columns
  for (const t of ['schedule_contents', 'schedule_runs', 'schedule_dispatches', 'schedule_bridges']) {
    assert.equal((await asApp(ADM, (c) => c.query(`DELETE FROM ${t}`))).rowCount, 0, `an admin deletes no ${t}`)
  }
  assert.equal((await asApp(ADM, (c) => c.query(`UPDATE schedule_contents SET name = 'x'`))).rowCount, 0)
  await denied(asApp(ADM, (c) => c.query(`UPDATE schedules SET model = 'x' WHERE id = $1`, [ana.id])))
  await denied(asApp(ADM, (c) => c.query(`UPDATE schedules SET cadence = '{"freq":"hourly","minute":1,"tz":"UTC"}' WHERE id = $1`, [ana.id])))
  assert.equal((await asApp(ADM, (c) => c.query(`UPDATE schedules SET status = 'paused_admin', paused_at = now(), paused_reason = 'x' WHERE id = $1`, [ana.id]))).rowCount, 1)
  // the owner cannot clear an admin pause, nor make one
  await denied(asApp(A, (c) => c.query(`UPDATE schedules SET status = 'active', paused_at = NULL WHERE id = $1`, [ana.id])))
  await denied(asApp(B, (c) => c.query(`UPDATE schedules SET status = 'paused_admin', paused_at = now() WHERE id = $1`, [bob.id])))
  assert.equal((await asApp(ADM, (c) => c.query(`UPDATE schedules SET status = 'active', paused_at = NULL, paused_reason = NULL WHERE id = $1`, [ana.id]))).rowCount, 1, 'the admin resumes')
  // the scheduler: bookkeeping and pause-as-system, never content, cadence or a resume
  await denied(asApp(SCH, (c) => c.query(`INSERT INTO schedule_contents (schedule_id, owner_email, name, prompt) VALUES ($1, $2, 'n', 'p')`, [ana.id, ana.owner])))
  assert.equal((await asApp(SCH, (c) => c.query(`UPDATE schedule_contents SET name = 'x'`))).rowCount, 0)
  await denied(asApp(SCH, (c) => c.query(`UPDATE schedules SET cadence = '{"freq":"hourly","minute":5,"tz":"UTC"}' WHERE id = $1`, [ana.id])))
  await denied(asApp(SCH, (c) => c.query(`UPDATE schedules SET owner_email = $2 WHERE id = $1`, [ana.id, bob.owner])))
  assert.equal((await asApp(SCH, (c) => c.query(`UPDATE schedules SET consecutive_failures = 1, last_run_at = now() WHERE id = $1`, [ana.id]))).rowCount, 1)
  assert.equal((await asApp(SCH, (c) => c.query(`UPDATE schedules SET status = 'paused_system', disabled_reason = 'failing', paused_at = now() WHERE id = $1`, [ana.id]))).rowCount, 1)
  await denied(asApp(SCH, (c) => c.query(`UPDATE schedules SET status = 'active', paused_at = NULL WHERE id = $1`, [ana.id]))) // paused: the guard allows counters only
  await denied(asApp(SCH, (c) => c.query(`UPDATE schedules SET next_run_at = now(), disabled_reason = NULL WHERE id = $1`, [ana.id])))
  await denied(asApp(SCH, (c) => c.query(`UPDATE schedules SET status = 'paused_user' WHERE id = $1`, [ana.id])))
  assert.equal((await asApp(SCH, (c) => c.query(`UPDATE schedules SET run_count = run_count + 1, total_cost_usd = total_cost_usd + 1 WHERE id = $1`, [ana.id]))).rowCount, 1, 'counters still add up on a paused schedule')
  // the owner may resume her own system pause
  assert.equal((await asApp(A, (c) => c.query(`UPDATE schedules SET status = 'active', paused_at = NULL, disabled_reason = NULL WHERE id = $1`, [ana.id]))).rowCount, 1)
  // the scheduler cannot write a bridge, an admin cannot read one
  await denied(asApp(SCH, (c) => c.query(`INSERT INTO schedule_bridges (owner_email, job_id) VALUES ('x@test.invalid', 1)`)))
  assert.equal((await asApp(SCH, (c) => c.query(`UPDATE schedule_bridges SET job_id = 1`))).rowCount, 0)
})

test('AC2 two processes claim a slot exactly once (concurrent claims over 30 due schedules)', { skip }, async () => {
  await clean()
  const owners = Array.from({ length: 30 }, () => owner())
  for (const o of owners) await seed({ owner: o, dueInMs: -5 * MIN })
  let locked = 0
  const mine: { A: string[]; B: string[] } = { A: [], B: [] }
  async function loop(name: 'A' | 'B') {
    for (let idle = 0; idle < 3; ) {
      const r = await claim({ instanceId: `inst-${name}`, limit: 8 })
      if (r.locked) locked++
      for (const d of r.dispatches) for (const run of d.runs) mine[name].push(run.runId)
      idle = !r.locked && r.dispatches.length === 0 ? idle + 1 : 0
      if (r.locked) await new Promise((res) => setImmediate(res))
    }
  }
  await Promise.all([loop('A'), loop('B')])
  const all = [...mine.A, ...mine.B]
  assert.equal(all.length, 30)
  assert.equal(new Set(all).size, 30, 'no run claimed twice')
  const dup = await q(`SELECT schedule_id, slot_at FROM schedule_runs GROUP BY 1, 2 HAVING count(*) > 1`)
  assert.equal(dup.length, 0)
  assert.equal((await q(`SELECT count(*)::int n FROM schedule_runs WHERE status = 'claimed'`))[0].n, 30)
  assert.equal((await q(`SELECT count(*)::int n FROM schedules WHERE next_run_at <= now()`))[0].n, 0, 'every schedule moved on')
  assert.ok(locked >= 0)
})

test('AC4 one owner, one instant: ONE dispatch with two runs, each run linked to it; two owners: two dispatches', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  const bob = owner('bob')
  const at = new Date(Date.now() - 5 * MIN).toISOString()
  const a1 = await seed({ owner: ana, dueAt: at })
  const a2 = await seed({ owner: ana, dueAt: at })
  const b1 = await seed({ owner: bob, dueAt: at })
  await q(`INSERT INTO schedule_bridges (owner_email, job_id, state) VALUES ($1, 77, 'active')`, [ana])
  const r = await claim()
  assert.equal(r.dispatches.length, 2)
  const da = r.dispatches.find((d) => d.ownerEmail === ana)!
  const db = r.dispatches.find((d) => d.ownerEmail === bob)!
  assert.deepEqual(da.runs.map((x) => x.scheduleId).sort(), [a1.id, a2.id].sort())
  assert.deepEqual(db.runs.map((x) => x.scheduleId), [b1.id])
  assert.equal(da.bridgeJobId, 77)
  assert.equal(da.bridgeState, 'active')
  assert.equal(db.bridgeJobId, null, 'no bridge: the dispatcher decides (bridge_missing)')
  const runs = await q(`SELECT owner_email, dispatch_id, status FROM schedule_runs`)
  assert.equal(runs.length, 3)
  for (const x of runs) assert.equal(x.status, 'claimed')
  assert.equal(new Set(runs.filter((x) => x.owner_email === ana).map((x) => x.dispatch_id)).size, 1)
  const disp = await q(`SELECT owner_email, status, (SELECT count(*)::int FROM schedule_runs r WHERE r.dispatch_id = d.id) AS runs FROM schedule_dispatches d ORDER BY 1`)
  assert.deepEqual(disp.map((d) => [d.status, d.runs]).sort(), [['claimed', 1], ['claimed', 2]])
  assert.ok(r.nextDueAt && r.nextDueAt.getTime() > Date.now(), 'the claim returns the next due slot, so the engine needs no extra read')
})

test('AC4 the jitter in the slot instant: two schedules of one owner on one cron minute share it; the claim keeps them in one dispatch', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  const cadence = { freq: 'hourly' as const, minute: 30, tz: 'UTC' }
  const t0 = new Date('2026-12-07T10:00:00Z')
  const slot = S.nextSlot(cadence, t0, ana)
  await seed({ owner: ana, dueAt: slot.toISOString(), cadence })
  await seed({ owner: ana, dueAt: slot.toISOString(), cadence })
  const r = await claim({ now: new Date(slot.getTime() + 1000), graceMs: 10 * MIN })
  assert.equal(r.dispatches.length, 1)
  assert.equal(r.dispatches[0]!.runs.length, 2)
  assert.equal(r.dispatches[0]!.slotAt, slot.toISOString())
})

test('AC6 a batch is capped at 5 runs: seven schedules of one owner on one instant give a dispatch of 5 and one of 2', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  const at = new Date(Date.now() - 5 * MIN).toISOString()
  for (let i = 0; i < 7; i++) await seed({ owner: ana, dueAt: at })
  const r = await claim()
  assert.deepEqual(r.dispatches.map((d) => d.runs.length).sort(), [2, 5])
  assert.equal((await q(`SELECT count(*)::int n FROM schedule_dispatches`))[0].n, 2)
})

test('claim: a slot missed by more than the grace collapses to ONE skipped/missed row and the next slot counts from now', { skip }, async () => {
  await clean()
  const a = await seed({ dueInMs: -3 * 60 * MIN })
  const r = await claim({ graceMs: 60 * MIN })
  assert.equal(r.dispatches.length, 0)
  assert.equal(r.skipped, 1)
  const runs = await q(`SELECT status, error_code, dispatch_id FROM schedule_runs WHERE schedule_id = $1`, [a.id])
  assert.deepEqual(runs.map((x) => [x.status, x.error_code, x.dispatch_id]), [['skipped', 'missed', null]])
  assert.ok((await q(`SELECT next_run_at FROM schedules WHERE id = $1`, [a.id]))[0].next_run_at > new Date())
})

test('claim: a schedule with an active run is skipped as overlap, never run twice; paused schedules are not claimed', { skip }, async () => {
  await clean()
  const a = await seed({ dueInMs: -MIN })
  await seed({ dueInMs: -MIN, status: 'paused_user' })
  assert.equal((await claim()).dispatches.length, 1)
  await q(`UPDATE schedules SET next_run_at = now() - interval '1 minute' WHERE id = $1`, [a.id])
  const r = await claim()
  assert.equal(r.dispatches.length, 0)
  assert.equal(r.skipped, 1)
  assert.deepEqual((await q(`SELECT status, error_code FROM schedule_runs WHERE schedule_id = $1 ORDER BY claimed_at, slot_at`, [a.id])).map((x) => [x.status, x.error_code]), [['claimed', null], ['skipped', 'overlap']])
})

test('claim: a run claimed or dispatched and never fired within staleMs fails as dispatch_timeout, its dispatch expires, in the next claim transaction', { skip }, async () => {
  await clean()
  const a = await seed({ dueInMs: -MIN })
  const r1 = await claim()
  assert.equal(r1.dispatches.length, 1)
  await q(`UPDATE schedules SET next_run_at = now() + interval '30 days' WHERE id = $1`, [a.id]) // no second slot inside the test window
  const later = new Date(Date.now() + 40 * MIN)
  const r2 = await claim({ now: later, staleMs: 30 * MIN })
  assert.equal(r2.recovered, 1)
  assert.deepEqual((await q(`SELECT status, error_code FROM schedule_runs WHERE schedule_id = $1`, [a.id])).map((x) => [x.status, x.error_code]), [['failed', 'dispatch_timeout']])
  assert.equal((await q(`SELECT status FROM schedule_dispatches`))[0].status, 'expired')
  assert.equal((await q(`SELECT consecutive_failures FROM schedules WHERE id = $1`, [a.id]))[0].consecutive_failures, 1)
})

test('finishScheduleRun: success resets the counter; three transient failures pause the schedule as the system; another owner\'s run is untouched', { skip }, async () => {
  await clean()
  const a = await seed({ dueInMs: -MIN })
  const b = await seed({ dueInMs: -MIN })
  const r = await claim()
  const runOf = (id: string) => r.dispatches.flatMap((d) => d.runs).find((x) => x.scheduleId === id)!.runId
  assert.equal(await sched.finishScheduleRun(b.owner, runOf(a.id), { status: 'succeeded', errorCode: null }, { failureThreshold: 3 }), false, 'not the owner\'s run')
  assert.equal(await sched.finishScheduleRun(a.owner, runOf(a.id), { status: 'failed', errorCode: 'gateway_error' }, { failureThreshold: 3 }), true)
  assert.equal(await sched.finishScheduleRun(a.owner, runOf(a.id), { status: 'succeeded', errorCode: null }, { failureThreshold: 3 }), false, 'a run finishes once')
  const s1 = (await q(`SELECT consecutive_failures, status, run_count FROM schedules WHERE id = $1`, [a.id]))[0]
  assert.deepEqual([s1.consecutive_failures, s1.status, s1.run_count], [1, 'active', 1])
  await q(`UPDATE schedules SET consecutive_failures = 2 WHERE id = $1`, [a.id])
  await q(`UPDATE schedule_runs SET status = 'claimed', finished_at = NULL WHERE schedule_id = $1`, [a.id])
  assert.equal(await sched.finishScheduleRun(a.owner, runOf(a.id), { status: 'failed', errorCode: 'gateway_error' }, { failureThreshold: 3 }), true)
  const s2 = (await q(`SELECT status, disabled_reason, next_run_at FROM schedules WHERE id = $1`, [a.id]))[0]
  assert.deepEqual([s2.status, s2.disabled_reason, s2.next_run_at], ['paused_system', 'failing', null])
  assert.equal(await sched.finishScheduleRun(b.owner, runOf(b.id), { status: 'succeeded', errorCode: null, costUsd: 0.25 }, { failureThreshold: 3 }), true)
  const s3 = (await q(`SELECT consecutive_failures, total_cost_usd::float AS c, priced_runs FROM schedules WHERE id = $1`, [b.id]))[0]
  assert.deepEqual([s3.consecutive_failures, s3.c, s3.priced_runs], [0, 0.25, 1])
})

test('finishScheduleRun records counters when the owner pauses an already-claimed schedule', { skip }, async () => {
  await clean()
  const a = await seed({ dueInMs: -MIN })
  const claimed = await claim()
  const runId = claimed.dispatches.flatMap((d) => d.runs).find((r) => r.scheduleId === a.id)!.runId
  assert.equal(await S.setSchedulePaused(a.owner, a.id, true), true)
  assert.equal(await sched.finishScheduleRun(a.owner, runId, { status: 'succeeded', errorCode: null, costUsd: 0.25 }), true)
  const s = (await q(`SELECT status, run_count, total_cost_usd::float AS cost, priced_runs FROM schedules WHERE id = $1`, [a.id]))[0]
  assert.deepEqual([s.status, s.run_count, s.cost, s.priced_runs], ['paused_user', 1, 0.25, 1])
})

test('finishScheduleRun counts a run that finishes after an admin pause or a system pause, and cannot resume either', { skip }, async () => {
  await clean()
  for (const how of ['admin', 'system'] as const) {
    const a = await seed({ dueInMs: -MIN })
    const runId = (await claim()).dispatches.flatMap((d) => d.runs).find((r) => r.scheduleId === a.id)!.runId
    if (how === 'admin') await asApp({ email: owner('adm'), admin: true }, (c) => c.query(`UPDATE schedules SET status = 'paused_admin', paused_at = now(), paused_reason = 'x' WHERE id = $1`, [a.id]))
    else await q(`UPDATE schedules SET status = 'paused_system', paused_at = now(), disabled_reason = 'failing', next_run_at = NULL WHERE id = $1`, [a.id])
    const slot = (await q(`SELECT next_run_at FROM schedules WHERE id = $1`, [a.id]))[0].next_run_at
    assert.equal(await sched.finishScheduleRun(a.owner, runId, { status: 'failed', errorCode: 'gateway_error', costUsd: 0.5 }), true)
    const s = (await q(`SELECT status, run_count, consecutive_failures, total_cost_usd::float AS cost, next_run_at FROM schedules WHERE id = $1`, [a.id]))[0]
    assert.deepEqual([s.status, s.run_count, s.consecutive_failures, s.cost, s.next_run_at], [how === 'admin' ? 'paused_admin' : 'paused_system', 1, 1, 0.5, slot], how + ': counted, still paused, slot untouched')
  }
})

test('finishScheduleRun never passes silently when the schedule row cannot be updated: it throws and the run stays active', { skip }, async () => {
  await clean()
  const a = await seed({ dueInMs: -MIN })
  const runId = (await claim()).dispatches[0]!.runs[0]!.runId
  // hide the schedule from the scheduler: a state it must report, not swallow
  await q(`CREATE POLICY zz_hide ON schedules AS RESTRICTIVE FOR UPDATE USING (false)`)
  try {
    await assert.rejects(sched.finishScheduleRun(a.owner, runId, { status: 'succeeded', errorCode: null }), /schedule_bookkeeping_lost/)
    assert.equal((await q(`SELECT status FROM schedule_runs WHERE id = $1`, [runId]))[0].status, 'claimed', 'rolled back: the run is not terminal without its counters')
  } finally {
    await q(`DROP POLICY zz_hide ON schedules`)
  }
})

test('loadScheduleState: the earliest active slot and the envelope switch, in ONE call; absent switch reads as off', { skip }, async () => {
  await clean()
  await q(`DELETE FROM app_settings WHERE key = 'schedules_enabled'`)
  const a = await seed({ dueInMs: 3 * 60 * MIN })
  await seed({ dueInMs: 6 * 60 * MIN })
  await seed({ dueInMs: MIN, status: 'paused_user' })
  const off = await sched.loadScheduleState()
  assert.equal(off.enabled, false)
  assert.equal(off.nextDueAt?.getTime(), ((await q(`SELECT next_run_at FROM schedules WHERE id = $1`, [a.id]))[0].next_run_at as Date).getTime())
  await q(`INSERT INTO app_settings (key, value) VALUES ('schedules_enabled', 'true'::jsonb)`)
  assert.equal((await sched.loadScheduleState()).enabled, true)
  await q(`DELETE FROM app_settings WHERE key = 'schedules_enabled'`)
  await clean()
  assert.equal((await sched.loadScheduleState()).nextDueAt, null)
})

test('owner-side: createSchedule writes the schedule and its content as the owner, the slot is the jittered next occurrence, and a write signals this process', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  const heard: unknown[] = []
  const events = await import('../scheduler/scheduleEvents.ts')
  const off = events.onSchedulesChanged((s) => heard.push(s))
  const made = await S.createSchedule(ana, { name: 'Resumo', prompt: 'p', cadence: { freq: 'weekly', minute: 0, hour: 8, weekday: 1, tz: 'America/Sao_Paulo' }, language: 'pt' })
  off()
  assert.equal(made.status, 'active')
  assert.ok(made.nextRunAt instanceof Date && made.nextRunAt.getTime() > Date.now())
  assert.equal(heard.length, 1)
  assert.equal((heard[0] as any).nextDueAt.getTime(), made.nextRunAt.getTime())
  assert.deepEqual((await S.listSchedules(ana)).map((s) => s.id), [made.id])
  assert.deepEqual(await S.listSchedules(owner('bob')), [])
  assert.deepEqual(await S.getScheduleContent(ana, made.id), { name: 'Resumo', prompt: 'p', language: 'pt' })
  assert.equal(await S.getScheduleContent(owner('bob'), made.id), null)
  await assert.rejects(S.createSchedule(ana, { name: 'x', prompt: 'p', cadence: { freq: 'hourly', minute: 99, tz: 'UTC' } as any }), /schedule_invalid/)
  await assert.rejects(S.createSchedule(ana, { name: 'x', prompt: 'p', cadence: { freq: 'hourly', minute: 0, tz: 'Nowhere/Land' } as any }), /timezone_invalid/)
  assert.equal(await S.setSchedulePaused(owner('bob'), made.id, true), false)
  assert.equal(await S.setSchedulePaused(ana, made.id, true), true)
  assert.equal((await q(`SELECT status, next_run_at FROM schedules WHERE id = $1`, [made.id]))[0].status, 'paused_user')
  assert.equal(await S.setSchedulePaused(ana, made.id, false), true)
  assert.ok((await q(`SELECT next_run_at FROM schedules WHERE id = $1`, [made.id]))[0].next_run_at > new Date(), 'resuming recomputes the slot from now')
  assert.equal(await S.deleteSchedule(owner('bob'), made.id), false)
  assert.equal(await S.deleteSchedule(ana, made.id), true)
  assert.equal((await q(`SELECT count(*)::int n FROM schedule_contents`))[0].n, 0, 'the content goes with the schedule')
})

const CAD = { freq: 'weekly' as const, minute: 0, hour: 8, weekday: 1, tz: 'America/Sao_Paulo' }
let proposalSeq = 0
/** A staged proposal as the answer commit leaves it: an assistant message of the owner's chat with the block, `ageMs` old. */
async function stageProposal(email: string, over: Record<string, unknown> = {}, ageMs = 0): Promise<string> {
  const id = `00000000-0000-4000-8000-${String(++proposalSeq).padStart(12, '0')}`
  const sid = (await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [email]))[0].id
  const block = { type: 'schedule-proposal', proposalId: id, name: 'Resumo', prompt: 'the staged prompt', cadence: CAD, cadenceLabel: 'x', nextRunAt: null, language: 'en', stagedBy: email.toLowerCase(), ...over }
  await q(`INSERT INTO chat_messages (session_id, role, content, blocks, created_at) VALUES ($1, 'assistant', 'a', $2::jsonb, now() - ($3 || ' milliseconds')::interval)`, [sid, JSON.stringify([block]), String(ageMs)])
  return id
}
/** The admin's envelope as T7 stores it (app_settings), for the accept transaction to read: floor and per-user maximum. */
async function envelope(o: { max?: number; floor?: string } = {}) {
  await q(`DELETE FROM app_settings WHERE key IN ('schedules_max_per_user', 'schedules_min_frequency')`)
  if (o.max != null) await q(`INSERT INTO app_settings (key, value) VALUES ('schedules_max_per_user', $1::jsonb)`, [JSON.stringify(o.max)])
  if (o.floor) await q(`INSERT INTO app_settings (key, value) VALUES ('schedules_min_frequency', $1::jsonb)`, [JSON.stringify(o.floor)])
}

test('proposal accept (sched-t6): the schedule is made from the STAGED record, paused without a bridge, and the block remembers it', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  const id = await stageProposal(ana)
  const r = await S.acceptScheduleProposal(ana, id)
  assert.equal(r.kind, 'created')
  if (r.kind !== 'created') return
  assert.equal(r.schedule.status, 'paused_system')
  assert.equal(r.schedule.disabledReason, 'not_activated')
  assert.equal(r.schedule.nextRunAt, null, 'no slot, so the engine never claims it')
  assert.equal(r.needsActivation, true)
  assert.deepEqual(await S.getScheduleContent(ana, r.schedule.id), { name: 'Resumo', prompt: 'the staged prompt', language: 'en' })
  assert.equal((await q(`SELECT blocks -> 0 ->> 'acceptedScheduleId' AS s FROM chat_messages WHERE blocks @> $1::jsonb`, [JSON.stringify([{ proposalId: id }])]))[0].s, r.schedule.id)
  assert.equal(await S.countSchedules(ana), 1)
})

test('proposal accept (sched-g-journey-fix): the schedule records the tools the STAGED proposal used, in the recorded vocabulary; the request cannot add one', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  // the server-side block says web search + Genie One; a hostile block field (an id outside the fixed list) is dropped
  const id = await stageProposal(ana, { tools: ['web_search', 'genie_one', 'mcp_evil', 'web_search'] })
  const r = await S.acceptScheduleProposal(ana, id)
  assert.equal(r.kind, 'created')
  const tools = (await q(`SELECT tools FROM schedules WHERE owner_email = $1`, [ana]))[0].tools
  assert.deepEqual([...tools].sort(), ['genie-one', 'web-search'])
  // a proposal that used no tool records none
  const bob = owner('bob')
  assert.ok((await S.acceptScheduleProposal(bob, await stageProposal(bob))).kind === 'created')
  assert.deepEqual((await q(`SELECT tools FROM schedules WHERE owner_email = $1`, [bob]))[0].tools, [])
  // the id of image generation is recorded as image-gen (the run withholds and discloses it); ids with no fixed ref (spaces, vector search) are not recordable
  const cy = owner('cy')
  assert.ok((await S.acceptScheduleProposal(cy, await stageProposal(cy, { tools: ['image_generation', 'genie_spaces', 'vector_search'] }))).kind === 'created')
  assert.deepEqual((await q(`SELECT tools FROM schedules WHERE owner_email = $1`, [cy]))[0].tools, ['image-gen'])
})

test('proposal accept: an active bridge makes it active; a broken one keeps its code', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  await q(`INSERT INTO schedule_bridges (owner_email, job_id, script_version, state, verified_at) VALUES ($1, 7, 1, 'active', now())`, [ana])
  const r = await S.acceptScheduleProposal(ana, await stageProposal(ana))
  assert.ok(r.kind === 'created' && r.schedule.status === 'active' && r.needsActivation === false && r.schedule.nextRunAt instanceof Date)
  const bob = owner('bob')
  await q(`INSERT INTO schedule_bridges (owner_email, job_id, script_version, state, code, verified_at) VALUES ($1, 8, 1, 'broken', 'bridge_missing', now())`, [bob])
  const b = await S.acceptScheduleProposal(bob, await stageProposal(bob))
  assert.ok(b.kind === 'created' && b.schedule.status === 'paused_system' && b.schedule.disabledReason === 'bridge_missing')
})

/** A grant row as the callback leaves it (envelope bytes are opaque here: the accept only reads the state). */
async function seedGrant(email: string, state: 'active' | 'invalid' = 'active') {
  const h = 'a'.repeat(64)
  await q(
    `INSERT INTO schedule_grants (owner_email, client_id_hash, key_id, enc_refresh, scopes, subject_hash, state, code, granted_at, session_expires_at)
     VALUES ($1, $2, 'k1', decode('01' || repeat('ab', 40), 'hex'), ARRAY['sql'], $2, $3, $4, now(), now() + interval '365 days')`,
    [email, h, state, state === 'invalid' ? 'grant_expired' : null]
  )
}

test('proposal accept, identity=grant (sched-g-t5): active only with an active grant; otherwise paused as not_authorized, which the grant callback resumes', { skip }, async () => {
  await clean()
  await q(`DELETE FROM schedule_grants`)
  const ana = owner('ana')
  const none = await S.acceptScheduleProposal(ana, await stageProposal(ana), new Date(), 'grant')
  assert.ok(none.kind === 'created' && none.schedule.status === 'paused_system' && none.schedule.disabledReason === 'not_authorized' && none.needsActivation === true)
  assert.equal(none.kind === 'created' && none.schedule.nextRunAt, null, 'no slot, so the engine never claims it')
  const bob = owner('bob')
  await seedGrant(bob)
  const ok = await S.acceptScheduleProposal(bob, await stageProposal(bob), new Date(), 'grant')
  assert.ok(ok.kind === 'created' && ok.schedule.status === 'active' && ok.needsActivation === false && ok.schedule.nextRunAt instanceof Date)
  const cy = owner('cy')
  await seedGrant(cy, 'invalid')
  const bad = await S.acceptScheduleProposal(cy, await stageProposal(cy), new Date(), 'grant')
  assert.ok(bad.kind === 'created' && bad.schedule.status === 'paused_system' && bad.schedule.disabledReason === 'not_authorized' && bad.needsActivation === true)
  // another user's grant is not hers (RLS and the owner in every statement)
  const dee = owner('dee')
  const other = await S.acceptScheduleProposal(dee, await stageProposal(dee), new Date(), 'grant')
  assert.ok(other.kind === 'created' && other.schedule.status === 'paused_system')
  // what the callback does next: the paused schedule resumes from now, with no back-fill
  await seedGrant(ana)
  assert.equal(await S.resumeSchedulesAfterGrant(ana), 1)
  assert.equal((await q(`SELECT status FROM schedules WHERE id = $1`, [none.kind === 'created' ? none.schedule.id : '0']))[0].status, 'active')
})

test('proposal accept, identity=bridge: the grant is ignored and the bridge decides as before', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  await seedGrant(ana)
  const r = await S.acceptScheduleProposal(ana, await stageProposal(ana), new Date(), 'bridge')
  assert.ok(r.kind === 'created' && r.schedule.status === 'paused_system' && r.schedule.disabledReason === 'not_activated')
})

test('proposal accept: another user\'s id, an unknown id and a malformed id are all not_found, and nothing is written', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  const bob = owner('bob')
  const id = await stageProposal(ana)
  assert.deepEqual(await S.acceptScheduleProposal(bob, id), { kind: 'not_found' })
  assert.deepEqual(await S.acceptScheduleProposal(ana, '99999999-9999-4999-8999-999999999999'), { kind: 'not_found' })
  assert.deepEqual(await S.acceptScheduleProposal(ana, 'nope'), { kind: 'not_found' })
  assert.equal((await q(`SELECT count(*)::int n FROM schedules`))[0].n, 0)
})

test('proposal accept: a snapshot-share fork cannot turn the source assistant block into the recipient\'s staged proposal', { skip }, async () => {
  await clean()
  const { createShare, forkShare, isRefusal } = await import('./shares.ts')
  const sourceOwner = owner('source')
  const recipient = owner('fork')
  const proposalId = 'fa000000-0000-4000-8000-000000000001'
  const sourceSession = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'source', 'm') RETURNING id`, [sourceOwner]))[0].id)
  const proposal = { type: 'schedule-proposal', proposalId, name: 'Resumo', prompt: 'source owner prompt', cadence: CAD, language: 'en' }
  await q(`INSERT INTO chat_messages (session_id, role, content, blocks) VALUES ($1, 'assistant', 'proposal', $2::jsonb)`, [sourceSession, JSON.stringify([proposal])])

  const share = await createShare(sourceOwner, 'qa-token', {
    mode: 'snapshot',
    source: { kind: 'chat', sessionId: sourceSession },
    recipients: [{ kind: 'user', principal: recipient, role: 'view' }],
    expiry: { expiresInDays: 7 },
    includeToolPayloads: false,
    acknowledgedSources: [],
  })
  if (isRefusal(share)) throw new Error(`snapshot share failed: ${JSON.stringify(share)}`)

  const fork = await forkShare(recipient, 'qa-token', share.token, { copyImage: async () => ({ volumePath: '/unused', contentType: 'image/png' }) })
  if (isRefusal(fork) || !('sessionId' in fork)) throw new Error(`fork failed: ${JSON.stringify(fork)}`)
  const copied = await q(`SELECT blocks FROM chat_messages WHERE session_id = $1 AND role = 'assistant'`, [fork.sessionId])
  assert.ok(copied.some((row) => Array.isArray(row.blocks) && row.blocks.some((block: Record<string, unknown>) => block.proposalId === proposalId)))

  assert.deepEqual(await S.acceptScheduleProposal(recipient, proposalId), { kind: 'not_found' })
  assert.equal((await q(`SELECT count(*)::int n FROM schedules WHERE owner_email = $1`, [recipient]))[0].n, 0)
})

test('proposal accept: a block staged for someone else is not acceptable in my chat; a fork flags it read-only and drops its accepted mark', { skip }, async () => {
  await clean()
  const { createShare, forkShare, isRefusal } = await import('./shares.ts')
  const source = owner('source')
  const recipient = owner('fork')
  // staged for `source` (stagedBy is the source), and already accepted once
  const id = await stageProposal(source, { acceptedScheduleId: '999' })
  // 1) a copy that did not go through the fork (any other copy path): the block names the source, so the recipient's accept is the same 404
  const sid = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'copy', 'm') RETURNING id`, [recipient]))[0].id)
  await q(`INSERT INTO chat_messages (session_id, role, content, blocks) VALUES ($1, 'assistant', 'a', (SELECT blocks FROM chat_messages WHERE blocks @> $2::jsonb LIMIT 1))`, [sid, JSON.stringify([{ proposalId: id }])])
  assert.deepEqual(await S.acceptScheduleProposal(recipient, id), { kind: 'not_found' })
  // 2) the fork: the copied block is flagged readOnly and loses the source's accepted mark
  const srcSession = String((await q(`SELECT session_id FROM chat_messages WHERE blocks @> $1::jsonb ORDER BY id LIMIT 1`, [JSON.stringify([{ proposalId: id }])]))[0].session_id)
  const forkOwner = owner('forker')
  const share = await createShare(source, 'qa-token', { mode: 'snapshot', source: { kind: 'chat', sessionId: srcSession }, recipients: [{ kind: 'user', principal: forkOwner, role: 'view' }], expiry: { expiresInDays: 7 }, includeToolPayloads: false, acknowledgedSources: [] })
  if (isRefusal(share)) throw new Error(`snapshot share failed: ${JSON.stringify(share)}`)
  const fork = await forkShare(forkOwner, 'qa-token', share.token, { copyImage: async () => ({ volumePath: '/unused', contentType: 'image/png' }) })
  if (isRefusal(fork) || !('sessionId' in fork)) throw new Error(`fork failed: ${JSON.stringify(fork)}`)
  const copied = (await q(`SELECT blocks FROM chat_messages WHERE session_id = $1 AND role = 'assistant'`, [fork.sessionId]))[0].blocks[0]
  assert.equal(copied.proposalId, id)
  assert.equal(copied.readOnly, true)
  assert.equal(copied.acceptedScheduleId, undefined)
  assert.deepEqual(await S.acceptScheduleProposal(forkOwner, id), { kind: 'not_found' })
  assert.equal((await q(`SELECT count(*)::int n FROM schedules`))[0].n, 0)
})

test('proposal accept: a read-only fork cannot re-accept the same owner\'s staged proposal', { skip }, async () => {
  await clean()
  const { createShare, forkShare, isRefusal } = await import('./shares.ts')
  const ana = owner('ana')
  const id = await stageProposal(ana)
  const srcSession = String((await q(`SELECT session_id FROM chat_messages WHERE blocks @> $1::jsonb ORDER BY id LIMIT 1`, [JSON.stringify([{ proposalId: id }])]))[0].session_id)
  const first = await S.acceptScheduleProposal(ana, id)
  assert.equal(first.kind, 'created')

  const share = await createShare(ana, 'qa-token', { mode: 'snapshot', source: { kind: 'chat', sessionId: srcSession }, recipients: [{ kind: 'user', principal: owner('bob'), role: 'view' }], expiry: { expiresInDays: 7 }, includeToolPayloads: false, acknowledgedSources: [] })
  if (isRefusal(share)) throw new Error(`snapshot share failed: ${JSON.stringify(share)}`)

  const fork = await forkShare(ana, 'qa-token', share.token, { copyImage: async () => ({ volumePath: '/unused', contentType: 'image/png' }) })
  if (isRefusal(fork) || !('sessionId' in fork)) throw new Error(`owner fork failed: ${JSON.stringify(fork)}`)
  const copied = (await q(`SELECT blocks FROM chat_messages WHERE session_id = $1 AND role = 'assistant'`, [fork.sessionId]))[0].blocks[0]
  assert.equal(copied.readOnly, true)
  assert.equal(copied.acceptedScheduleId, undefined)

  assert.deepEqual(await S.acceptScheduleProposal(ana, id), { kind: 'not_found' })
  assert.equal((await q(`SELECT count(*)::int n FROM schedules WHERE owner_email = $1`, [ana]))[0].n, 1)
})

test('proposal accept: single use (the same schedule comes back), "used" once she deleted it, and it expires after 24 h', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  const id = await stageProposal(ana)
  const first = await S.acceptScheduleProposal(ana, id)
  const again = await S.acceptScheduleProposal(ana, id)
  assert.ok(first.kind === 'created' && again.kind === 'exists' && again.id === first.schedule.id && again.needsActivation === true)
  assert.equal((await q(`SELECT count(*)::int n FROM schedules`))[0].n, 1)
  assert.equal(await S.deleteSchedule(ana, first.schedule.id), true)
  assert.deepEqual(await S.acceptScheduleProposal(ana, id), { kind: 'used' })
  assert.equal((await q(`SELECT count(*)::int n FROM schedules`))[0].n, 0, 'a used proposal never makes a second schedule')
  const old = await stageProposal(ana, {}, 25 * 3600_000)
  assert.deepEqual(await S.acceptScheduleProposal(ana, old), { kind: 'expired' })
})

test('proposal accept: two overlapping accepts of one proposal make exactly ONE schedule', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  const id = await stageProposal(ana)
  const rs = await Promise.all(Array.from({ length: 4 }, () => S.acceptScheduleProposal(ana, id)))
  assert.equal(rs.filter((r) => r.kind === 'created').length, 1)
  assert.equal(rs.filter((r) => r.kind === 'exists').length, 3)
  assert.equal((await q(`SELECT count(*)::int n FROM schedules WHERE owner_email = $1`, [ana]))[0].n, 1)
})

test('proposal accept: the per-user maximum holds under overlapping accepts of DIFFERENT proposals (counted under the owner\'s lock)', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  await envelope({ max: 1 })
  const ids = await Promise.all([stageProposal(ana), stageProposal(ana), stageProposal(ana)])
  const rs = await Promise.all(ids.map((id) => S.acceptScheduleProposal(ana, id)))
  assert.equal(rs.filter((r) => r.kind === 'created').length, 1)
  assert.deepEqual(rs.filter((r) => r.kind !== 'created'), [{ kind: 'refused', code: 'schedule_limit' }, { kind: 'refused', code: 'schedule_limit' }])
  assert.equal((await q(`SELECT count(*)::int n FROM schedules WHERE owner_email = $1`, [ana]))[0].n, 1)
})

test('proposal accept: a refused or tampered record never makes a schedule', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  assert.deepEqual(await S.acceptScheduleProposal(ana, await stageProposal(ana, { refusal: 'schedule_too_frequent', cadence: null })), { kind: 'refused', code: 'schedule_too_frequent' })
  assert.deepEqual(await S.acceptScheduleProposal(ana, await stageProposal(ana, { cadence: { freq: 'secondly' } })), { kind: 'refused', code: 'schedule_too_frequent' })
  assert.deepEqual(await S.acceptScheduleProposal(ana, await stageProposal(ana, { cadence: { ...CAD, tz: 'Mars/Olympus' } })), { kind: 'refused', code: 'timezone_invalid' })
  assert.deepEqual(await (await envelope({ floor: 'daily' }), S.acceptScheduleProposal(ana, await stageProposal(ana, { cadence: { freq: 'hourly', minute: 0, tz: 'UTC' } }))), { kind: 'refused', code: 'schedule_too_frequent' })
  await envelope()
  assert.equal((await q(`SELECT count(*)::int n FROM schedules`))[0].n, 0)
})

test('countSchedules is the owner\'s own', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  await S.createSchedule(ana, { name: 'a', prompt: 'p', cadence: CAD })
  assert.equal(await S.countSchedules(ana), 1)
  assert.equal(await S.countSchedules(owner('bob')), 0)
})

test('AC7 the down migration round-trips: 0054 down drops all five tables and the guard, up restores them; each file runs twice', { skip }, async () => {
  const { migrateDown, migrateUp } = await import('./migrate.ts')
  const { applyAppGrants } = await import('./grants.ts')
  const exists = async () => (await q(`SELECT relname FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace AND relname = ANY($1) ORDER BY 1`, [TABLES])).map((r) => r.relname)
  const guard = async () => (await q(`SELECT 1 FROM pg_proc WHERE proname = 'aisc_schedules_guard' AND pronamespace = 'ai_prism'::regnamespace`)).length
  assert.deepEqual(await exists(), [...TABLES].sort())
  assert.equal(await guard(), 1)
  const down = await migrateDown(raw, { log: grantsLog, to: 53 })
  assert.deepEqual(down.reverted, [60, 59, 58, 57, 56, 55, 54], '0060, 0059, 0058, 0057, 0056 and 0055 sit above 0054 and go first')
  assert.deepEqual(await exists(), [])
  assert.equal(await guard(), 0)
  await migrateUp(raw, { log: grantsLog })
  await applyAppGrants(raw, { role: APP_ROLE, log: grantsLog })
  assert.deepEqual(await exists(), [...TABLES].sort())
  const up = fs.readFileSync(path.join(HERE, '..', 'migrations', '0054_schedules.up.sql'), 'utf8')
  const dn = fs.readFileSync(path.join(HERE, '..', 'migrations', '0054_schedules.down.sql'), 'utf8')
  await raw.query(up)
  await raw.query(up)
  await raw.query(dn)
  await raw.query(dn)
  await raw.query(up)
  assert.deepEqual(await exists(), [...TABLES].sort())
  await applyAppGrants(raw, { role: APP_ROLE, log: grantsLog })
})
