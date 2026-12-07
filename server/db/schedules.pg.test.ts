// Schedule tables and engine (v2-scope runner-t4, design-runner.md §4.3, D.5, D.6, D60.4) against a real Postgres, as the app role with RLS on.
//
//   S1 admin: schedules metadata yes, schedule_contents 0 rows        S2 schedules has no name/prompt/language column
//   S3 the scheduler identity reads 0 rows of schedule_contents        S4 the scheduler cannot run a data schedule, nor set run_as = user_obo
//   S5 B cannot move A's awaiting run                                  S6 an admin update of schedule_contents hits 0 rows
//   D61: NO schedule run uses the app's service principal. Every due slot (data or not) becomes ONE awaiting_user run (default resolver: unsupported), with no
//   turn_runs row and nothing to execute; it starts only as `user_obo`, by its owner, in her own transaction (the catch-up); user_offline is always rejected.
//   claims: two claimers x 50 schedules, one slot each; the global cap counts schedule runs too; earliestNextRunAt covers both tables.
//
// db.ts connects as ai_prism_app (scripts/ci/pg-roles.sql): no SUPERUSER, no BYPASSRLS. Same harness as server/agentScheduler.pg.test.ts, on a scratch database.
//
//   PGPORT=<port> node --test server/db/schedules.pg.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { approvalHash } from '../agents/definition.ts'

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
const SCRATCH = `rt4_${stamp}`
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
let sched: typeof import('../db/agentScheduler.ts')
let schedDb: typeof import('./schedules.ts')
let nextOccurrence: typeof import('../agents/schedule.ts').nextOccurrence
let jitter: typeof import('../scheduler/jitter.ts')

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
  await migrateUp(raw, { log: { log() {}, warn() {} } })
  await applyAppGrants(raw, { role: APP_ROLE, log: { log() {}, warn() {} } })
  env.PGDATABASE = SCRATCH
  env.PGUSER = APP_ROLE
  sched = await import('./agentScheduler.ts')
  schedDb = await import('./schedules.ts')
  nextOccurrence = (await import('../agents/schedule.ts')).nextOccurrence
  jitter = await import('../scheduler/jitter.ts')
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
const HOUR = 3600_000
const CADENCE = { freq: 'hourly', minute: 0, tz: 'UTC' }
let seq = 0
const owner = () => `rt4-${stamp}-${++seq}@test.invalid`
const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows

// a schedule due `dueInMs` from the database's now() (negative = already due), with its contents; fixtures go past RLS as the superuser
async function seedSchedule(o: { owner?: string; dueInMs?: number; tools?: string[]; needs?: boolean; status?: string; name?: string; prompt?: string } = {}): Promise<{ id: string; owner: string }> {
  const email = o.owner ?? owner()
  const r = await raw.query(
    `INSERT INTO schedules (owner_email, cadence, tools, needs_user_identity, status, next_run_at)
     VALUES ($1, $2::jsonb, $3::text[], $4, $5, now() + ($6 || ' milliseconds')::interval) RETURNING id::text`,
    [email, JSON.stringify(CADENCE), o.tools ?? [], o.needs ?? false, o.status ?? 'active', String(o.dueInMs ?? -MIN)]
  )
  await raw.query(`INSERT INTO schedule_contents (schedule_id, owner_email, name, prompt, language) VALUES ($1, $2, $3, $4, 'pt')`, [r.rows[0].id, email, o.name ?? `sched-${seq}`, o.prompt ?? 'resuma as noticias'])
  return { id: r.rows[0].id, owner: email }
}
const asNobody = () => q(`SELECT set_config('app.is_admin', 'off', false)`) // the agent fixtures raise the admin flag on this session
const cleanSchedules = async () => {
  await q(`DELETE FROM schedules`)
  await q(`DELETE FROM agents`)
}
const runsOf = (id: string) => q(`SELECT * FROM schedule_runs WHERE schedule_id = $1 ORDER BY id`, [id])
const CLAIM = { instanceId: 'inst-A', limit: 100, globalCap: 1000, leaseMs: 120_000, graceMs: 60 * MIN, now: null as Date | null }
const claim = (o: Record<string, unknown> = {}) => sched.claimRuns({ ...CLAIM, next: nextOccurrence, sources: { agents: true, schedules: true }, ...o } as never)

// a transaction as the app role with the given settings (what withTx sets), for the RLS checks
async function asApp<T>(settings: Record<string, string>, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client(conn(SCRATCH, APP_ROLE))
  await c.connect()
  try {
    await c.query(`SET search_path TO ai_prism, public`)
    await c.query('BEGIN')
    for (const [k, v] of Object.entries(settings)) await c.query(`SELECT set_config($1, $2, true)`, [k, v])
    try {
      const r = await fn(c)
      await c.query('COMMIT')
      return r
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {})
      throw e
    }
  } finally {
    await c.end().catch(() => {})
  }
}
const SCHEDULER = { 'app.user_email': '', 'app.scheduler': 'on' }
const USER = (email: string) => ({ 'app.user_email': email, 'app.is_admin': 'off' })
const ADMIN = (email: string) => ({ 'app.user_email': email, 'app.is_admin': 'on' })

test('0041 up twice changes nothing, 14 aisc_ policies (the 13 + contents), ENABLE + FORCE; down round-trips', { skip }, async () => {
  const sql = (n: string) => fs.readFileSync(path.join(HERE, '..', 'migrations', n), 'utf8')
  const state = async () =>
    (
      await q(
        `SELECT k.relname, k.relrowsecurity AS rls, k.relforcerowsecurity AS forced, p.polname FROM pg_class k LEFT JOIN pg_policy p ON p.polrelid = k.oid
          WHERE k.relnamespace = 'ai_prism'::regnamespace AND (k.relname IN ('schedules', 'schedule_contents', 'schedule_runs') OR p.polname = 'aisc_sched_audit') ORDER BY 1, 4`
      )
    ).map((r) => [r.relname, r.polname, r.rls, r.forced])
  const first = await state()
  assert.equal((await q(`SELECT count(*)::int n FROM pg_policy WHERE polname LIKE 'aisc\\_%'`))[0].n, 14)
  for (const t of ['schedules', 'schedule_contents', 'schedule_runs']) assert.ok(first.some((r) => r[0] === t && r[2] === true && r[3] === true), `${t}: ENABLE + FORCE`)
  await raw.query(sql('0041_schedules.up.sql'))
  assert.deepEqual(await state(), first, 'a second apply changes nothing')
  await raw.query(sql('0041_schedules.down.sql'))
  assert.deepEqual(await state(), [], 'down drops the tables and the audit policy')
  await raw.query(sql('0041_schedules.down.sql')) // idempotent
  await raw.query(sql('0041_schedules.up.sql'))
  assert.deepEqual(await state(), first)
})

test('S2: schedules has no name, prompt or language column; they live in schedule_contents', { skip }, async () => {
  const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name = 'schedules'`)).map((r) => r.column_name)
  for (const c of ['name', 'prompt', 'language']) assert.ok(!cols.includes(c), `schedules has no ${c}`)
  const contents = (await q(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name = 'schedule_contents'`)).map((r) => r.column_name)
  for (const c of ['name', 'prompt', 'language']) assert.ok(contents.includes(c), `schedule_contents has ${c}`)
})

test('S1/S3/S6: an admin and the scheduler read the metadata but 0 rows of contents; an admin update of contents hits 0 rows', { skip }, async () => {
  await cleanSchedules()
  const a = await seedSchedule({ name: 'CANARY-7f3e', prompt: 'CANARY-7f3e prompt' })
  const admin = `admin-${stamp}@test.invalid`
  // the owner reads her own contents (otherwise the negatives prove nothing)
  assert.equal((await asApp(USER(a.owner), (c) => c.query(`SELECT name FROM schedule_contents WHERE schedule_id = $1`, [a.id]))).rows[0].name, 'CANARY-7f3e')
  // S1
  const meta = await asApp(ADMIN(admin), (c) => c.query(`SELECT id::text, owner_email, frequency FROM schedules WHERE id = $1`, [a.id]))
  assert.deepEqual(meta.rows, [{ id: a.id, owner_email: a.owner, frequency: 'hourly' }])
  assert.equal((await asApp(ADMIN(admin), (c) => c.query(`SELECT * FROM schedule_contents`))).rowCount, 0, 'S1: the admin reads no contents')
  // S3
  assert.equal((await asApp(SCHEDULER, (c) => c.query(`SELECT * FROM schedule_contents`))).rowCount, 0, 'S3: the scheduler reads no contents')
  assert.equal((await asApp(SCHEDULER, (c) => c.query(`SELECT id FROM schedules WHERE id = $1`, [a.id]))).rowCount, 1, 'but it reads the schedule')
  // S6
  assert.equal((await asApp(ADMIN(admin), (c) => c.query(`UPDATE schedule_contents SET name = 'x' WHERE schedule_id = $1`, [a.id]))).rowCount, 0)
  assert.equal((await q(`SELECT name FROM schedule_contents WHERE schedule_id = $1`, [a.id]))[0].name, 'CANARY-7f3e')
  // another user sees nothing of A's either
  assert.equal((await asApp(USER(owner()), (c) => c.query(`SELECT * FROM schedules`))).rowCount, 0)
})

test('guard: the scheduler changes bookkeeping only; an owner cannot lift an admin pause; an admin changes the pause switch only', { skip }, async () => {
  await cleanSchedules()
  const a = await seedSchedule()
  const admin = `admin-${stamp}@test.invalid`
  await assert.rejects(asApp(SCHEDULER, (c) => c.query(`UPDATE schedules SET cadence = '{"freq":"daily","minute":0,"hour":1,"tz":"UTC"}' WHERE id = $1`, [a.id])), /scheduler may change run bookkeeping only/)
  await assert.rejects(asApp(SCHEDULER, (c) => c.query(`UPDATE schedules SET needs_user_identity = true WHERE id = $1`, [a.id])), /bookkeeping only/)
  await asApp(SCHEDULER, (c) => c.query(`UPDATE schedules SET run_count = run_count + 1, last_run_status = 'succeeded' WHERE id = $1`, [a.id]))
  await assert.rejects(asApp(SCHEDULER, (c) => c.query(`UPDATE schedules SET status = 'paused', paused_by = 'owner', paused_at = now() WHERE id = $1`, [a.id])), /bookkeeping only|only disable/)
  // an admin pauses (and cannot touch anything else)
  await assert.rejects(asApp(ADMIN(admin), (c) => c.query(`UPDATE schedules SET tools = '{web_search}' WHERE id = $1`, [a.id])), /pause or resume only/)
  await asApp(ADMIN(admin), (c) => c.query(`UPDATE schedules SET status = 'paused', paused_by = 'admin', paused_reason = 'custo', paused_at = now() WHERE id = $1`, [a.id]))
  // the owner cannot resume, nor clear the reason
  await assert.rejects(asApp(USER(a.owner), (c) => c.query(`UPDATE schedules SET status = 'active', paused_by = NULL, paused_reason = NULL, paused_at = NULL WHERE id = $1`, [a.id])), /lifted by an admin/)
  assert.equal((await q(`SELECT status FROM schedules WHERE id = $1`, [a.id]))[0].status, 'paused')
  // an admin resumes an admin pause; but not an owner's pause
  await asApp(ADMIN(admin), (c) => c.query(`UPDATE schedules SET status = 'active', paused_by = NULL, paused_reason = NULL, paused_at = NULL WHERE id = $1`, [a.id]))
  await asApp(USER(a.owner), (c) => c.query(`UPDATE schedules SET status = 'paused', paused_by = 'owner', paused_at = now() WHERE id = $1`, [a.id]))
  await assert.rejects(asApp(ADMIN(admin), (c) => c.query(`UPDATE schedules SET status = 'active', paused_by = NULL, paused_at = NULL WHERE id = $1`, [a.id])), /resumes an admin pause/)
  // an owner cannot forge an admin pause
  await asApp(USER(a.owner), (c) => c.query(`UPDATE schedules SET status = 'active', paused_by = NULL, paused_at = NULL WHERE id = $1`, [a.id]))
  await assert.rejects(asApp(USER(a.owner), (c) => c.query(`UPDATE schedules SET status = 'paused', paused_by = 'admin', paused_at = now() WHERE id = $1`, [a.id])), /only an admin pauses as admin/)
})

test('jitter: deterministic per schedule id, 0..90 s, and it moves the slot', { skip }, () => {
  assert.equal(jitter.scheduleJitterMs('42'), jitter.scheduleJitterMs('42'))
  const all = Array.from({ length: 200 }, (_, i) => jitter.scheduleJitterMs(String(i + 1)))
  for (const j of all) assert.ok(Number.isInteger(j) && j >= 0 && j < 90_000, `in range (${j})`)
  assert.ok(new Set(all).size > 100, 'spread over the window, not a constant')
})

// the catch-up of D61 in miniature: the owner starts her awaiting run in her own transaction (server/db/schedules.ts startAwaitingRun)
const startRun = async (s: { id: string; owner: string }, o: { instance?: string; leaseMs?: number; now?: Date } = {}) => {
  const run = (await q(`SELECT id::text FROM schedule_runs WHERE schedule_id = $1 AND status = 'awaiting_user' ORDER BY id DESC LIMIT 1`, [s.id]))[0]
  assert.ok(run, 'an awaiting run to start')
  return schedDb.startAwaitingRun(s.owner, 'owner-token', run.id, o.instance ?? 'inst-A', o.leaseMs ?? 120_000, { now: o.now })
}
const due = async (s: { id: string }) => q(`UPDATE schedules SET next_run_at = now() - interval '1 minute' WHERE id = $1 AND status = 'active'`, [s.id])

test('D61 two claimers x 50 due schedules: every slot waits for its owner exactly once, nothing runs, nothing uses the app', { skip }, async () => {
  await cleanSchedules()
  const before = (await q(`SELECT count(*)::int n FROM turn_runs`))[0].n
  for (let i = 0; i < 50; i++) await seedSchedule({ dueInMs: -5 * MIN, needs: i % 2 === 0, tools: i % 2 === 0 ? ['genie_one'] : ['web_search'] })
  let total = 0
  async function loop(name: 'A' | 'B') {
    for (let idle = 0; idle < 3; ) {
      const r = await claim({ instanceId: `inst-${name}`, limit: 7 })
      assert.deepEqual(r.scheduleRuns, [], 'the engine never hands a schedule run to an executor')
      total += r.awaiting
      idle = !r.locked && r.awaiting === 0 ? idle + 1 : 0
      if (r.locked) await new Promise((res) => setImmediate(res))
    }
  }
  await Promise.all([loop('A'), loop('B')])
  assert.equal(total, 50, 'every slot claimed once')
  const rows = await q(`SELECT schedule_id, status, run_as, trigger, fallback_reason, turn_run_id, lease_owner FROM schedule_runs`)
  assert.equal(new Set(rows.map((r) => r.schedule_id)).size, 50, 'one run per schedule slot')
  for (const r of rows) assert.deepEqual([r.status, r.run_as, r.trigger, r.fallback_reason, r.turn_run_id, r.lease_owner], ['awaiting_user', null, 'schedule', 'unsupported', null, null])
  assert.equal((await q(`SELECT count(*)::int n FROM turn_runs`))[0].n, before, 'no turn_runs row: no gateway call')
  assert.equal((await q(`SELECT count(*)::int n FROM schedules WHERE next_run_at <= now()`))[0].n, 0, 'every schedule advanced to a future slot')
  const one = (await q(`SELECT id::text, next_run_at FROM schedules LIMIT 1`))[0]
  assert.equal((one.next_run_at as Date).getTime() % HOUR, jitter.scheduleJitterMs(one.id), 'hourly at minute 0 plus the jitter')
})

test('the global cap counts running schedule runs too: they take cap away from the agents', { skip }, async () => {
  await cleanSchedules()
  const email = owner()
  const def = { instructions: 'i', prompt: 'p', model: 'm', reasoningEffort: null, tools: [], schedule: CADENCE, lang: 'en' }
  await raw.query(`SELECT set_config('app.is_admin', 'on', false)`)
  for (let i = 0; i < 3; i++) {
    await raw.query(
      `INSERT INTO agents (owner_email, name, definition, status, approval_hash, approved_snapshot, approved_by_hash, approved_at, approval_expires_at, enabled, next_run_at)
       VALUES ($1, $2, $3::jsonb, 'approved', $4, $3::jsonb, 'h2:admin', now(), now() + interval '30 days', true, now() + interval '1 hour')`,
      [email, `agent-${i}`, JSON.stringify(def), approvalHash(def as never)]
    )
  }
  await asNobody()
  for (let i = 0; i < 2; i++) {
    const s = await seedSchedule({ dueInMs: -MIN })
    await claim({ sources: { agents: false, schedules: true } })
    assert.ok(await startRun(s), 'the owner starts her run')
  }
  assert.equal((await q(`SELECT count(*)::int n FROM schedule_runs WHERE status = 'running'`))[0].n, 2)
  await raw.query(`SELECT set_config('app.is_admin', 'on', false)`)
  await q(`UPDATE agents SET next_run_at = now() - interval '1 minute'`)
  await asNobody()
  const r = await claim({ limit: 10, globalCap: 4, sources: { agents: true, schedules: false } })
  assert.equal(r.claimed.length, 2, '4 - 2 running schedule runs = 2 agent runs')
})

test('earliestNextRunAt covers both tables: the timer arms for the earlier', { skip }, async () => {
  await cleanSchedules()
  assert.equal(await sched.earliestNextRunAt(), null)
  const s = await seedSchedule({ dueInMs: 30 * MIN })
  const at = await sched.earliestNextRunAt()
  assert.equal(at?.getTime(), ((await q(`SELECT next_run_at FROM schedules WHERE id = $1`, [s.id]))[0].next_run_at as Date).getTime(), 'only a schedule: its next_run_at')
  const email = owner()
  const def = { instructions: 'i', prompt: 'p', model: 'm', reasoningEffort: null, tools: [], schedule: CADENCE, lang: 'en' }
  await raw.query(`SELECT set_config('app.is_admin', 'on', false)`)
  await raw.query(
    `INSERT INTO agents (owner_email, name, definition, status, approval_hash, approved_snapshot, approved_by_hash, approved_at, approval_expires_at, enabled, next_run_at)
     VALUES ($1, 'a', $2::jsonb, 'approved', $3, $2::jsonb, 'h2:admin', now(), now() + interval '30 days', true, now() + interval '10 minutes')`,
    [email, JSON.stringify(def), approvalHash(def as never)]
  )
  await asNobody()
  const both = await sched.earliestNextRunAt()
  assert.ok(both!.getTime() < at!.getTime(), 'the agent due in 10 min is earlier than the schedule due in 30')
  await q(`UPDATE schedules SET status = 'paused', paused_by = 'owner', paused_at = now() WHERE id = $1`, [s.id])
  assert.equal((await sched.earliestNextRunAt())!.getTime(), both!.getTime(), 'a paused schedule is not due')
})

test('a missed slot (> grace) is one skipped/missed; a run in progress makes the next slot skipped/overlap', { skip }, async () => {
  await cleanSchedules()
  const late = await seedSchedule({ dueInMs: -3 * HOUR })
  await claim()
  assert.deepEqual((await runsOf(late.id)).map((x) => [x.status, x.error_code]), [['skipped', 'missed']])
  assert.ok((await q(`SELECT next_run_at FROM schedules WHERE id = $1`, [late.id]))[0].next_run_at > new Date())
  const busy = await seedSchedule({ dueInMs: -MIN })
  await claim()
  assert.ok(await startRun(busy), 'the owner opens the app: the run starts')
  await due(busy)
  const again = await claim()
  assert.equal(again.awaiting, 0)
  assert.deepEqual((await runsOf(busy.id)).map((x) => [x.status, x.error_code]), [['running', null], ['skipped', 'overlap']])
})

test('D61 every schedule, data or not, makes ONE awaiting_user run (unsupported), no turn_runs row, nothing to execute; a second slot skips the first as not_opened', { skip }, async () => {
  await cleanSchedules()
  const before = (await q(`SELECT count(*)::int n FROM turn_runs`))[0].n
  for (const [needs, tools] of [[true, ['genie_one']], [false, ['web_search']], [false, []]] as const) {
    const d = await seedSchedule({ needs, tools: [...tools], dueInMs: -MIN })
    const r = await claim()
    assert.deepEqual(r.scheduleRuns, [], 'nothing is handed to an executor')
    assert.equal(r.awaiting, 1)
    const rows = await runsOf(d.id)
    assert.equal(rows.length, 1)
    assert.deepEqual([rows[0].status, rows[0].fallback_reason, rows[0].run_as, rows[0].turn_run_id], ['awaiting_user', 'unsupported', null, null])
    await due(d)
    await claim()
    assert.deepEqual((await runsOf(d.id)).map((x) => [x.status, x.error_code]), [['skipped', 'not_opened'], ['awaiting_user', null]])
  }
  assert.equal((await q(`SELECT count(*)::int n FROM turn_runs`))[0].n, before, 'no turn_runs row')
  // the audit rows hold ids and codes, never a name or a prompt
  const audit = JSON.stringify(await q(`SELECT action, target, details FROM admin_audit WHERE action LIKE 'schedule.run.%'`))
  assert.match(audit, /schedule\.run\.await/)
  assert.doesNotMatch(audit, /resuma as noticias/)
})

test('a resolver stub that says "offline" reaches the guard, which always rejects user_offline: the run waits as awaiting_user/refused, nothing executes', { skip }, async () => {
  await cleanSchedules()
  const d = await seedSchedule({ needs: true, tools: ['genie_one'], dueInMs: -MIN })
  const n = await seedSchedule({ dueInMs: -MIN })
  const seen: unknown[] = []
  const r = await claim({ resolveRunMode: async (s: unknown) => (seen.push(s), { mode: 'offline' as const }) })
  assert.equal(seen.length, 2, 'the injected resolver is asked for every schedule (D61: none runs as the app)')
  assert.deepEqual(r.scheduleRuns, [])
  for (const x of [d, n]) {
    const rows = await runsOf(x.id)
    assert.deepEqual([rows[0].status, rows[0].fallback_reason, rows[0].run_as], ['awaiting_user', 'refused', null])
  }
})

test('S4/S5 + guard: the scheduler can never start a run, nor set run_as; B cannot start A\'s awaiting run; user_offline is rejected for everyone; only the owner starts it, as user_obo', { skip }, async () => {
  await cleanSchedules()
  const a = await seedSchedule({ needs: true, tools: ['genie_one'], dueInMs: -MIN })
  await claim()
  const run = (await runsOf(a.id))[0]
  assert.equal(run.status, 'awaiting_user')
  // S4: the scheduler identity, whatever it asks for
  for (const set of [`status = 'running'`, `status = 'running', run_as = 'user_obo'`]) {
    await assert.rejects(asApp(SCHEDULER, (c) => c.query(`UPDATE schedule_runs SET ${set} WHERE id = $1`, [run.id])), /owner|runs as herself/)
  }
  await assert.rejects(
    asApp(SCHEDULER, (c) =>
      c.query(`INSERT INTO schedule_runs (schedule_id, owner_email, trigger, slot_at, status, run_as, lease_owner, lease_expires_at) VALUES ($1, $2, 'manual', now(), 'running', NULL, 'x', now())`, [a.id, a.owner])
    ),
    /running_has_user|owner|unique|duplicate/
  )
  // there is no 'app_sp' run mode any more
  await assert.rejects(q(`UPDATE schedule_runs SET run_as = 'app_sp' WHERE id = $1`, [run.id]), /check constraint|run_as|herself/)
  // S5: another owner starts nothing
  assert.equal(await schedDb.startAwaitingRun(owner(), 'b-token', run.id, 'inst-B', 60_000), null)
  assert.equal((await q(`SELECT status FROM schedule_runs WHERE id = $1`, [run.id]))[0].status, 'awaiting_user')
  // user_offline: nobody, not even the owner, an admin, or the scheduler
  for (const who of [USER(a.owner), ADMIN(a.owner), SCHEDULER]) {
    await assert.rejects(asApp(who, (c) => c.query(`UPDATE schedule_runs SET status = 'running', run_as = 'user_offline' WHERE id = $1`, [run.id])), /offline run needs a stored grant/)
  }
  // an admin cannot start it as the owner either
  assert.equal((await asApp(ADMIN(owner()), (c) => c.query(`UPDATE schedule_runs SET status = 'running', run_as = 'user_obo' WHERE id = $1`, [run.id]))).rowCount, 0, 'an admin has no update policy on runs')
  // the owner, on a visit (the catch-up of T5), starts it with her own token
  const started = await schedDb.startAwaitingRun(a.owner, 'owner-token', run.id, 'inst-A', 60_000)
  assert.ok(started)
  assert.deepEqual([started.runId, started.scheduleId, started.ownerEmail, started.runAs], [run.id, a.id, a.owner, 'user_obo'])
  assert.deepEqual((await q(`SELECT status, run_as FROM schedule_runs WHERE id = $1`, [run.id]))[0], { status: 'running', run_as: 'user_obo' })
  assert.equal(await schedDb.startAwaitingRun(a.owner, 'owner-token', run.id, 'inst-A', 60_000), null, 'a run starts once')
})

test('finishScheduleRun: permanent codes disable at once, 3 transient failures disable, a success resets, cost lands on the schedule', { skip }, async () => {
  await cleanSchedules()
  const OUT = { status: 'succeeded', errorCode: null, sessionId: null, messageId: null, costUsd: 0.25, unpriced: false, toolNames: ['web_search'] } as never
  const finish = async (s: { id: string; owner: string }, out: Record<string, unknown>, disable = false) => {
    await due(s)
    await claim()
    const run = await startRun(s)
    assert.ok(run, 'started')
    return sched.finishScheduleRun(s.owner, run.runId, 'inst-A', { ...(OUT as object), ...out } as never, { bookkeeping: { scheduleId: s.id, disable, failureThreshold: 3, trigger: 'schedule' } })
  }
  const ok = await seedSchedule({ dueInMs: -MIN })
  assert.equal(await finish(ok, {}), true)
  const row = (await q(`SELECT run_count, total_cost_usd::float AS cost, priced_runs, consecutive_failures, last_run_status, status FROM schedules WHERE id = $1`, [ok.id]))[0]
  assert.deepEqual(row, { run_count: 1, cost: 0.25, priced_runs: 1, consecutive_failures: 0, last_run_status: 'succeeded', status: 'active' })
  const perm = await seedSchedule({ dueInMs: -MIN })
  await finish(perm, { status: 'failed', errorCode: 'tool_not_allowed_in_schedules', costUsd: null }, true)
  assert.deepEqual((await q(`SELECT status, disabled_reason, next_run_at FROM schedules WHERE id = $1`, [perm.id]))[0], { status: 'disabled', disabled_reason: 'tool_not_allowed_in_schedules', next_run_at: null })
  const flaky = await seedSchedule({ dueInMs: -MIN })
  for (let i = 1; i <= 3; i++) {
    await finish(flaky, { status: 'failed', errorCode: 'gateway_error', costUsd: null })
    const s = (await q(`SELECT status, consecutive_failures FROM schedules WHERE id = $1`, [flaky.id]))[0]
    assert.deepEqual(s, i < 3 ? { status: 'active', consecutive_failures: i } : { status: 'disabled', consecutive_failures: 3 })
  }
  // a stale holder writes nothing
  const stale = await seedSchedule({ dueInMs: -MIN })
  await claim()
  const mine = await startRun(stale)
  assert.ok(mine)
  assert.equal(await sched.finishScheduleRun(stale.owner, mine.runId, 'inst-OTHER', OUT, { bookkeeping: { scheduleId: stale.id, disable: false, failureThreshold: 3 } }), false)
})

test('an expired schedule lease is failed once as lease_expired and never re-run', { skip }, async () => {
  await cleanSchedules()
  const s = await seedSchedule({ dueInMs: -MIN })
  await claim()
  assert.ok(await startRun(s, { leaseMs: 1000 }))
  const later = new Date(Date.now() + 10 * MIN)
  const r = await claim({ now: later, graceMs: 3 * HOUR })
  assert.deepEqual(r.scheduleRuns, [])
  const rows = await runsOf(s.id)
  assert.deepEqual([rows[0].status, rows[0].error_code], ['failed', 'lease_expired'])
  assert.equal((await q(`SELECT consecutive_failures FROM schedules WHERE id = $1`, [s.id]))[0].consecutive_failures, 1)
})
