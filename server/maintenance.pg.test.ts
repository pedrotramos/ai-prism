// runner-t2 (v2-scope, D52 + the retention T1 left to T2): the lazy maintenance round and the turn sweep on a real Postgres, as the non-owner app role.
//   - runMaintenance claims the hourly round under an advisory lock and a stored stamp: two concurrent callers (two replicas) start ONE round, a
//     recent stamp skips, an old one runs;
//   - runTurnSweep (the maintenance identity, no user): an expired `running` run -> `interrupted` (never a live one), the events of a run that ended
//     over 1 h ago are deleted, the runs over 30 days are deleted; nothing a user transaction carries can reach those policies;
//   - an expired share is unreadable at READ time while its row still exists, which is what makes a lazy cleanup safe.
// Skipped without a local Postgres with pgvector.
//
//   PGPORT=<port> node --test server/maintenance.pg.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any // the fakes and the HTTP/SSE replies here are untyped JSON that the assertions probe field by field

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')
const MIGRATIONS = path.join(HERE, 'migrations')

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
env.LOCAL_PGVECTOR = '1'
env.APPKIT_BOOT = '1'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME
delete env.DATABRICKS_APP_PORT
delete env.DATABRICKS_APP_URL

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const A = `t2m-a-${stamp}@test.invalid`
const B = `t2m-b-${stamp}@test.invalid`
const MODEL = 'databricks-claude-sonnet-5-5'

function opts(database: string, user = SUPERUSER) {
  return { host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 }
}

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST as string) && env.ISOLATION_TEST_ANY_HOST !== '1') {
    return `PGHOST=${env.PGHOST} is not local (set ISOLATION_TEST_ANY_HOST=1 to use another test server)`
  }
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string; message?: string }).code || (e as { message?: string }).message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const quiet = { log() {}, warn() {}, info() {}, error() {}, debug() {} }

const createdDbs: string[] = []
async function superuser(sql: string, params: unknown[] = [], database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}

async function scratch() {
  const name = `t2m_db_${stamp}_${createdDbs.length + 1}`
  await superuser(`CREATE DATABASE ${name}`)
  createdDbs.push(name)
  const c = new pg.Client(opts(name))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') {
      await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    }
    const { migrateUp } = await import('./db/migrate.ts')
    const { applyAppGrants } = await import('./db/grants.ts')
    await migrateUp(c, { log: quiet })
    await applyAppGrants(c, { role: APP_ROLE, log: quiet } as Loose)
  } finally {
    await c.end().catch(() => {})
  }
  return name
}


let DB!: string
let raw!: pg.Client
if (!SKIP) {
  DB = await scratch()
  raw = new pg.Client(opts(DB))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  env.PGDATABASE = DB
  env.PGUSER = APP_ROLE
}
const { runMaintenance, MAINTENANCE_STAMP_KEY } = await import('./maintenance.ts')
const { runTurnSweep } = await import('./retention.ts')
const { withTx } = await import('./db/pool.ts')
const shares = await import('./db/shares.ts')

after(async () => {
  await raw?.end().catch(() => {})
  if (SKIP) return
  for (const name of createdDbs) {
    await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]).catch(() => {})
    await superuser(`DROP DATABASE IF EXISTS ${name}`).catch(() => {})
  }
})
const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows
const quietLog = { info() {}, warn() {}, error() {}, debug() {} }

async function session(owner = A) {
  return String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [owner]))[0].id)
}
async function run(sessionId: string, status: string, o: { lease?: string; finished?: string | null; events?: number; owner?: string } = {}) {
  const r = (
    await q(
      `INSERT INTO turn_runs (owner_email, session_id, route, run_as, status, instance_id, lease_expires_at, finished_at, last_seq, error_code)
       VALUES ($1, $2, 'chat', 'user', $3, 'i', now() + $4::interval, CASE WHEN $5::text IS NULL THEN NULL ELSE now() - $5::interval END, $6, CASE WHEN $3 = 'interrupted' THEN 'turn_interrupted' END) RETURNING id`,
      [o.owner ?? A, sessionId, status, o.lease ?? '1 minute', o.finished ?? null, o.events ?? 0]
    )
  )[0].id as string
  if (o.events) await q(`INSERT INTO turn_events (run_id, owner_email, seq_from, seq_to, events) VALUES ($1, $2, 1, $3, $4::jsonb)`, [r, o.owner ?? A, o.events, JSON.stringify(Array.from({ length: o.events }, (_, i) => ({ type: 'token', value: String(i) })))])
  return r
}
const status = async (id: string) => (await q(`SELECT status, error_code, finished_at FROM turn_runs WHERE id = $1`, [id]))[0]
const eventCount = async (id: string) => (await q(`SELECT coalesce(sum(jsonb_array_length(events)), 0)::int AS n FROM turn_events WHERE run_id = $1`, [id]))[0].n

test('runTurnSweep: an expired running run becomes interrupted (every owner), a live one is never touched', { skip: SKIP }, async () => {
  const sa = await session(A)
  const sb = await session(B)
  const sc = await session(A)
  const dead = await run(sa, 'running', { lease: '-1 minute', events: 2 })
  const deadB = await run(sb, 'running', { lease: '-2 minutes', owner: B })
  const live = await run(sc, 'running', { lease: '1 minute' })
  const out = await runTurnSweep({ log: quietLog })
  assert.equal(out.status, 'done')
  assert.equal(out.recovered, 2)
  for (const id of [dead, deadB]) {
    const r = await status(id)
    assert.equal(r.status, 'interrupted')
    assert.equal(r.error_code, 'turn_interrupted')
    assert.ok(r.finished_at)
  }
  assert.equal((await status(live)).status, 'running')
  assert.equal(await eventCount(dead), 2, 'the events stay readable for the next hour')
})

test('runTurnSweep: events of a run that ended over 1 h ago are deleted (the run row stays), a run that ended 10 min ago keeps them; runs over 30 days are deleted', { skip: SKIP }, async () => {
  const s = await session(A)
  const old = await run(s, 'succeeded', { finished: '2 hours', events: 3 })
  const fresh = await run(await session(A), 'succeeded', { finished: '10 minutes', events: 3 })
  const ancient = await run(await session(A), 'failed', { finished: '31 days', events: 2 })
  const edge = await run(await session(A), 'cancelled', { finished: '29 days', events: 1 })
  const out = await runTurnSweep({ log: quietLog })
  assert.equal(out.status, 'done')
  assert.equal(await eventCount(old), 0)
  assert.ok(await status(old), 'the run row is kept 30 days (metadata)')
  assert.equal(await eventCount(fresh), 3)
  assert.equal((await q(`SELECT count(*)::int AS n FROM turn_runs WHERE id = $1`, [ancient]))[0].n, 0, 'over 30 days: the run is gone (its events with it)')
  assert.equal(await eventCount(ancient), 0)
  assert.equal(await eventCount(edge), 0, '29 days: events (over 1 h) gone')
  assert.equal((await q(`SELECT count(*)::int AS n FROM turn_runs WHERE id = $1`, [edge]))[0].n, 1, '29 days: the run stays')
})

test('runTurnSweep is batched and skips when another sweep holds the lock', { skip: SKIP }, async () => {
  const s = await session(A)
  const ids: string[] = []
  for (let i = 0; i < 5; i++) ids.push(await run(i === 0 ? s : await session(A), 'succeeded', { finished: '3 hours', events: 1 }))
  const out = await runTurnSweep({ log: quietLog, batchSize: 2 })
  assert.equal(out.status, 'done')
  for (const id of ids) assert.equal(await eventCount(id), 0)
  // the lock: while one holds it, a second skips
  const { TURN_SWEEP_LOCK_KEY } = await import('./lockKeys.ts')
  const holder = new pg.Client(opts(DB))
  await holder.connect()
  try {
    await holder.query('BEGIN')
    await holder.query('SELECT pg_advisory_xact_lock($1)', [TURN_SWEEP_LOCK_KEY])
    assert.deepEqual(await runTurnSweep({ log: quietLog }), { status: 'skipped', reason: 'locked' })
  } finally {
    await holder.query('ROLLBACK').catch(() => {})
    await holder.end().catch(() => {})
  }
})

test('a user transaction cannot use the maintenance policies: with an identity the sweep’s statements touch nothing, even with app.maintenance on', { skip: SKIP }, async () => {
  const s = await session(B)
  const old = await run(s, 'succeeded', { finished: '3 hours', events: 2, owner: B })
  const dead = await run(await session(B), 'running', { lease: '-1 minute', owner: B })
  const out = await withTx(A, 'tok', async (c: any) => {
    await c.query(`SELECT set_config('app.maintenance', 'on', true)`)
    return [
      (await c.query(`DELETE FROM turn_events WHERE run_id = $1`, [old])).rowCount,
      (await c.query(`UPDATE turn_runs SET status = 'interrupted', error_code = 'turn_interrupted', finished_at = now() WHERE id = $1`, [dead])).rowCount,
      (await c.query(`DELETE FROM turn_runs WHERE id = $1`, [old])).rowCount,
    ]
  })
  assert.deepEqual(out, [0, 0, 0])
  assert.equal(await eventCount(old), 2)
  assert.equal((await status(dead)).status, 'running')
})

test('runMaintenance: stamp absent -> one round and the stamp; a recent stamp skips; a stamp over an hour old runs again', { skip: SKIP }, async () => {
  await q(`DELETE FROM app_settings WHERE key = $1`, [MAINTENANCE_STAMP_KEY])
  let rounds = 0
  const sweeps = [async () => void rounds++]
  let now = Date.parse('2026-12-05T10:00:00Z')
  const go = () => runMaintenance({ now: () => now, sweeps, log: quietLog })
  assert.equal((await go()).status, 'done')
  assert.equal(rounds, 1)
  assert.equal(JSON.parse(JSON.stringify((await q(`SELECT value FROM app_settings WHERE key = $1`, [MAINTENANCE_STAMP_KEY])).map((r) => r.value)))[0], new Date(now).toISOString())
  now += 30 * 60_000
  assert.deepEqual(await go(), { status: 'skipped', reason: 'recent' })
  assert.equal(rounds, 1)
  now += 31 * 60_000
  assert.equal((await go()).status, 'done')
  assert.equal(rounds, 2)
})

test('runMaintenance: two replicas (concurrent calls) start exactly ONE round', { skip: SKIP }, async () => {
  await q(`DELETE FROM app_settings WHERE key = $1`, [MAINTENANCE_STAMP_KEY])
  let rounds = 0
  const sweeps = [async () => (rounds++, await new Promise((r) => setTimeout(r, 30)))]
  const now = () => Date.parse('2026-12-06T10:00:00Z')
  const results = await Promise.all([runMaintenance({ now, sweeps, log: quietLog }), runMaintenance({ now, sweeps, log: quietLog }), runMaintenance({ now, sweeps, log: quietLog })])
  assert.equal(rounds, 1)
  assert.equal(results.filter((r) => r.status === 'done').length, 1)
  assert.ok(results.filter((r) => r.status === 'skipped').every((r) => r.reason === 'locked' || r.reason === 'recent'))
})

test('runMaintenance runs the five sweeps by default (retention, ephemeral, shares, turns, user events); one failing never stops the others', { skip: SKIP }, async () => {
  await q(`DELETE FROM app_settings WHERE key = $1`, [MAINTENANCE_STAMP_KEY])
  const seen: string[] = []
  const sweeps = [async () => void seen.push('a'), async () => { throw new Error('boom') }, async () => void seen.push('c')]
  const warned: string[] = []
  const out = await runMaintenance({ now: () => Date.parse('2026-12-07T10:00:00Z'), sweeps, log: { ...quietLog, warn: (m: string) => warned.push(m) } })
  assert.equal(out.status, 'done')
  assert.deepEqual(seen, ['a', 'c'])
  assert.equal(warned.length, 1)
  const { DEFAULT_SWEEPS } = await import('./maintenance.ts')
  assert.equal(DEFAULT_SWEEPS.length, 5)
})

test('a lazy cleanup is safe: an EXPIRED share is already unreadable at read time (its row still exists, no sweep ran), for its owner too', { skip: SKIP }, async () => {
  const s = await session(A)
  const token = 'x'.repeat(22)
  await q(`INSERT INTO shares (token, mode, kind, session_id, title, created_by, expires_at, snapshot) VALUES ($1, 'snapshot', 'chat', $2, 't', $3, now() - interval '1 hour', '{"messages":[]}'::jsonb)`, [token, s, A])
  await q(`INSERT INTO shares (token, mode, kind, session_id, title, created_by, expires_at, snapshot) VALUES ($1, 'snapshot', 'chat', $2, 't', $3, now() + interval '1 day', '{"messages":[]}'::jsonb)`, ['y'.repeat(22), s, A])
  assert.equal((await q(`SELECT count(*)::int AS n FROM shares WHERE token = $1`, [token]))[0].n, 1, 'the row is there: nothing swept it')
  assert.equal(await shares.readShare(A, 'tok', token), null, 'expired: unreadable now, however late the sweep is')
  assert.ok(await shares.readShare(A, 'tok', 'y'.repeat(22)), 'the control: a live share reads')
})

test('0040: up twice changes nothing; down removes the five aitr_maint_* policies and restores the retention-only stamp policies; up again recreates them', { skip: SKIP }, async () => {
  const sql = (n: string) => fs.readFileSync(path.join(MIGRATIONS, n), 'utf8')
  const shape = async () =>
    (await q(`SELECT polrelid::regclass::text AS t, polname, pg_get_expr(polqual, polrelid) AS u, pg_get_expr(polwithcheck, polrelid) AS w FROM pg_policy
               WHERE polname LIKE 'aitr\\_maint\\_%' OR polname LIKE 'aipr\\_maint\\_stamp\\_%' ORDER BY polrelid::regclass::text, polname`))
  const first = await shape()
  assert.equal(first.filter((r) => r.polname.startsWith('aitr_maint_')).length, 5)
  assert.ok(first.filter((r) => r.polname.startsWith('aipr_maint_stamp_')).every((r) => /maintenance_last_sweep_at/.test(`${r.u} ${r.w}`)))
  await raw.query(sql('0040_turn_runs_maintenance.up.sql'))
  assert.deepEqual(await shape(), first)
  await raw.query(sql('0040_turn_runs_maintenance.down.sql'))
  const down = await shape()
  assert.equal(down.filter((r) => r.polname.startsWith('aitr_maint_')).length, 0)
  assert.ok(down.filter((r) => r.polname.startsWith('aipr_maint_stamp_')).every((r) => !/maintenance_last_sweep_at/.test(`${r.u} ${r.w}`)))
  await raw.query(sql('0040_turn_runs_maintenance.down.sql')) // idempotent
  await raw.query(sql('0040_turn_runs_maintenance.up.sql'))
  assert.deepEqual(await shape(), first)
})

test('runTurnSweep does not delete a live running row solely because finished_at is stale', { skip: SKIP }, async () => {
  const s = await session(A)
  const id = String((await q(
    `INSERT INTO turn_runs (owner_email, session_id, route, run_as, status, instance_id, lease_expires_at, finished_at)
     VALUES ($1, $2, 'chat', 'user', 'running', 'live-instance', now() + interval '1 minute', now() - interval '31 days') RETURNING id`,
    [A, s]
  ))[0].id)
  await runTurnSweep({ log: quietLog })
  assert.equal((await status(id))?.status, 'running', 'maintenance must not treat a live lease as an ended run')
})
