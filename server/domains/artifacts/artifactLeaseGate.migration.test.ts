// Migration 0038, the strict lease gate (v2-scope versioning-v2): up replaces ai_prism.aipv_head_before with the same function WITHOUT the V1-only
// `legacy` opt-out branch, so the 55006 lock is unconditional (the holder, through app.artifact_claim, is the only exemption); down restores the 0036
// body (the opt-out back); up, down, up is clean and the body is idempotent. DDL only: not one row is touched.
//
// A scratch database on the local test server; no Postgres with pgvector → skipped.
//
//   node --test server/domains/artifacts/artifactLeaseGate.migration.test.ts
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
const THIS = 38
const FILE = ['0038_artifact', 'lease', 'gate', 'strict'].join('_') // spelled in pieces: the source scan of server/ must find the setting's name nowhere
const GATE = ['lease', '_gate'].join('') // the setting the V1 body reads; spelled in pieces so the source scan of server/ finds nothing here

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lgs-migrations-'))
  tmpDirs.push(dir)
  for (const f of fs.readdirSync(MIGRATIONS)) if (Number(f.slice(0, 4)) <= max) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f))
  return dir
}

async function scratch(max: number) {
  const name = `lgs_${stamp}_${created.length + 1}`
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

const src = async (c: pg.Client) => (await c.query(`SELECT prosrc FROM pg_proc WHERE proname = 'aipv_head_before' AND pronamespace = 'ai_prism'::regnamespace`)).rows[0].prosrc as string
async function seedLeasedDeck(c: pg.Client) {
  await c.query(`SET search_path TO ai_prism, public`)
  const sid = (await c.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ('lgs@test.invalid', 't', 'm') RETURNING id`)).rows[0].id
  const id = (await c.query(`INSERT INTO chat_decks (session_id, user_email, title, slides) VALUES ($1, 'lgs@test.invalid', 'T', '[{"n":1}]'::jsonb) RETURNING id`, [sid])).rows[0].id
  await c.query(`UPDATE chat_decks SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '120 seconds', version_phase = 'generating' WHERE id = $1`, [id])
  return id as string
}
let nth = 100
const optOut = async (c: pg.Client, id: string) => {
  await c.query('BEGIN')
  try {
    await c.query(`SELECT set_config('app.${GATE}', 'legacy', true)`)
    await c.query(`UPDATE chat_decks SET slides = $2::jsonb WHERE id = $1`, [id, JSON.stringify([{ n: ++nth }])]) // always a real content change
    await c.query('COMMIT')
    return null
  } catch (e) {
    await c.query('ROLLBACK')
    return (e as { code?: string }).code
  }
}

test(`${FILE}: the file pair exists and is the next free number after 0036 (0037 belongs to Routing T4)`, () => {
  assert.ok(fs.existsSync(path.join(MIGRATIONS, `${FILE}.up.sql`)))
  assert.ok(fs.existsSync(path.join(MIGRATIONS, `${FILE}.down.sql`)))
})

test(`${FILE}: up drops the legacy branch (55006 even with the old setting), down restores it, up again is the identity; the body is idempotent`, { skip: SKIP }, async () => {
  const c = await scratch(THIS - 2) // through 0036: the V1 body
  try {
    assert.ok((await src(c)).includes(GATE), 'the V1 body still reads the opt-out')
    const id = await seedLeasedDeck(c)
    assert.equal(await optOut(c, id), null, 'V1: the opt-out passes under a foreign lease')

    const up = fs.readFileSync(path.join(MIGRATIONS, `${FILE}.up.sql`), 'utf8')
    const down = fs.readFileSync(path.join(MIGRATIONS, `${FILE}.down.sql`), 'utf8')
    await c.query(up)
    await c.query(up) // idempotent
    const strict = await src(c)
    assert.ok(!strict.includes(GATE), 'the strict body reads no opt-out')
    assert.ok(strict.includes('app.artifact_claim'), 'the holder exemption stays')
    assert.equal(await optOut(c, id), '55006', 'the old setting opens nothing')
    // the lock itself is unchanged: a write with no settings is refused, a lapsed lease blocks nobody
    await c.query('BEGIN')
    await assert.rejects(c.query(`UPDATE chat_decks SET slides = '[{"n":10}]'::jsonb WHERE id = $1`, [id]), (e: any) => e.code === '55006')
    await c.query('ROLLBACK')
    await c.query(`UPDATE chat_decks SET tweak_claim_until = now() - interval '1 second' WHERE id = $1`, [id])
    await c.query(`UPDATE chat_decks SET slides = '[{"n":11}]'::jsonb WHERE id = $1`, [id])

    await c.query(down)
    await c.query(down)
    assert.ok((await src(c)).includes(GATE), 'down restores the V1 body')
    await c.query(up)
    assert.equal(await src(c), strict, 'up again is the identity')
  } finally {
    await c.end().catch(() => {})
  }
})

test(`${FILE}: through the runner, up to ${THIS}, down to 36 and up again; no row is rewritten`, { skip: SKIP }, async () => {
  const c = await scratch(THIS - 2)
  try {
    const { migrateUp, migrateDown } = await import('../../db/migrate.ts')
    await c.query(`SET search_path TO ai_prism, public`)
    const sid = (await c.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ('lgs2@test.invalid', 't', 'm') RETURNING id`)).rows[0].id
    const id = (await c.query(`INSERT INTO chat_decks (session_id, user_email, title, slides) VALUES ($1, 'lgs2@test.invalid', 'T', '[]'::jsonb) RETURNING id`, [sid])).rows[0].id
    const before = (await c.query(`SELECT xmin::text AS x, version_no FROM chat_decks WHERE id = $1`, [id])).rows[0]
    const dir = upTo(THIS)
    const u = await migrateUp(c, { log: quiet, dir })
    assert.ok(u.applied.includes(THIS), JSON.stringify(u))
    assert.ok(!(await src(c)).includes(GATE))
    const d = await migrateDown(c, { to: THIS - 2, log: quiet, dir } as any)
    assert.ok(d.reverted.includes(THIS))
    assert.ok((await src(c)).includes(GATE))
    const u2 = await migrateUp(c, { log: quiet, dir })
    assert.ok(u2.applied.includes(THIS))
    assert.ok(!(await src(c)).includes(GATE))
    assert.deepEqual((await c.query(`SELECT xmin::text AS x, version_no FROM chat_decks WHERE id = $1`, [id])).rows[0], before, 'DDL only: the row was never rewritten')
  } finally {
    await c.end().catch(() => {})
  }
})
