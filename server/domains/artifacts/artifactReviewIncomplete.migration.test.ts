// Migration 0053, the `incomplete` review outcome (v2-scope slides T7): up replaces ai_prism.aipv_head_after so that `app.version_review = 'incomplete'` is recorded on
// the version (0036 turned everything but passed/fixed into "no outcome", i.e. `none`); down restores the 0036 whitelist; up, down, up is clean and the body is
// idempotent. DDL only: not one row is touched.
//
// A scratch database on the local test server; no Postgres with pgvector → skipped.
//
//   node --test server/domains/artifacts/artifactReviewIncomplete.migration.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { requirePgPort } from '../../../tests/helpers/requirePgPort.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..', '..', '..')
const MIGRATIONS = path.join(HERE, '..', '..', 'migrations')
const THIS = 53
const FILE = '0053_artifact_review_incomplete'

const env = process.env
env.PGHOST ||= '127.0.0.1'
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
requirePgPort(env) // an explicit PGPORT, never a default: the owner's dev database is not a test database
const ADMIN_DB = env.PGDATABASE || 'ai_prism'
const SUPERUSER = env.PGUSER
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const opts = (database: string, user = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string; message?: string }).code || (e as Error).message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const quiet = { log() {}, warn() {}, info() {}, error() {}, debug() {} }
const created: string[] = []
const tmpDirs: string[] = []

async function superuser(sql: string, database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql)
  } finally {
    await c.end().catch(() => {})
  }
}
after(async () => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
  if (SKIP) return
  for (const name of created) {
    await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${name}' AND pid <> pg_backend_pid()`).catch(() => {})
    await superuser(`DROP DATABASE IF EXISTS ${name}`).catch(() => {})
  }
})
const upTo = (max: number) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rvi-migrations-'))
  tmpDirs.push(dir)
  for (const f of fs.readdirSync(MIGRATIONS)) if (Number(f.slice(0, 4)) <= max) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f))
  return dir
}

async function scratch(max: number) {
  const name = `rvi_${stamp}_${created.length + 1}`
  await superuser(`CREATE DATABASE ${name}`)
  created.push(name)
  const c = new pg.Client(opts(name))
  await c.connect()
  const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
  if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
  const { migrateUp } = await import('../../db/migrate.ts')
  await migrateUp(c, { log: quiet, dir: upTo(max) })
  return c
}

const src = async (c: pg.Client) => (await c.query(`SELECT prosrc FROM pg_proc WHERE proname = 'aipv_head_after' AND pronamespace = 'ai_prism'::regnamespace`)).rows[0].prosrc as string
let seq = 0
/**
 * One AI edit under a lease that ends with `outcome`; returns the review the new version was sealed with. `how`: 'bump' is the chat edit (the final write is the
 * version bump, carrying the outcome); 'amend' is the lease flow (an open version under the lease, amended by the holder with the outcome, sealed when the phase
 * goes back to idle).
 */
async function reviewAfterEdit(c: pg.Client, outcome: string, how: 'bump' | 'amend' = 'bump'): Promise<string> {
  await c.query(`SET search_path TO ai_prism, public`)
  const email = `rvi${++seq}@test.invalid`
  const sid = (await c.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [email])).rows[0].id
  const id = (await c.query(`INSERT INTO chat_decks (session_id, user_email, title, slides) VALUES ($1, $2, 'T', '[{"n":1}]'::jsonb) RETURNING id`, [sid, email])).rows[0].id
  const claim = (await c.query(`UPDATE chat_decks SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '120 seconds', version_phase = 'reviewing' WHERE id = $1 RETURNING tweak_claim::text AS claim`, [id])).rows[0].claim
  const holder = async (review: string | null, update: string) => {
    await c.query('BEGIN')
    await c.query(`SELECT set_config('app.artifact_claim', $1, true), set_config('app.version_source', 'studio_ai', true), set_config('app.version_review', $2, true)`, [claim, review ?? ''])
    await c.query(update, [id])
    await c.query('COMMIT')
  }
  if (how === 'bump') {
    await holder(outcome, `UPDATE chat_decks SET version_no = version_no + 1, slides = '[{"n":2}]'::jsonb, tweak_claim = NULL, tweak_claim_until = NULL, version_phase = 'idle' WHERE id = $1`)
  } else {
    await holder(null, `UPDATE chat_decks SET version_no = version_no + 1, slides = '[{"n":2}]'::jsonb WHERE id = $1`) // opens v2 under the lease
    await holder(outcome, `UPDATE chat_decks SET slides = '[{"n":3}]'::jsonb, tweak_claim = NULL, tweak_claim_until = NULL, version_phase = 'idle' WHERE id = $1`)
  }
  const rows = (await c.query(`SELECT version_no, review, sealed_at IS NOT NULL AS sealed FROM artifact_versions WHERE artifact_kind = 'deck' AND artifact_id = $1 ORDER BY version_no`, [id])).rows
  assert.equal(rows.length, 2, JSON.stringify(rows))
  assert.equal(rows[1].sealed, true, JSON.stringify(rows))
  return rows[1].review as string
}

test(`${FILE}: the file pair exists and is the next free number after 0052`, () => {
  assert.ok(fs.existsSync(path.join(MIGRATIONS, `${FILE}.up.sql`)))
  assert.ok(fs.existsSync(path.join(MIGRATIONS, `${FILE}.down.sql`)))
})

test(`${FILE}: up records an incomplete review on the version (passed and fixed still work, junk is still none); down restores 0036; up again is the identity; the body is idempotent`, { skip: SKIP }, async () => {
  const c = await scratch(THIS - 1)
  try {
    assert.equal(await reviewAfterEdit(c, 'incomplete'), 'none', '0036: incomplete falls back to none (bump)')
    assert.equal(await reviewAfterEdit(c, 'incomplete', 'amend'), 'none', '0036: incomplete falls back to none (amend)')
    const before = await src(c)
    const up = fs.readFileSync(path.join(MIGRATIONS, `${FILE}.up.sql`), 'utf8')
    const down = fs.readFileSync(path.join(MIGRATIONS, `${FILE}.down.sql`), 'utf8')
    await c.query(up)
    await c.query(up) // idempotent
    const after = await src(c)
    assert.notEqual(after, before)
    for (const how of ['bump', 'amend'] as const) {
      assert.equal(await reviewAfterEdit(c, 'incomplete', how), 'incomplete', how)
      assert.equal(await reviewAfterEdit(c, 'passed', how), 'passed', how)
      assert.equal(await reviewAfterEdit(c, 'fixed', how), 'fixed', how)
      assert.equal(await reviewAfterEdit(c, 'banana', how), 'none', `${how}: anything else is still no outcome`)
    }
    await c.query(down)
    await c.query(down)
    assert.equal(await src(c), before, 'down restores the 0036 body exactly')
    assert.equal(await reviewAfterEdit(c, 'incomplete'), 'none')
    assert.equal(await reviewAfterEdit(c, 'incomplete', 'amend'), 'none')
    await c.query(up)
    assert.equal(await src(c), after, 'up again is the identity')
  } finally {
    await c.end().catch(() => {})
  }
})

test(`${FILE}: through the runner, up to ${THIS}, down to 52 and up again; no row is rewritten`, { skip: SKIP }, async () => {
  const c = await scratch(THIS - 1)
  try {
    const { migrateUp, migrateDown } = await import('../../db/migrate.ts')
    await c.query(`SET search_path TO ai_prism, public`)
    const sid = (await c.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ('rvi-r@test.invalid', 't', 'm') RETURNING id`)).rows[0].id
    const id = (await c.query(`INSERT INTO chat_decks (session_id, user_email, title, slides) VALUES ($1, 'rvi-r@test.invalid', 'T', '[]'::jsonb) RETURNING id`, [sid])).rows[0].id
    const row = async () => (await c.query(`SELECT xmin::text AS x, version_no FROM chat_decks WHERE id = $1`, [id])).rows[0]
    const before = await row()
    const dir = upTo(THIS)
    const u = await migrateUp(c, { log: quiet, dir })
    assert.ok(u.applied.includes(THIS), JSON.stringify(u))
    assert.match(await src(c), /ARRAY\['passed', 'fixed', 'incomplete'\]/)
    const d = await migrateDown(c, { to: THIS - 1, log: quiet, dir } as any)
    assert.ok(d.reverted.includes(THIS))
    assert.doesNotMatch(await src(c), /ARRAY\['passed', 'fixed', 'incomplete'\]/)
    const u2 = await migrateUp(c, { log: quiet, dir })
    assert.ok(u2.applied.includes(THIS))
    assert.deepEqual(await row(), before, 'DDL only: the row was never rewritten')
  } finally {
    await c.end().catch(() => {})
  }
})
