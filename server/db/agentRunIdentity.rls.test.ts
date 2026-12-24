// Migration 0065 (C-09, design-2-1.md 6.1): agent_runs.run_as records which identity a run's data plane used. Historical rows are 'app_sp' (the retired SP runner), new
// rows default to 'user' (the owner's offline grant). The down file drops the column.
//
//   PGPORT=<port> node --test server/db/agentRunIdentity.rls.test.ts       (skipped without a local Postgres with pgvector)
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
const ADMIN_DB = env.PGDATABASE || 'ai_prism'
const SUPERUSER = env.PGUSER
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const SCRATCH = `c09_${stamp}`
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
const quiet = { log() {}, warn() {} }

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
  await migrateUp(raw, { log: quiet })
  await applyAppGrants(raw, { role: APP_ROLE, log: quiet })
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


const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows
const MIG = (f: string) => fs.readFileSync(path.join(HERE, '..', 'migrations', f), 'utf8')
const colInfo = async () => (await q(`SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name = 'agent_runs' AND column_name = 'run_as'`))[0]
const ANA = 'ana-c09@test.invalid'

async function seedAgentRun(owner: string, slot: string): Promise<string> {
  await raw.query(`SELECT set_config('app.is_admin', 'on', false)`) // the agents guard: an approved row is written by the approval path
  const a = await q(`INSERT INTO ai_prism.agents (owner_email, name, definition, status, approval_hash, approved_snapshot, approved_by_hash, approved_at, approval_expires_at, enabled)
     VALUES ($1, 'c09', '{}'::jsonb, 'approved', 'h', '{}'::jsonb, 'b', now(), now() + interval '30 days', true) RETURNING id::text`, [owner])
  const r = await q(`INSERT INTO ai_prism.agent_runs (agent_id, owner_email, trigger, slot_at, approval_hash, status) VALUES ($1::bigint, $2, 'schedule', $3, 'h', 'succeeded') RETURNING id::text`, [a[0].id, owner, slot])
  return r[0].id
}

test('0065 up: run_as is text NOT NULL DEFAULT user, CHECK user|app_sp', { skip }, async () => {
  const c = await colInfo()
  assert.deepEqual([c.data_type, c.is_nullable, String(c.column_default).replace(/::text/, '')], ['text', 'NO', "'user'"])
  const id = await seedAgentRun(ANA, '2026-12-01T10:00:00Z')
  assert.equal((await q(`SELECT run_as FROM ai_prism.agent_runs WHERE id = $1::bigint`, [id]))[0].run_as, 'user', 'a new row is the owner\'s')
  await assert.rejects(() => raw.query(`UPDATE ai_prism.agent_runs SET run_as = 'admin' WHERE id = $1::bigint`, [id]), /check/i)
  await raw.query(`UPDATE ai_prism.agent_runs SET run_as = 'app_sp' WHERE id = $1::bigint`, [id])
})

test('0065 down drops the column (rows stay); up again backfills the HISTORICAL rows as app_sp and defaults new ones to user', { skip }, async () => {
  const { migrateDown, migrateUp } = await import('./migrate.ts')
  const head = (await q(`SELECT max(version)::int AS v FROM ai_prism.schema_migrations`))[0].v
  assert.ok(head >= 65)
  const down = await migrateDown(raw, { log: quiet, to: 64 })
  assert.ok(down.reverted.includes(65) && down.reverted.every((v) => v >= 65), 'down to 64 reverts 65 (and any newer migration)')
  assert.equal(await colInfo(), undefined, 'the column is gone')
  const old = await seedAgentRun(ANA, '2026-12-02T10:00:00Z')
  await migrateUp(raw, { log: quiet })
  assert.equal((await q(`SELECT run_as FROM ai_prism.agent_runs WHERE id = $1::bigint`, [old]))[0].run_as, 'app_sp', 'a run from before C-09 ran as the SP')
  const fresh = await seedAgentRun(ANA, '2026-12-03T10:00:00Z')
  assert.equal((await q(`SELECT run_as FROM ai_prism.agent_runs WHERE id = $1::bigint`, [fresh]))[0].run_as, 'user')
})

test('both 0065 files are idempotent (each runs twice)', { skip }, async () => {
  const up = MIG('0065_agent_run_identity.up.sql')
  const dn = MIG('0065_agent_run_identity.down.sql')
  await raw.query(up)
  await raw.query(up)
  assert.ok(await colInfo())
  await raw.query(dn)
  await raw.query(dn)
  assert.equal(await colInfo(), undefined)
  await raw.query(up)
  assert.equal((await colInfo()).column_default.includes('user'), true)
})
