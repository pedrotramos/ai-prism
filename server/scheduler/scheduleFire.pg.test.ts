// The fire claim and the dispatch bookkeeping against a real Postgres as the non-owner app role with FORCE RLS (sched-t3, design-schedules-jobs.md 5.4, 6.3, 14.1).
//
//   AC3  claimFire: started, already (replay), not_found (unknown AND another user's), not_dispatched, gone (expired / failed / late)
//   AC7  failScheduleDispatch with pauseOwner pauses EVERY active schedule of the owner in ONE transaction; another owner is untouched
//   AC8  every new query runs as the app role (the scheduler identity or the owner) under FORCE RLS
//   + the watchdog write is guarded (a fired dispatch is never failed), markDispatching never downgrades a fired one
//
//   node --test server/scheduler/scheduleFire.pg.test.ts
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
const SCRATCH = `sch3_${stamp}`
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
let sched: typeof import('../db/agentScheduler.ts')
let fire: typeof import('../db/scheduleFire.ts')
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
  sched = await import('../db/agentScheduler.ts')
  fire = await import('../db/scheduleFire.ts')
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
const owner = (tag = 'o') => `${tag}-${stamp}-${++seq}@test.invalid`
const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows
const uuid = () => (globalThis.crypto as Crypto).randomUUID()

/** a schedule with its text, plus one run of it in a dispatch. status: of the dispatch; age: how long ago it was dispatched */
async function seedDispatch(o: { owner: string; dispatchStatus?: string; ageMs?: number; runs?: number; runStatus?: string; scheduleStatus?: string; model?: string | null; tools?: string[] }) {
  const id = uuid()
  const age = String(o.ageMs ?? 1000)
  await q(`INSERT INTO schedule_dispatches (id, owner_email, status, claimed_at, dispatched_at) VALUES ($1, $2, $3, now() - ($4 || ' milliseconds')::interval, CASE WHEN $3 = 'claimed' THEN NULL ELSE now() - ($4 || ' milliseconds')::interval END)`, [id, o.owner, o.dispatchStatus ?? 'dispatched', age])
  const runs: { runId: string; scheduleId: string }[] = []
  for (let i = 0; i < (o.runs ?? 1); i++) {
    const st = o.scheduleStatus ?? 'active'
    const s = await q(
      `INSERT INTO schedules (owner_email, cadence, model, tools, status, paused_at, next_run_at) VALUES ($1, '{"freq":"daily","hour":8,"minute":0,"tz":"UTC"}'::jsonb, $2, $3::text[], $4, CASE WHEN $4 = 'active' THEN NULL ELSE now() END, CASE WHEN $4 = 'active' THEN now() + interval '1 day' END) RETURNING id::text`,
      [o.owner, o.model ?? null, o.tools ?? [], st]
    )
    await q(`INSERT INTO schedule_contents (schedule_id, owner_email, name, prompt, language) VALUES ($1, $2, $3, $4, 'pt')`, [s[0].id, o.owner, `nome ${i}`, `prompt ${i}`])
    const r = await q(
      `INSERT INTO schedule_runs (schedule_id, owner_email, dispatch_id, slot_at, status, claimed_at, dispatched_at) VALUES ($1, $2, $3, now() - ($5 || ' milliseconds')::interval, $4, now(), now()) RETURNING id::text`,
      [s[0].id, o.owner, id, o.runStatus ?? (o.dispatchStatus === 'claimed' ? 'claimed' : 'dispatched'), age]
    )
    runs.push({ runId: r[0].id, scheduleId: s[0].id })
  }
  return { id, runs }
}
const WINDOW = 30 * 60_000

test('claimFire: started moves the dispatch to fired and its runs to running, and returns each run with its own text', { skip }, async () => {
  const ana = owner('ana')
  const d = await seedDispatch({ owner: ana, runs: 2, model: 'databricks-claude-sonnet-5-5', tools: ['web_search'] })
  const r = await fire.claimFire(ana, 'tok', d.id, { windowMs: WINDOW })
  assert.equal(r.kind, 'started')
  if (r.kind !== 'started') return
  assert.deepEqual(r.runs.map((x) => x.runId).sort(), d.runs.map((x) => x.runId).sort())
  const first = r.runs.find((x) => x.runId === d.runs[0]!.runId)!
  assert.deepEqual({ name: first.name, prompt: first.prompt, language: first.language, model: first.model, tools: first.tools }, { name: 'nome 0', prompt: 'prompt 0', language: 'pt', model: 'databricks-claude-sonnet-5-5', tools: ['web_search'] })
  assert.equal((await q(`SELECT status, fired_at IS NOT NULL AS f FROM schedule_dispatches WHERE id = $1`, [d.id]))[0].status, 'fired')
  assert.deepEqual((await q(`SELECT DISTINCT status FROM schedule_runs WHERE dispatch_id = $1`, [d.id])).map((x) => x.status), ['running'])
})

test('claimFire is idempotent: the second call is "already" and starts nothing', { skip }, async () => {
  const ana = owner('ana')
  const d = await seedDispatch({ owner: ana })
  assert.equal((await fire.claimFire(ana, 'tok', d.id, { windowMs: WINDOW })).kind, 'started')
  assert.deepEqual(await fire.claimFire(ana, 'tok', d.id, { windowMs: WINDOW }), { kind: 'already' })
})

test('two fires at once: exactly one starts', { skip }, async () => {
  const ana = owner('ana')
  const d = await seedDispatch({ owner: ana, runs: 2 })
  const rs = await Promise.all([fire.claimFire(ana, 'tok', d.id, { windowMs: WINDOW }), fire.claimFire(ana, 'tok', d.id, { windowMs: WINDOW })])
  assert.deepEqual(rs.map((r) => r.kind).sort(), ['already', 'started'])
})

test('another user and an unknown id both get not_found: the existence of a dispatch is never revealed', { skip }, async () => {
  const ana = owner('ana')
  const bob = owner('bob')
  const d = await seedDispatch({ owner: ana })
  assert.deepEqual(await fire.claimFire(bob, 'tok', d.id, { windowMs: WINDOW }), { kind: 'not_found' })
  assert.deepEqual(await fire.claimFire(ana, 'tok', uuid(), { windowMs: WINDOW }), { kind: 'not_found' })
  assert.equal((await q(`SELECT status FROM schedule_dispatches WHERE id = $1`, [d.id]))[0].status, 'dispatched', 'bob changed nothing')
  assert.equal((await q(`SELECT status FROM schedule_runs WHERE dispatch_id = $1`, [d.id]))[0].status, 'dispatched')
})

test('a claimed (not yet dispatched) slot is not_dispatched; failed, expired and late ones are gone', { skip }, async () => {
  const ana = owner('ana')
  assert.deepEqual(await fire.claimFire(ana, 'tok', (await seedDispatch({ owner: ana, dispatchStatus: 'claimed' })).id, { windowMs: WINDOW }), { kind: 'not_dispatched' })
  for (const st of ['failed', 'expired']) assert.deepEqual(await fire.claimFire(ana, 'tok', (await seedDispatch({ owner: ana, dispatchStatus: st, runStatus: 'failed' })).id, { windowMs: WINDOW }), { kind: 'gone' }, st)
  const late = await seedDispatch({ owner: ana, ageMs: WINDOW + 60_000 })
  assert.deepEqual(await fire.claimFire(ana, 'tok', late.id, { windowMs: WINDOW }), { kind: 'gone' })
  assert.equal((await q(`SELECT status FROM schedule_runs WHERE dispatch_id = $1`, [late.id]))[0].status, 'dispatched', 'a late fire starts nothing and leaves the rows to the watchdog')
})

test('a run whose schedule was paused or deleted since the claim is skipped, never run', { skip }, async () => {
  const ana = owner('ana')
  const d = await seedDispatch({ owner: ana, runs: 2 })
  await q(`UPDATE schedules SET status = 'paused_user', paused_at = now(), next_run_at = NULL WHERE id = $1`, [d.runs[0]!.scheduleId])
  const r = await fire.claimFire(ana, 'tok', d.id, { windowMs: WINDOW })
  assert.equal(r.kind, 'started')
  if (r.kind !== 'started') return
  assert.deepEqual(r.runs.map((x) => x.runId), [d.runs[1]!.runId])
  const skipped = (await q(`SELECT status, error_code FROM schedule_runs WHERE id = $1`, [d.runs[0]!.runId]))[0]
  assert.deepEqual({ status: skipped.status, error_code: skipped.error_code }, { status: 'skipped', error_code: 'schedule_paused' })
  // all of them gone: nothing to start
  const e = await seedDispatch({ owner: ana })
  await q(`DELETE FROM schedules WHERE id = $1`, [e.runs[0]!.scheduleId])
  assert.deepEqual(await fire.claimFire(ana, 'tok', e.id, { windowMs: WINDOW }), { kind: 'gone' })
})

const setEnvelope = (on: boolean | null) =>
  on === null
    ? q(`DELETE FROM app_settings WHERE key = 'schedules_enabled'`)
    : q(`INSERT INTO app_settings (key, value) VALUES ('schedules_enabled', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(on)])

test('markDispatching: claimed -> dispatched once, and it never downgrades a fired dispatch; recordJobRun stores the run id', { skip }, async () => {
  await setEnvelope(true)
  const ana = owner('ana')
  const d = await seedDispatch({ owner: ana, dispatchStatus: 'claimed', runs: 2 })
  assert.equal(await sched.markDispatching(d.id, ana), true)
  assert.equal(await sched.markDispatching(d.id, ana), false)
  assert.deepEqual((await q(`SELECT DISTINCT status FROM schedule_runs WHERE dispatch_id = $1`, [d.id])).map((x) => x.status), ['dispatched'])
  await sched.recordJobRun(d.id, ana, 468738846816894)
  assert.equal((await q(`SELECT job_run_id::text AS j FROM schedule_dispatches WHERE id = $1`, [d.id]))[0].j, '468738846816894')
  await fire.claimFire(ana, 'tok', d.id, { windowMs: WINDOW })
  assert.equal(await sched.markDispatching(d.id, ana), false)
  assert.equal((await q(`SELECT status FROM schedule_dispatches WHERE id = $1`, [d.id]))[0].status, 'fired')
})

test('sched-t7: markDispatching is conditional on the PERSISTED envelope switch: off (or no setting) marks nothing, skips the runs as envelope_off and expires the dispatch, counting no failure', { skip }, async () => {
  const ana = owner('ana')
  for (const off of [false, null] as const) {
    await setEnvelope(off)
    const d = await seedDispatch({ owner: ana, dispatchStatus: 'claimed', runs: 2 })
    assert.equal(await sched.markDispatching(d.id, ana), false, `envelope ${off === null ? 'absent' : 'off'}: the caller never calls Jobs`)
    assert.deepEqual((await q(`SELECT DISTINCT status, error_code FROM schedule_runs WHERE dispatch_id = $1`, [d.id])), [{ status: 'skipped', error_code: 'envelope_off' }])
    assert.equal((await q(`SELECT status FROM schedule_dispatches WHERE id = $1`, [d.id]))[0].status, 'expired')
    assert.equal((await q(`SELECT max(consecutive_failures)::int AS n FROM schedules WHERE owner_email = $1`, [ana]))[0].n, 0, 'a skip is not a failure')
  }
  await setEnvelope(true)
  const ok = await seedDispatch({ owner: ana, dispatchStatus: 'claimed', runs: 1 })
  assert.equal(await sched.markDispatching(ok.id, ana), true, 'on: unchanged')
  // an already-dispatched dispatch is not skipped by an off that comes later: it is the accepted "already dispatched" case
  await setEnvelope(false)
  assert.equal(await sched.markDispatching(ok.id, ana), false)
  assert.deepEqual((await q(`SELECT DISTINCT status FROM schedule_runs WHERE dispatch_id = $1`, [ok.id])).map((x) => x.status), ['dispatched'])
  await setEnvelope(true)
})

test('owner_inactive: every active schedule of the owner is paused_system in ONE transaction; another owner is untouched', { skip }, async () => {
  const ana = owner('ana')
  const bob = owner('bob')
  const d = await seedDispatch({ owner: ana, runs: 2 })
  const extra = await seedDispatch({ owner: ana, dispatchStatus: 'failed', runStatus: 'failed' }) // a third schedule of Ana's, not in this dispatch
  const other = await seedDispatch({ owner: bob })
  const before = (await q(`SELECT txid_current() AS t`))[0].t
  assert.equal(await sched.failScheduleDispatch(d.id, ana, 'owner_inactive', { pauseOwner: true }), true)
  const ana_s = await q(`SELECT status, disabled_reason, next_run_at FROM schedules WHERE owner_email = $1`, [ana])
  assert.equal(ana_s.length, 3)
  for (const s of ana_s) assert.deepEqual({ status: s.status, reason: s.disabled_reason, next: s.next_run_at }, { status: 'paused_system', reason: 'owner_inactive', next: null })
  assert.deepEqual((await q(`SELECT status FROM schedules WHERE owner_email = $1`, [bob])).map((x) => x.status), ['active'])
  assert.equal((await q(`SELECT status FROM schedule_dispatches WHERE id = $1`, [other.id]))[0].status, 'dispatched')
  assert.deepEqual((await q(`SELECT DISTINCT status || ':' || error_code AS s FROM schedule_runs WHERE dispatch_id = $1`, [d.id])).map((x) => x.s), ['failed:owner_inactive'])
  assert.equal((await q(`SELECT status FROM schedule_dispatches WHERE id = $1`, [d.id]))[0].status, 'failed')
  void before
  void extra
  // one transaction: every paused row shares the xmin of the writer
  const xs = await q(`SELECT DISTINCT xmin::text AS x FROM schedules WHERE owner_email = $1`, [ana])
  assert.equal(xs.length, 1, 'all three schedules were updated by one transaction')
})

test('a transient failure fails the runs and counts them, but pauses nothing', { skip }, async () => {
  const ana = owner('ana')
  const d = await seedDispatch({ owner: ana })
  assert.equal(await sched.failScheduleDispatch(d.id, ana, 'rate_limited', { pauseOwner: false }), true)
  const s = (await q(`SELECT status, consecutive_failures FROM schedules WHERE owner_email = $1`, [ana]))[0]
  assert.equal(s.status, 'active')
  assert.equal(s.consecutive_failures, 1)
})

test('the watchdog write is guarded: a dispatch that fired is never failed; one that did not fire fails once', { skip }, async () => {
  const ana = owner('ana')
  const fired = await seedDispatch({ owner: ana })
  await fire.claimFire(ana, 'tok', fired.id, { windowMs: WINDOW })
  assert.equal(await sched.failScheduleDispatch(fired.id, ana, 'bridge_run_failed', { onlyUnfired: true }), false)
  assert.equal((await q(`SELECT status FROM schedule_dispatches WHERE id = $1`, [fired.id]))[0].status, 'fired')
  assert.equal((await q(`SELECT status FROM schedule_runs WHERE dispatch_id = $1`, [fired.id]))[0].status, 'running')
  const lost = await seedDispatch({ owner: ana })
  assert.equal(await sched.failScheduleDispatch(lost.id, ana, 'bridge_run_failed', { onlyUnfired: true }), true)
  assert.equal(await sched.failScheduleDispatch(lost.id, ana, 'bridge_run_failed', { onlyUnfired: true }), false)
  assert.deepEqual((await q(`SELECT status, error_code FROM schedule_runs WHERE dispatch_id = $1`, [lost.id])).map((x) => `${x.status}:${x.error_code}`), ['failed:bridge_run_failed'])
})

test('a late fire after the watchdog failed the dispatch is gone (410), not started', { skip }, async () => {
  const ana = owner('ana')
  const d = await seedDispatch({ owner: ana })
  await sched.failScheduleDispatch(d.id, ana, 'bridge_run_failed', { onlyUnfired: true })
  assert.deepEqual(await fire.claimFire(ana, 'tok', d.id, { windowMs: WINDOW }), { kind: 'gone' })
})

// ---- sched-g-t4: the in-process fire of the offline grant (fromClaimed) -----------------------------------------------------------------------------------
test('claimFire fromClaimed: a CLAIMED dispatch fires in one transaction (claimed -> fired, runs claimed -> running) and returns each run with its text', { skip }, async () => {
  const ana = owner('ana')
  const d = await seedDispatch({ owner: ana, dispatchStatus: 'claimed', runs: 2, model: 'databricks-claude-sonnet-5-5', tools: ['web_search'] })
  const r = await fire.claimFire(ana, 'tok', d.id, { windowMs: WINDOW, fromClaimed: true })
  assert.equal(r.kind, 'started')
  if (r.kind !== 'started') return
  assert.deepEqual(r.runs.map((x) => x.runId).sort(), d.runs.map((x) => x.runId).sort())
  assert.equal(r.runs[0]!.prompt.startsWith('prompt '), true)
  assert.equal((await q(`SELECT status FROM schedule_dispatches WHERE id = $1`, [d.id]))[0].status, 'fired')
  assert.deepEqual((await q(`SELECT DISTINCT status FROM schedule_runs WHERE dispatch_id = $1`, [d.id])).map((x) => x.status), ['running'])
  assert.deepEqual(await fire.claimFire(ana, 'tok', d.id, { windowMs: WINDOW, fromClaimed: true }), { kind: 'already' })
})

test('claimFire fromClaimed: another owner and an unknown id get not_found; a failed or expired dispatch is gone; a dispatched one is NOT taken by this path', { skip }, async () => {
  const ana = owner('ana')
  const bob = owner('bob')
  const d = await seedDispatch({ owner: ana, dispatchStatus: 'claimed' })
  assert.deepEqual(await fire.claimFire(bob, 'tok', d.id, { windowMs: WINDOW, fromClaimed: true }), { kind: 'not_found' })
  assert.deepEqual(await fire.claimFire(ana, 'tok', uuid(), { windowMs: WINDOW, fromClaimed: true }), { kind: 'not_found' })
  for (const st of ['failed', 'expired']) assert.deepEqual(await fire.claimFire(ana, 'tok', (await seedDispatch({ owner: ana, dispatchStatus: st, runStatus: 'failed' })).id, { windowMs: WINDOW, fromClaimed: true }), { kind: 'gone' }, st)
  assert.equal((await q(`SELECT status FROM schedule_dispatches WHERE id = $1`, [d.id]))[0].status, 'claimed', 'nothing of ana\'s was touched by bob')
})

test('claimFire fromClaimed: a run whose schedule was paused since the claim is skipped, never run; the bridge path still refuses a claimed dispatch', { skip }, async () => {
  const ana = owner('ana')
  const d = await seedDispatch({ owner: ana, dispatchStatus: 'claimed', runs: 2 })
  await q(`UPDATE schedules SET status = 'paused_user', paused_at = now(), next_run_at = NULL WHERE id = $1`, [d.runs[0]!.scheduleId])
  const r = await fire.claimFire(ana, 'tok', d.id, { windowMs: WINDOW, fromClaimed: true })
  assert.equal(r.kind, 'started')
  if (r.kind !== 'started') return
  assert.deepEqual(r.runs.map((x) => x.runId), [d.runs[1]!.runId])
  assert.equal((await q(`SELECT status FROM schedule_runs WHERE id = $1`, [d.runs[0]!.runId]))[0].status, 'skipped')
  const c = await seedDispatch({ owner: ana, dispatchStatus: 'claimed' })
  assert.deepEqual(await fire.claimFire(ana, 'tok', c.id, { windowMs: WINDOW }), { kind: 'not_dispatched' })
})

test('queueManualRun { requireBridge: false } (the offline grant): "Executar agora" needs no bridge; the default still refuses with not_activated', { skip }, async () => {
  const ana = owner('ana')
  await setEnvelope(true)
  const s = await q(
    `INSERT INTO schedules (owner_email, cadence, status, next_run_at) VALUES ($1, '{"freq":"daily","hour":8,"minute":0,"tz":"UTC"}'::jsonb, 'active', now() + interval '1 day') RETURNING id::text`,
    [ana]
  )
  await q(`INSERT INTO schedule_contents (schedule_id, owner_email, name, prompt, language) VALUES ($1, $2, 'n', 'p', 'pt')`, [s[0].id, ana])
  assert.deepEqual(await sched.queueManualRun(ana, s[0].id), { kind: 'not_activated' })
  const r = await sched.queueManualRun(ana, s[0].id, { requireBridge: false })
  assert.equal(r.kind, 'queued')
  if (r.kind !== 'queued') return
  assert.equal(r.dispatch.bridgeJobId, null)
  assert.equal(r.dispatch.runs.length, 1)
  // and the grant's fire claim takes it from claimed
  assert.equal((await fire.claimFire(ana, 'tok', r.dispatch.dispatchId, { windowMs: WINDOW, fromClaimed: true })).kind, 'started')
})

test('listKeepAliveOwners: the owners with an ACTIVE schedule, each once, as the scheduler identity (a paused or deleted one is not asked); it reads no grant', { skip }, async () => {
  const a = owner('ka-a')
  const b = owner('ka-b')
  const c = owner('ka-c')
  for (const [o, st] of [[a, 'active'], [a, 'active'], [b, 'paused_user'], [c, 'paused_system']] as const) {
    await q(`INSERT INTO schedules (owner_email, cadence, status, paused_at, next_run_at) VALUES ($1, '{"freq":"daily","hour":8,"minute":0,"tz":"UTC"}'::jsonb, $2, CASE WHEN $2 = 'active' THEN NULL ELSE now() END, CASE WHEN $2 = 'active' THEN now() + interval '1 day' END)`, [o, st])
  }
  const got = await sched.listKeepAliveOwners(10_000)
  assert.equal(got.filter((x: string) => x === a).length, 1)
  assert.ok(!got.includes(b) && !got.includes(c))
  assert.ok((await sched.listKeepAliveOwners(1)).length <= 1, 'bounded')
})

test('skipClaimedDispatches with a code: the runs are skipped with THAT code, counted as no failure, and no schedule of the owner is paused', { skip }, async () => {
  const ana = owner('ana')
  const d = await seedDispatch({ owner: ana, dispatchStatus: 'claimed', runs: 2 })
  assert.equal(await sched.skipClaimedDispatches([d.id], 'oauth_not_configured'), 2)
  assert.deepEqual(await q(`SELECT DISTINCT status, error_code FROM schedule_runs WHERE dispatch_id = $1`, [d.id]), [{ status: 'skipped', error_code: 'oauth_not_configured' }])
  assert.deepEqual((await q(`SELECT DISTINCT status FROM schedules WHERE owner_email = $1`, [ana])).map((x) => x.status), ['active'])
  assert.equal((await q(`SELECT max(consecutive_failures)::int AS n FROM schedules WHERE owner_email = $1`, [ana]))[0].n, 0)
  assert.equal(await sched.skipClaimedDispatches([d.id], 'Bad Code!'), 0)
})

test('listKeepAliveOwners pages with a cursor: owner 501 is reached on a later page, and the page after the last one is empty (the engine then wraps)', { skip }, async () => {
  const owners = Array.from({ length: 501 }, (_, i) => `qa-keepalive-${String(i).padStart(3, '0')}-${stamp}@test.invalid`)
  await q(
    `INSERT INTO schedules (owner_email, cadence, status, next_run_at)
     SELECT owner_email, '{"freq":"daily","hour":8,"minute":0,"tz":"UTC"}'::jsonb, 'active', now() + interval '1 day'
       FROM unnest($1::text[]) AS owner_email`,
    [owners]
  )
  const mine = (xs: string[]) => xs.filter((x) => x.startsWith('qa-keepalive-') && x.endsWith(`-${stamp}@test.invalid`))
  const seen = new Set<string>()
  let after: string | null = null
  for (let pass = 0; pass < 10_000; pass++) {
    const page: string[] = await sched.listKeepAliveOwners(50, after)
    if (!page.length) break
    for (const o of mine(page)) seen.add(o)
    after = page[page.length - 1]!
  }
  assert.equal(seen.size, 501, 'every owner is visited, including the 501st')
  assert.deepEqual(await sched.listKeepAliveOwners(50, 'zzzz-after-everything'), [])
})

test('readEnvelopePersisted: the DB-backed switch, read as the scheduler identity: true only for an explicit true; off, absent and a non-boolean are false', { skip }, async () => {
  await setEnvelope(true)
  assert.equal(await sched.readEnvelopePersisted(), true)
  await setEnvelope(false)
  assert.equal(await sched.readEnvelopePersisted(), false)
  await setEnvelope(null)
  assert.equal(await sched.readEnvelopePersisted(), false, 'absent = off, as the claim reads it')
  await q(`INSERT INTO app_settings (key, value) VALUES ('schedules_enabled', '"true"'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`)
  assert.equal(await sched.readEnvelopePersisted(), false, 'the string "true" is not true')
  await setEnvelope(true)
})
