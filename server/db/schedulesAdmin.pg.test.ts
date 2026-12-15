// The admin side of scheduled tasks against a real Postgres as the non-owner app role with FORCE RLS (sched-t7, design-schedules-jobs.md §5.5, design-runner.md D.5).
//
//   AC1 the admin list carries EXACTLY the allowlisted keys (plus bridgeState), never content, handles or the owner's chat ids
//   AC2 an admin pause makes the owner's pause/resume throw admin_paused; the admin's resume clears it
//   AC4 every audit row (settings, pause, resume, owner pause) is free of content: no prompt, no name, no reason text
//   AC5 admin queries run as the app role under FORCE: the admin identity still cannot read schedule_contents
//   + the envelope (cost per run, max per user, hourly floor) is stored, validated, audited and enforced when a schedule is created
//
//   PGPORT=<port> node --test server/db/schedulesAdmin.pg.test.ts   (no local Postgres with pgvector -> skipped)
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
const SCRATCH = `sch7_${stamp}`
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
let A: typeof import('./schedulesAdmin.ts')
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
  A = await import('./schedulesAdmin.ts')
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

let seq = 0
const email = (tag: string) => `${tag}-${stamp}-${++seq}@test.invalid`
const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows
const ADMIN = email('adm')
const HOURLY = { freq: 'hourly' as const, minute: 0, tz: 'UTC' }
const DAILY = { freq: 'daily' as const, minute: 0, hour: 8, tz: 'America/Sao_Paulo' }
const SECRET_NAME = 'Resumo salarios do Joao'
const SECRET_PROMPT = 'list every salary above 50k for the finance team'
const REASON = 'the reason text an admin typed, 38 chars long'

async function reset() {
  for (const t of ['schedule_runs', 'schedule_dispatches', 'schedule_bridges', 'schedules']) await q(`DELETE FROM ${t}`)
  await q(`DELETE FROM app_settings WHERE key LIKE 'schedules_%'`)
  await q(`DELETE FROM admin_audit`)
  await q(`DELETE FROM app_admins WHERE principal = $1`, [ADMIN])
}
// the admin is an admin for withTx's {admin: true}: the route proves it with requireAdmin, the data function opens the flag
const adm = (fn: (e: string, t: null) => Promise<any>) => fn(ADMIN, null)

async function mk(owner: string, cadence: any = DAILY) {
  return S.createSchedule(owner, { name: SECRET_NAME, prompt: SECRET_PROMPT, cadence, language: 'pt', tools: ['web_search', 'genie_one'], model: 'm-1' })
}

// The binding D.5 key set (design-runner.md D.5, the "admin sees" table), copied from the spec and NOT from the implementation. The allowed set is derived:
// minus `identityMode` (design-schedules-jobs.md 5.3 dropped the identity mode), plus `bridgeState` and `bridgeCode` (5.5).
const D5 = [
  'id', 'ownerEmail', 'frequency', 'cadenceLabel', 'status', 'pausedBy', 'pausedReason', 'pausedAt', 'disabledReason', 'identityMode', 'toolNames', 'model', 'createdAt', 'nextRunAt',
  'lastRunAt', 'lastRunStatus', 'lastErrorCode', 'runCount', 'avgCostUsd', 'totalCostUsd', 'consecutiveFailures', 'ownerLastAccessedAt',
]
const ALLOWED = [...D5.filter((k) => k !== 'identityMode'), 'bridgeState', 'bridgeCode'].sort()

test('AC1 the admin list: exactly the allowlisted keys, bridgeState from the bridge row, no content anywhere in the payload', { skip }, async () => {
  await reset()
  const ana = email('ana')
  const s = await mk(ana)
  await q(`INSERT INTO schedule_bridges (owner_email, job_id, state, code) VALUES ($1, 4242, 'broken', 'bridge_missing')`, [ana])
  const page = await adm((e, t) => A.listSchedulesForAdmin(e, t, {}))
  assert.equal(page.items.length, 1)
  const row = page.items[0]
  assert.deepEqual(Object.keys(row).sort(), ALLOWED)
  assert.deepEqual(Object.keys(row).sort(), [...A.ADMIN_SCHEDULE_KEYS].sort(), 'the exported allowlist is the one asserted')
  assert.equal(row.id, s.id)
  assert.equal(row.ownerEmail, ana)
  assert.equal(row.bridgeState, 'broken')
  assert.equal(row.bridgeCode, 'bridge_missing')
  assert.deepEqual(row.toolNames, ['web_search', 'genie_one'])
  assert.equal(row.cadenceLabel, 'daily · America/Sao_Paulo')
  const text = JSON.stringify(page)
  for (const leak of [SECRET_NAME, SECRET_PROMPT, '4242', 'prompt', 'session', 'turn_run', 'job_id', 'jobId']) assert.ok(!text.includes(leak), `the list never carries ${leak}`)
  assert.equal(page.nextCursor, null)
})

test('AC1 lastErrorCode is the last finished run\'s error CODE (never text); a newer success clears it; no run is null', async () => {
  await reset()
  const ana = email('ana')
  const s = await mk(ana)
  const lastOf = async () => (await adm((e, t) => A.listSchedulesForAdmin(e, t, {}))).items.find((r: any) => r.id === s.id).lastErrorCode
  assert.equal(await lastOf(), null)
  const run = (status: string, code: string | null, ago: string) =>
    q(`INSERT INTO schedule_runs (schedule_id, owner_email, slot_at, status, error_code, claimed_at, finished_at) VALUES ($1::bigint, $2, now() - $3::interval, $4, $5, now() - $3::interval, now() - $3::interval)`, [s.id, ana, ago, status, code])
  await run('failed', 'gateway_error', '3 hours')
  assert.equal(await lastOf(), 'gateway_error')
  await run('failed', 'dispatch_timeout', '2 hours')
  assert.equal(await lastOf(), 'dispatch_timeout', 'the latest run wins')
  await run('succeeded', null, '1 hour')
  assert.equal(await lastOf(), null, 'a newer success clears it')
  assert.ok(!JSON.stringify(await adm((e, t) => A.listSchedulesForAdmin(e, t, {}))).includes('schedule_runs'))
})

test('AC1 an owner with no bridge row reads bridgeState none; filters and paging work', { skip }, async () => {
  await reset()
  const a = email('a')
  const b = email('b')
  const sa1 = await mk(a)
  await mk(a)
  const sb = await mk(b)
  const all = await adm((e, t) => A.listSchedulesForAdmin(e, t, {}))
  assert.equal(all.items.length, 3)
  assert.ok(all.items.every((r: any) => r.bridgeState === 'none' && r.bridgeCode === null))
  const ownerOnly = await adm((e, t) => A.listSchedulesForAdmin(e, t, { owner: b }))
  assert.deepEqual(ownerOnly.items.map((r: any) => r.id), [sb.id])
  const p1 = await adm((e, t) => A.listSchedulesForAdmin(e, t, { limit: 2 }))
  assert.equal(p1.items.length, 2)
  assert.ok(p1.nextCursor)
  const p2 = await adm((e, t) => A.listSchedulesForAdmin(e, t, { limit: 2, cursor: p1.nextCursor }))
  assert.equal(p2.items.length, 1)
  assert.equal(p2.items[0].id, sa1.id)
  await assert.rejects(adm((e, t) => A.listSchedulesForAdmin(e, t, { status: 'nonsense' as any })), /bad_status/)
})

test('AC2 an admin pause: the owner gets admin_paused on pause and resume, the admin resume clears it and recomputes the slot', { skip }, async () => {
  await reset()
  const ana = email('ana')
  const s = await mk(ana)
  assert.equal(await adm((e, t) => A.pauseScheduleAsAdmin(e, t, s.id, REASON)), 'paused')
  const row = (await q(`SELECT status, paused_reason, next_run_at FROM schedules WHERE id = $1::bigint`, [s.id]))[0]
  assert.equal(row.status, 'paused_admin')
  assert.equal(row.paused_reason, REASON)
  assert.equal(row.next_run_at, null)
  await assert.rejects(S.setSchedulePaused(ana, s.id, false), (e: any) => e.code === 'admin_paused')
  await assert.rejects(S.setSchedulePaused(ana, s.id, true), (e: any) => e.code === 'admin_paused')
  assert.equal(await adm((e, t) => A.pauseScheduleAsAdmin(e, t, s.id, REASON)), 'not_active', 'pausing an already paused schedule is a no-op')
  assert.equal(await adm((e, t) => A.resumeScheduleAsAdmin(e, t, s.id)), 'resumed')
  const back = (await q(`SELECT status, paused_reason, paused_at, next_run_at FROM schedules WHERE id = $1::bigint`, [s.id]))[0]
  assert.equal(back.status, 'active')
  assert.equal(back.paused_reason, null)
  assert.equal(back.paused_at, null)
  assert.ok(back.next_run_at > new Date())
  assert.equal(await S.setSchedulePaused(ana, s.id, true), true, 'the owner is in control again')
  assert.equal(await adm((e, t) => A.resumeScheduleAsAdmin(e, t, s.id)), 'not_paused', 'the admin resumes only an admin pause')
  assert.equal(await adm((e, t) => A.pauseScheduleAsAdmin(e, t, '999999', REASON)), 'not_found')
  assert.equal(await adm((e, t) => A.pauseScheduleAsAdmin(e, t, 'abc', REASON)), 'not_found')
})

test('AC2 pausing one owner pauses her active schedules only; resuming the owner resumes the admin-paused ones', { skip }, async () => {
  await reset()
  const ana = email('ana')
  const bob = email('bob')
  const a1 = await mk(ana)
  const a2 = await mk(ana)
  const b1 = await mk(bob)
  await S.setSchedulePaused(ana, a2.id, true) // paused by her: not the admin's to touch
  assert.equal(await adm((e, t) => A.pauseOwnerAsAdmin(e, t, ana, REASON)), 1)
  const st = async (id: string) => (await q(`SELECT status FROM schedules WHERE id = $1::bigint`, [id]))[0].status
  assert.equal(await st(a1.id), 'paused_admin')
  assert.equal(await st(a2.id), 'paused_user')
  assert.equal(await st(b1.id), 'active')
  assert.equal(await adm((e, t) => A.resumeOwnerAsAdmin(e, t, ana)), 1)
  assert.equal(await st(a1.id), 'active')
  assert.equal(await st(a2.id), 'paused_user')
})

test('AC4 the audit rows carry no content: no prompt, no name, no reason text, no e-mail', { skip }, async () => {
  await reset()
  const ana = email('ana')
  const s = await mk(ana)
  await adm((e, t) => A.pauseScheduleAsAdmin(e, t, s.id, REASON))
  await adm((e, t) => A.resumeScheduleAsAdmin(e, t, s.id))
  await adm((e, t) => A.pauseOwnerAsAdmin(e, t, ana, REASON))
  await adm((e, t) => A.resumeOwnerAsAdmin(e, t, ana))
  await adm((e, t) => A.writeScheduleEnvelope(e, t, { enabled: true, maxRunCostUsd: 2, maxPerUser: 5, minFrequency: 'daily' }))
  const audit = await q(`SELECT actor_hash, action, target, details FROM admin_audit ORDER BY id`)
  assert.deepEqual(audit.map((r: any) => r.action), ['schedule.pause', 'schedule.resume', 'schedule.pause_owner', 'schedule.resume_owner', 'schedules.settings'])
  const text = JSON.stringify(audit)
  for (const leak of [SECRET_NAME, SECRET_PROMPT, REASON, ana, ADMIN]) assert.ok(!text.includes(leak), `an audit row never carries ${leak}`)
  assert.deepEqual(audit[0].details, { id: s.id, reasonLength: REASON.length })
  assert.equal(audit[0].target, `schedule:${s.id}`)
  assert.deepEqual(audit[1].details, { id: s.id })
  assert.deepEqual(audit[4].details, { enabled: true, maxRunCostUsd: 2, maxPerUser: 5, minFrequency: 'daily' })
})

test('AC5 as the app role under FORCE, the admin identity reads the schedule metadata and still never schedule_contents', { skip }, async () => {
  await reset()
  const ana = email('ana')
  await mk(ana)
  const page = await adm((e, t) => A.listSchedulesForAdmin(e, t, {}))
  assert.equal(page.items.length, 1, 'the admin list works with the app role')
  const probe = new pg.Client(conn(SCRATCH, APP_ROLE))
  await probe.connect()
  try {
    await probe.query('BEGIN')
    await probe.query(`SET LOCAL search_path TO ai_prism, public`)
    await probe.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'on', true)`, [ADMIN])
    assert.equal((await probe.query(`SELECT count(*)::int AS n FROM schedule_contents`)).rows[0].n, 0)
    assert.equal((await probe.query(`SELECT count(*)::int AS n FROM schedule_bridges`)).rows[0].n, 0, 'nor the bridge rows: bridgeState comes through the scheduler read of state + code only')
    await probe.query('ROLLBACK')
  } finally {
    await probe.end()
  }
})

test('the envelope: defaults, a partial write, validation before any write, ONE audit row per write', { skip }, async () => {
  await reset()
  assert.deepEqual(await adm((e, t) => A.readScheduleEnvelope(e, t)), { enabled: false, maxRunCostUsd: 1, maxPerUser: 10, minFrequency: 'hourly' })
  await adm((e, t) => A.writeScheduleEnvelope(e, t, { enabled: true }))
  await adm((e, t) => A.writeScheduleEnvelope(e, t, { maxPerUser: 3, minFrequency: 'weekly' }))
  assert.deepEqual(await adm((e, t) => A.readScheduleEnvelope(e, t)), { enabled: true, maxRunCostUsd: 1, maxPerUser: 3, minFrequency: 'weekly' })
  for (const bad of [{ maxRunCostUsd: 0 }, { maxRunCostUsd: 999 }, { maxPerUser: 0 }, { maxPerUser: 1.5 }, { maxPerUser: 51 }, { minFrequency: 'minutely' }, { enabled: 'yes' }, {}, { other: 1 }]) {
    await assert.rejects(adm((e, t) => A.writeScheduleEnvelope(e, t, bad as any)), /invalid_setting/, JSON.stringify(bad))
  }
  assert.equal((await q(`SELECT count(*)::int AS n FROM admin_audit WHERE action = 'schedules.settings'`))[0].n, 2)
})

test('the envelope is enforced at creation: max per user and the frequency floor (hourly is the shortest there is)', { skip }, async () => {
  await reset()
  await adm((e, t) => A.writeScheduleEnvelope(e, t, { maxPerUser: 2, minFrequency: 'daily' }))
  const ana = email('ana')
  await assert.rejects(mk(ana, HOURLY), (e: any) => e.code === 'frequency_below_floor')
  await mk(ana, DAILY)
  await mk(ana, { freq: 'weekly', minute: 0, hour: 8, weekday: 1, tz: 'UTC' })
  await assert.rejects(mk(ana, DAILY), (e: any) => e.code === 'schedules_limit')
  await mk(email('bob'), DAILY) // her limit is hers
  // weekdays counts as daily; the floor never forbids a longer interval
  await adm((e, t) => A.writeScheduleEnvelope(e, t, { maxPerUser: 5, minFrequency: 'weekly' }))
  await assert.rejects(mk(email('c'), { freq: 'weekdays', minute: 0, hour: 8, tz: 'UTC' }), (e: any) => e.code === 'frequency_below_floor')
  await mk(email('d'), { freq: 'monthly', minute: 0, hour: 8, monthday: 1, tz: 'UTC' })
})

test('the per-user schedule cap is atomic when two creates race', { skip }, async () => {
  await reset()
  await adm((e, t) => A.writeScheduleEnvelope(e, t, { maxPerUser: 1 }))
  const owner = email('racing-owner')
  const results = await Promise.allSettled([mk(owner, DAILY), mk(owner, DAILY)])
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
  assert.equal((await q(`SELECT count(*)::int AS n FROM schedules WHERE owner_email = $1`, [owner]))[0].n, 1)
})

test('a replica with a stale enabled cache cannot claim after another replica turns the envelope off', { skip }, async () => {
  await reset()
  await adm((e, t) => A.writeScheduleEnvelope(e, t, { enabled: true }))
  const owner = email('stale-replica')
  const schedule = await mk(owner, HOURLY)
  await q(`UPDATE schedules SET next_run_at = now() - interval '1 second' WHERE id = $1::bigint`, [schedule.id])
  await q(`INSERT INTO schedule_bridges (owner_email, job_id, state) VALUES ($1, 4242, 'active')`, [owner])
  const { loadScheduleState, claimScheduleDispatches } = await import('./agentScheduler.ts')
  const cached = await loadScheduleState()
  assert.equal(cached.enabled, true)
  await q(`UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'schedules_enabled'`)
  const result = await claimScheduleDispatches({
    instanceId: 'qa-stale-replica',
    limit: 50,
    graceMs: 60 * 60_000,
    staleMs: 30 * 60_000,
    now: new Date(),
    next: S.nextSlot,
    failureThreshold: 3,
  })
  assert.equal(result.dispatches.length, 0)
})

test('the claim with the envelope off: nothing is claimed, due slots stay put, the answer says enabled=false; on again, the slot is claimed', { skip }, async () => {
  await reset()
  const owner = email('off-claim')
  const schedule = await mk(owner, HOURLY)
  await q(`UPDATE schedules SET next_run_at = now() - interval '1 second' WHERE id = $1::bigint`, [schedule.id])
  await q(`INSERT INTO schedule_bridges (owner_email, job_id, state) VALUES ($1, 4242, 'active')`, [owner])
  const { claimScheduleDispatches } = await import('./agentScheduler.ts')
  const claim = () => claimScheduleDispatches({ instanceId: 'qa-off', limit: 50, graceMs: 60 * 60_000, staleMs: 30 * 60_000, now: new Date(), next: S.nextSlot, failureThreshold: 3 })
  const off = await claim() // no setting at all = off
  assert.deepEqual([off.dispatches.length, off.enabled], [0, false])
  assert.equal((await q(`SELECT count(*)::int AS n FROM schedule_runs`))[0].n, 0)
  assert.ok((await q(`SELECT next_run_at < now() AS past FROM schedules WHERE id = $1::bigint`, [schedule.id]))[0].past, 'the due slot was not advanced')
  await adm((e, t) => A.writeScheduleEnvelope(e, t, { enabled: true }))
  const on = await claim()
  assert.deepEqual([on.dispatches.length, on.enabled], [1, true])
})

test('releasing claimed dispatches: the runs are skipped (envelope_off), the dispatch expires, nothing counts as a failure', { skip }, async () => {
  await reset()
  await adm((e, t) => A.writeScheduleEnvelope(e, t, { enabled: true }))
  const owner = email('release')
  const schedule = await mk(owner, HOURLY)
  await q(`UPDATE schedules SET next_run_at = now() - interval '1 second' WHERE id = $1::bigint`, [schedule.id])
  await q(`INSERT INTO schedule_bridges (owner_email, job_id, state) VALUES ($1, 4242, 'active')`, [owner])
  const { claimScheduleDispatches, skipClaimedDispatches } = await import('./agentScheduler.ts')
  const got = await claimScheduleDispatches({ instanceId: 'qa-release', limit: 50, graceMs: 60 * 60_000, staleMs: 30 * 60_000, now: new Date(), next: S.nextSlot, failureThreshold: 3 })
  assert.equal(got.dispatches.length, 1)
  assert.equal(await skipClaimedDispatches(got.dispatches.map((d: any) => d.dispatchId)), 1)
  const run = (await q(`SELECT status, error_code FROM schedule_runs WHERE schedule_id = $1::bigint`, [schedule.id]))[0]
  assert.deepEqual(run, { status: 'skipped', error_code: 'envelope_off' })
  assert.equal((await q(`SELECT status FROM schedule_dispatches WHERE id = $1::uuid`, [got.dispatches[0]!.dispatchId]))[0].status, 'expired')
  const sch = (await q(`SELECT status, consecutive_failures FROM schedules WHERE id = $1::bigint`, [schedule.id]))[0]
  assert.deepEqual(sch, { status: 'active', consecutive_failures: 0 })
  assert.equal(await skipClaimedDispatches(got.dispatches.map((d: any) => d.dispatchId)), 0, 'a second release changes nothing')
})

test('an envelope-off commit while a claim is committing cannot produce a dispatch', { skip }, async () => {
  await reset()
  await adm((e, t) => A.writeScheduleEnvelope(e, t, { enabled: true }))
  const owner = email('off-commit-race')
  const schedule = await mk(owner, HOURLY)
  await q(`UPDATE schedules SET next_run_at = now() - interval '1 second' WHERE id = $1::bigint`, [schedule.id])
  await q(`INSERT INTO schedule_bridges (owner_email, job_id, state) VALUES ($1, 4242, 'active')`, [owner])
  await q(`CREATE FUNCTION qa_hold_schedule_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(61371, 219); RETURN NEW; END $$`)
  await q(`CREATE TRIGGER qa_hold_schedule_dispatch BEFORE INSERT ON schedule_dispatches FOR EACH ROW EXECUTE FUNCTION qa_hold_schedule_dispatch()`)
  const locker = new pg.Client(conn(SCRATCH, SUPERUSER))
  await locker.connect()
  await locker.query(`SELECT pg_advisory_lock(61371, 219)`)
  let claim: Promise<any> | null = null
  try {
    const { claimScheduleDispatches } = await import('./agentScheduler.ts')
    claim = claimScheduleDispatches({ instanceId: 'qa-off-commit-race', limit: 50, graceMs: 60 * 60_000, staleMs: 30 * 60_000, now: new Date(), next: S.nextSlot, failureThreshold: 3 })
    const deadline = Date.now() + 3000
    let blocked = false
    while (Date.now() < deadline) {
      const waiting = await q(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory' AND query ILIKE '%INSERT INTO schedule_dispatches%' LIMIT 1`
      )
      if (waiting.length) {
        blocked = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(blocked, 'the claim reached the dispatch insert while holding its transaction')
    // the admin's off write (the application's only writer of the switch) while the claim sits at its dispatch insert: it must WAIT for the claim to commit,
    // so no dispatch can appear after the off commit. What the claim had already claimed is the accepted "already dispatched" case.
    let offCommitted = false
    const off = adm((e, t) => A.writeScheduleEnvelope(e, t, { enabled: false })).then(() => void (offCommitted = true))
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(offCommitted, false, 'the off write waits for the claim in flight')
    await locker.query(`SELECT pg_advisory_unlock(61371, 219)`)
    const result = await claim
    await off
    assert.deepEqual([result.dispatches.length, result.enabled], [1, true], 'claimed before the off commit')
    // every claim after the off commit sees off: no new dispatch
    const after = await claimScheduleDispatches({ instanceId: 'qa-after-off', limit: 50, graceMs: 60 * 60_000, staleMs: 30 * 60_000, now: new Date(), next: S.nextSlot, failureThreshold: 3 })
    assert.deepEqual([after.dispatches.length, after.enabled], [0, false])
    assert.equal((await q(`SELECT count(*)::int AS n FROM schedule_dispatches`))[0].n, 1)
  } finally {
    await locker.query(`SELECT pg_advisory_unlock(61371, 219)`).catch(() => {})
    if (claim) await claim.catch(() => {})
    await q(`DROP TRIGGER IF EXISTS qa_hold_schedule_dispatch ON schedule_dispatches`).catch(() => {})
    await q(`DROP FUNCTION IF EXISTS qa_hold_schedule_dispatch()`).catch(() => {})
    await locker.end()
  }
})
