// "Meus agendamentos" against a real Postgres as the non-owner app role with FORCE RLS (sched-t5, design-schedules-jobs.md 14.3 T5):
//   owner-only list / edit / pause / resume / delete / history / unread, a second user sees nothing and gets "not found" on another's ids,
//   admin_paused (edit and resume refuse), the 48-fires-per-24-h cap on an edit, "Executar agora" (one pending run per schedule: run_pending).
//   node --test server/db/schedulesOwner.pg.test.ts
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
  await q(`DELETE FROM schedules`)
}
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

// the admin's pause is the admin's act: the guard trigger refuses it from anyone else, even the superuser
const adminPause = (id: string) => rows({ email: 'admin@test.invalid', admin: true }, `UPDATE schedules SET status = 'paused_admin', paused_at = now(), next_run_at = NULL WHERE id = $1::bigint`, [id])
const HOURLY = { freq: 'hourly' as const, minute: 0, tz: 'UTC' }
const DAILY = { freq: 'daily' as const, hour: 8, minute: 0, tz: 'UTC' }

async function make(email: string, over: { name?: string; cadence?: unknown } = {}) {
  return S.createSchedule(email, { name: over.name ?? 'Resumo diário', prompt: 'Resuma as vendas de ontem', cadence: (over.cadence ?? DAILY) as never, language: 'pt' })
}
const envelopeOn = () => q(`INSERT INTO app_settings (key, value) VALUES ('schedules_enabled', 'true'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`)
const addRun = async (id: string, email: string, o: { status?: string; session?: boolean; opened?: boolean } = {}) => {
  let sid: string | null = null
  if (o.session) sid = (await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'Execução', 'm') RETURNING id::text`, [email]))[0].id
  const r = await q(
    `INSERT INTO schedule_runs (schedule_id, owner_email, slot_at, status, session_id, finished_at, opened_at) VALUES ($1::bigint, $2, now() - ($3 || ' minutes')::interval, $4, $5::bigint, now(), CASE WHEN $6::boolean THEN now() END) RETURNING id::text`,
    [id, email, String(++seq), o.status ?? 'succeeded', sid, o.opened === true]
  )
  return { runId: r[0].id as string, sessionId: sid }
}

test('list: the owner\'s schedules with their text; a second user sees nothing', { skip }, async () => {
  await clean()
  const a = owner('a')
  const b = owner('b')
  const s = await make(a, { name: 'Vendas' })
  const mine = await S.listScheduleViews(a)
  assert.deepEqual(mine.map((x) => [x.id, x.name, x.prompt, x.status]), [[s.id, 'Vendas', 'Resuma as vendas de ontem', 'active']])
  assert.ok(mine[0]!.nextRunAt)
  assert.deepEqual(await S.listScheduleViews(b), [])
})

test('IDOR: another user gets null/false on every id operation and changes nothing', { skip }, async () => {
  await clean()
  const a = owner('a')
  const b = owner('b')
  const s = await make(a)
  const { sessionId } = await addRun(s.id, a, { session: true })
  assert.equal(await S.updateSchedule(b, s.id, { prompt: 'hijack' }), null)
  assert.equal(await S.setSchedulePaused(b, s.id, true), false)
  assert.equal(await S.deleteSchedule(b, s.id), false)
  assert.equal(await S.listScheduleRuns(b, s.id), null)
  assert.equal(await S.markRunOpened(b, sessionId!), 0)
  assert.deepEqual(await S.unreadRunSessions(b), [])
  const r = await q(`SELECT s.status, k.prompt, r.opened_at FROM schedules s JOIN schedule_contents k ON k.schedule_id = s.id JOIN schedule_runs r ON r.schedule_id = s.id WHERE s.id = $1`, [s.id])
  assert.deepEqual([r[0].status, r[0].prompt, r[0].opened_at], ['active', 'Resuma as vendas de ontem', null])
  assert.equal(sched && (await sched.queueManualRun(b, s.id)).kind, 'not_found')
  // the sanctioned ids are not ids at all
  assert.equal(await S.updateSchedule(a, "1; DROP TABLE schedules", { prompt: 'x' }), null)
})

test('edit: prompt, name and cadence; a new cadence recomputes the slot of an active schedule and leaves a paused one unscheduled', { skip }, async () => {
  await clean()
  const a = owner('a')
  const s = await make(a)
  const before = (await q(`SELECT next_run_at FROM schedules WHERE id = $1`, [s.id]))[0].next_run_at as Date
  const v = await S.updateSchedule(a, s.id, { prompt: 'Outro texto', name: 'Novo nome', cadence: { freq: 'hourly', minute: 15, tz: 'UTC' } as never })
  assert.equal(v!.prompt, 'Outro texto')
  assert.equal(v!.name, 'Novo nome')
  assert.equal(v!.cadence.freq, 'hourly')
  const after = (await q(`SELECT next_run_at FROM schedules WHERE id = $1`, [s.id]))[0].next_run_at as Date
  assert.notEqual(+after, +before)
  assert.ok(+after - Date.now() <= 3_700_000 && +after > Date.now())
  await S.setSchedulePaused(a, s.id, true)
  await S.updateSchedule(a, s.id, { cadence: { freq: 'daily', hour: 9, minute: 0, tz: 'UTC' } as never })
  assert.equal((await q(`SELECT next_run_at FROM schedules WHERE id = $1`, [s.id]))[0].next_run_at, null)
})

test('edit validates: sub-hour or unknown cadences, empty or long text', { skip }, async () => {
  await clean()
  const a = owner('a')
  const s = await make(a)
  const code = async (p: object) => ((await S.updateSchedule(a, s.id, p as never).catch((e) => e)) as { code?: string }).code
  assert.equal(await code({ cadence: { freq: 'minutely', minute: 0, tz: 'UTC' } }), 'frequency_too_high')
  assert.equal(await code({ cadence: { freq: 'hourly', minute: 0, tz: 'Mars/Base' } }), 'timezone_invalid')
  assert.equal(await code({ name: '' }), 'name_invalid')
  assert.equal(await code({ prompt: 'x'.repeat(4001) }), 'prompt_invalid')
  assert.equal(await code({}), 'schedule_invalid')
})

const codeOf = async (p: Promise<unknown>) => ((await p.then(() => ({}), (e) => e)) as { code?: string }).code
const setFloor = (v: string) => q(`INSERT INTO app_settings (key, value) VALUES ('schedules_min_frequency', to_jsonb($1::text)) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [v])

test('no total per-user cap (design 14.6): three hourly schedules are allowed, on create, edit and resume', { skip }, async () => {
  await clean()
  const a = owner('a')
  const h1 = await make(a, { cadence: HOURLY })
  const h2 = await make(a, { cadence: HOURLY })
  const h3 = await make(a, { cadence: HOURLY })
  const d = await make(a)
  assert.equal((await S.updateSchedule(a, d.id, { cadence: HOURLY as never }))!.cadence.freq, 'hourly')
  await S.setSchedulePaused(a, h1.id, true)
  assert.equal(await S.setSchedulePaused(a, h1.id, false), true)
  assert.equal((await q(`SELECT count(*)::int AS n FROM schedules WHERE owner_email = $1 AND status = 'active' AND cadence ->> 'freq' = 'hourly'`, [a]))[0].n, 4)
  void [h2, h3]
})

test('concurrent edits and resumes of hourly schedules all succeed: the per-owner lock serializes them but nothing is capped', { skip }, async () => {
  await clean()
  const a = owner('a')
  const ids = [(await make(a)).id, (await make(a)).id, (await make(a)).id]
  const r = await Promise.allSettled(ids.map((id) => S.updateSchedule(a, id, { cadence: HOURLY as never })))
  assert.deepEqual(r.map((x) => x.status), ['fulfilled', 'fulfilled', 'fulfilled'])
  await Promise.all(ids.map((id) => S.setSchedulePaused(a, id, true)))
  const r2 = await Promise.allSettled(ids.map((id) => S.setSchedulePaused(a, id, false)))
  assert.deepEqual(r2.map((x) => x.status), ['fulfilled', 'fulfilled', 'fulfilled'])
})

test('frequency_too_high: an every-30-minutes cadence and a cron at :00 and :30 are refused on create and on edit', { skip }, async () => {
  await clean()
  const a = owner('a')
  const s = await make(a)
  const every30 = { freq: 'every_30_minutes', minute: 0, tz: 'UTC' }
  const cron = { cron: '0,30 * * * *' }
  for (const bad of [every30, cron]) {
    assert.equal(await codeOf(make(a, { cadence: bad })), 'frequency_too_high', JSON.stringify(bad))
    assert.equal(await codeOf(S.updateSchedule(a, s.id, { cadence: bad as never })), 'frequency_too_high', JSON.stringify(bad))
  }
  assert.equal((await q(`SELECT cadence ->> 'freq' AS f FROM schedules WHERE id = $1`, [s.id]))[0].f, 'daily')
  assert.equal((await q(`SELECT count(*)::int AS n FROM schedules WHERE owner_email = $1`, [a]))[0].n, 1)
})

test('the admin floor only raises the minimum: with a daily floor, hourly is refused on create and on edit; daily is fine', { skip }, async () => {
  await clean()
  const a = owner('a')
  await setFloor('daily')
  try {
    const s = await make(a)
    assert.equal(await codeOf(S.updateSchedule(a, s.id, { cadence: HOURLY as never })), 'frequency_below_floor')
    assert.equal(await codeOf(make(a, { cadence: HOURLY })), 'frequency_below_floor')
    assert.equal((await S.updateSchedule(a, s.id, { cadence: { freq: 'daily', hour: 9, minute: 0, tz: 'UTC' } as never }))!.cadence.hour, 9)
  } finally {
    await q(`DELETE FROM app_settings WHERE key = 'schedules_min_frequency'`)
  }
})

test('resuming an existing hourly schedule honors a newly raised admin floor', { skip }, async () => {
  await clean()
  const a = owner('a')
  const s = await make(a, { cadence: HOURLY })
  await S.setSchedulePaused(a, s.id, true)
  await setFloor('daily')
  try {
    assert.equal(await codeOf(S.setSchedulePaused(a, s.id, false)), 'frequency_below_floor')
    assert.equal((await q(`SELECT status FROM schedules WHERE id = $1::bigint`, [s.id]))[0].status, 'paused_user')
  } finally {
    await q(`DELETE FROM app_settings WHERE key = 'schedules_min_frequency'`)
  }
})

test('run-now does not dispatch while the global schedules envelope is off', { skip }, async () => {
  await clean()
  const a = owner('a')
  const s = await make(a)
  await q(`INSERT INTO app_settings (key, value) VALUES ('schedules_enabled', 'false'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`)
  try {
    assert.equal((await sched.loadScheduleState()).enabled, false)
    const result = await sched.queueManualRun(a, s.id)
    assert.notEqual(result.kind, 'queued', 'global stop must reject manual dispatches too')
    assert.equal((await q(`SELECT count(*)::int AS n FROM schedule_runs WHERE schedule_id = $1`, [s.id]))[0].n, 0)
  } finally {
    await q(`DELETE FROM app_settings WHERE key = 'schedules_enabled'`)
  }
})

test('deleting a schedule invalidates its lone claimed dispatch before Jobs can be called', { skip }, async () => {
  await clean()
  const a = owner('a')
  const s = await make(a)
  await envelopeOn()
  const queued = await sched.queueManualRun(a, s.id)
  assert.equal(queued.kind, 'queued')
  if (queued.kind !== 'queued') return
  assert.equal(await S.deleteSchedule(a, s.id), true)
  assert.equal((await q(`SELECT status FROM schedule_dispatches WHERE id = $1`, [queued.dispatch.dispatchId]))[0].status, 'expired', 'deleted schedule leaves no live dispatch to fire')
})

test('resuming an already-active schedule is a no-op: it does not recompute next_run_at (a duplicate Resume cannot move the slot)', { skip }, async () => {
  await clean()
  const a = owner('a')
  const s = await make(a)
  const slot = '2031-01-02T03:04:05.000Z'
  await q(`UPDATE schedules SET next_run_at = $2::timestamptz WHERE id = $1::bigint`, [s.id, slot])
  const before = (await q(`SELECT next_run_at, updated_at FROM schedules WHERE id = $1::bigint`, [s.id]))[0]
  assert.equal(await S.setSchedulePaused(a, s.id, false), true, 'the answer is still "yours"')
  const after = (await q(`SELECT status, next_run_at, updated_at FROM schedules WHERE id = $1::bigint`, [s.id]))[0]
  assert.equal(after.status, 'active')
  assert.equal(new Date(after.next_run_at).toISOString(), slot, 'the slot is untouched')
  assert.equal(new Date(after.updated_at).getTime(), new Date(before.updated_at).getTime(), 'no write at all')
  assert.equal(await S.setSchedulePaused(a, '999999999', false), false, 'not hers / not there is still false')
})

test('pause and resume; delete removes the content and the runs; admin_paused refuses edit, pause and resume but not delete', { skip }, async () => {
  await clean()
  const a = owner('a')
  const s = await make(a)
  assert.equal(await S.setSchedulePaused(a, s.id, true), true)
  assert.equal((await S.listScheduleViews(a))[0]!.status, 'paused_user')
  assert.equal(await S.setSchedulePaused(a, s.id, false), true)
  assert.equal((await S.listScheduleViews(a))[0]!.status, 'active')
  await adminPause(s.id)
  const code = async (p: Promise<unknown>) => ((await p.catch((e) => e)) as { code?: string }).code
  assert.equal(await code(S.setSchedulePaused(a, s.id, false)), 'admin_paused')
  assert.equal(await code(S.setSchedulePaused(a, s.id, true)), 'admin_paused')
  assert.equal(await code(S.updateSchedule(a, s.id, { prompt: 'x' })), 'admin_paused')
  assert.equal((await S.listScheduleViews(a))[0]!.status, 'paused_admin')
  await addRun(s.id, a)
  assert.equal(await S.deleteSchedule(a, s.id), true)
  assert.deepEqual([(await q(`SELECT 1 FROM schedule_contents WHERE schedule_id = $1`, [s.id])).length, (await q(`SELECT 1 FROM schedule_runs WHERE schedule_id = $1`, [s.id])).length], [0, 0])
})

test('history pages: limit/offset slice the newest-first list and total counts every run', { skip }, async () => {
  await clean()
  const a = owner('a')
  const s = await make(a)
  const ids: string[] = []
  for (let i = 0; i < 12; i++) ids.push((await addRun(s.id, a, { status: 'skipped' })).runId)
  const p1 = (await S.listScheduleRuns(a, s.id, { limit: 10, offset: 0 }))!
  const p2 = (await S.listScheduleRuns(a, s.id, { limit: 10, offset: 10 }))!
  assert.deepEqual([p1.total, p1.runs.length, p2.total, p2.runs.length], [12, 10, 12, 2])
  assert.equal(new Set([...p1.runs, ...p2.runs].map((x) => x.id)).size, 12)
  assert.equal((await S.listScheduleRuns(a, s.id, { limit: 10, offset: 50 }))!.runs.length, 0)
})

test('history and the unread flag: runs newest first with their chat; opening the chat clears the dot, once', { skip }, async () => {
  await clean()
  const a = owner('a')
  const s = await make(a)
  const r1 = await addRun(s.id, a, { session: true })
  const r2 = await addRun(s.id, a, { session: true, opened: true })
  const r3 = await addRun(s.id, a, { status: 'skipped' })
  const runs = (await S.listScheduleRuns(a, s.id))!.runs
  assert.deepEqual(runs.map((x) => [x.id, x.unread]), [[r1.runId, true], [r2.runId, false], [r3.runId, false]])
  assert.equal(runs[0]!.sessionId, r1.sessionId)
  assert.equal((await S.listScheduleViews(a))[0]!.unread, 1)
  assert.deepEqual(await S.unreadRunSessions(a), [r1.sessionId])
  assert.equal(await S.markRunOpened(a, r1.sessionId!), 1)
  assert.equal(await S.markRunOpened(a, r1.sessionId!), 0)
  assert.deepEqual(await S.unreadRunSessions(a), [])
  assert.equal((await S.listScheduleViews(a))[0]!.unread, 0)
})

test('"Executar agora": queues one manual run + dispatch for the owner; a second one while it is pending is run_pending; admin_paused is told apart', { skip }, async () => {
  await clean()
  const a = owner('a')
  const s = await make(a)
  await envelopeOn()
  const first = await sched.queueManualRun(a, s.id)
  assert.equal(first.kind, 'queued')
  if (first.kind !== 'queued') return
  assert.equal(first.dispatch.ownerEmail, a)
  assert.equal(first.dispatch.runs.length, 1)
  const row = (await q(`SELECT trigger, status FROM schedule_runs WHERE id = $1`, [first.dispatch.runs[0]!.runId]))[0]
  assert.deepEqual([row.trigger, row.status], ['manual', 'claimed'])
  assert.equal((await sched.queueManualRun(a, s.id)).kind, 'run_pending')
  assert.equal((await q(`SELECT 1 FROM schedule_runs WHERE schedule_id = $1`, [s.id])).length, 1)
  // the same manual run, concurrently: exactly one wins
  const t = await make(a)
  const both = await Promise.all([sched.queueManualRun(a, t.id), sched.queueManualRun(a, t.id)])
  assert.deepEqual(both.map((x) => x.kind).sort(), ['queued', 'run_pending'])
  await adminPause(t.id)
  await q(`UPDATE schedule_runs SET status = 'failed' WHERE schedule_id = $1`, [t.id])
  assert.equal((await sched.queueManualRun(a, t.id)).kind, 'admin_paused')
})

test('the list and the content stay owner-only for an admin and for the scheduler identity (the new reads add no policy)', { skip }, async () => {
  await clean()
  const a = owner('a')
  const s = await make(a)
  assert.deepEqual(await rows({ email: owner('adm'), admin: true }, `SELECT 1 FROM schedule_contents WHERE schedule_id = $1`, [s.id]), [])
  assert.deepEqual(await rows({ scheduler: true }, `SELECT 1 FROM schedule_contents WHERE schedule_id = $1`, [s.id]), [])
})

test('list: the last finished run\'s error code and chat come with the schedule, for the owner only, in the same query (no N+1)', { skip }, async () => {
  await clean()
  const a = owner('a')
  const b = owner('b')
  const s1 = await make(a, { name: 'Falha' })
  const s2 = await make(a, { name: 'Sucesso' })
  const s3 = await make(a, { name: 'Nunca' })
  const bs = await make(b, { name: 'Do outro' })
  // s1: an older success with a chat, then the latest run FAILED with a code and a chat; s2: success only; another user's failed run must never show up
  await addRun(s1.id, a, { session: true })
  const failed = await addRun(s1.id, a, { status: 'failed', session: true })
  await q(`UPDATE schedule_runs SET error_code = 'cost_cap', slot_at = now() WHERE id = $1::uuid`, [failed.runId])
  const ok = await addRun(s2.id, a, { session: true })
  await addRun(bs.id, b, { status: 'failed' })
  const views = await S.listScheduleViews(a)
  const by = Object.fromEntries(views.map((v) => [v.name, v]))
  assert.equal(by['Falha']!.lastRunErrorCode, 'cost_cap')
  assert.equal(by['Falha']!.lastRunSessionId, failed.sessionId)
  assert.equal(by['Sucesso']!.lastRunErrorCode, null)
  assert.equal(by['Sucesso']!.lastRunSessionId, ok.sessionId)
  assert.equal(by['Nunca']!.lastRunErrorCode, null)
  assert.equal(by['Nunca']!.lastRunSessionId, null)
  assert.equal(views.length, 3)
  assert.equal(s3.id, by['Nunca']!.id)
  const mine = await S.listScheduleViews(b)
  assert.equal(mine[0]!.lastRunErrorCode, null, 'the other user sees only their own runs')
  assert.equal(mine[0]!.lastRunSessionId, null)
  assert.equal(mine.length, 1)
})

test('a schedule card/history never exposes another user\'s chat id', { skip }, async () => {
  await clean()
  const a = owner('a')
  const b = owner('b')
  const schedule = await make(a)
  const foreign = (await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'Other user', 'm') RETURNING id::text`, [b]))[0].id
  await q(`INSERT INTO schedule_runs (schedule_id, owner_email, slot_at, status, session_id, finished_at) VALUES ($1::bigint, $2, now(), 'failed', $3::bigint, now())`, [schedule.id, a, foreign])
  await q(`UPDATE schedules SET last_run_at = now(), last_run_status = 'failed' WHERE id = $1::bigint`, [schedule.id])
  const view = (await S.listScheduleViews(a))[0]!
  const runs = (await S.listScheduleRuns(a, schedule.id))?.runs
  assert.deepEqual({ card: view.lastRunSessionId, history: runs?.[0]?.sessionId }, { card: null, history: null })
})

test('a run pointing at another user\'s chat: the unread list, the unread count and the history never reveal or count it', { skip }, async () => {
  await clean()
  const a = owner('a')
  const b = owner('b')
  const schedule = await make(a)
  const mine = await addRun(schedule.id, a, { session: true })
  const foreign = (await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'Other user', 'm') RETURNING id::text`, [b]))[0].id
  await q(`INSERT INTO schedule_runs (schedule_id, owner_email, slot_at, status, session_id, finished_at) VALUES ($1::bigint, $2, now() + interval '1 hour', 'succeeded', $3::bigint, now())`, [schedule.id, a, foreign])
  assert.deepEqual(await S.unreadRunSessions(a), [mine.sessionId], 'only the owner\'s own chat is listed as unread')
  assert.equal((await S.listScheduleViews(a))[0]!.unread, 1, 'and the count agrees with the list')
  const runs = (await S.listScheduleRuns(a, schedule.id))!.runs
  assert.deepEqual(runs.map((r) => r.sessionId).sort(), [mine.sessionId, null].sort(), 'the history returns no foreign chat id')
  assert.equal(runs.filter((r) => r.unread).length, 1, 'and does not flag the foreign pointer as unread')
})
