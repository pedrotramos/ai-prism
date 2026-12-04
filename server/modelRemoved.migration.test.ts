// P5 / item 9: migration 0019_model_removed (model_catalog_overrides.removed) up / down / re-up, against a database stopped at 0018.
//   - up adds the column NOT NULL DEFAULT false and leaves every existing row unhidden;
//   - down removes exactly the column (the rows stay) and the schema equals a database that never had 0019;
//   - both files are idempotent (replayed SQL changes nothing and does not fail).
//   node --test server/modelRemoved.migration.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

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
env.LOCAL_PGVECTOR = '1'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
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
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string; message?: string }).code || (e as { message?: string }).message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const quiet = { log() {}, warn() {}, info() {}, error() {}, debug() {} }

const createdDbs: string[] = []
const tmpDirs: string[] = []
async function superuser(sql: string, params: unknown[] = [], database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}

function migrationsUpTo(max: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p5-migrations-'))
  tmpDirs.push(dir)
  for (const f of fs.readdirSync(MIGRATIONS)) {
    const v = Number(f.slice(0, 4))
    if (Number.isFinite(v) && v <= max) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f))
  }
  return dir
}

async function open(dir?: string) {
  const db = `p5_db_${stamp}_${createdDbs.length + 1}`
  await superuser(`CREATE DATABASE ${db}`)
  createdDbs.push(db)
  const c = new pg.Client(opts(db))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    const { migrateUp } = await import('./db/migrate.ts')
    const { applyAppGrants } = await import('./db/grants.ts')
    const upOpts = { dir, log: quiet } // a variable: migrate.js (JS) infers a narrower options type than it reads
    await migrateUp(c, upOpts)
    const grantOpts = { role: APP_ROLE, log: quiet } // as above
    await applyAppGrants(c, grantOpts)
  } finally {
    await c.end().catch(() => {})
  }
  const raw = new pg.Client(opts(db))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  const app = new pg.Client(opts(db, APP_ROLE))
  await app.connect()
  await app.query(`SET search_path TO ai_prism, public`)
  return {
    raw,
    app,
    async close() {
      await app.end().catch(() => {})
      await raw.end().catch(() => {})
    },
  }
}

after(async () => {
  if (SKIP) return
  for (const name of createdDbs) {
    await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]).catch(() => {})
    await superuser(`DROP DATABASE IF EXISTS ${name}`).catch(() => {})
  }
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
})


// every migration above 0018 (0019 is this one; later ones may exist), ascending
const ABOVE_18 = () => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.up.sql')).map((f) => Number(f.slice(0, 4))).filter((v) => v > 18).sort((a, b) => a - b)
const col = async (c: pg.Client) =>
  (await c.query(`SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name = 'model_catalog_overrides' AND column_name = 'removed'`)).rows
const sql = (name: string) => fs.readFileSync(path.join(MIGRATIONS, name), 'utf8')

test('0019: up adds removed (default false) and keeps rows unhidden; down drops only it; up again is the identity', { skip: SKIP }, async () => {
  const h = await open(migrationsUpTo(18))
  try {
    const { migrateUp, migrateDown, readSchemaCatalog } = await import('./db/migrate.ts')
    assert.deepEqual(await col(h.raw), [], 'a database at 0018 has no removed column')
    await h.raw.query(`INSERT INTO ai_prism.model_catalog_overrides (endpoint_id, enabled) VALUES ('m-kept', true)`)
    const before = await readSchemaCatalog(h.raw)
    const u = await migrateUp(h.raw, { log: quiet })
    assert.deepEqual(u.applied, ABOVE_18())
    assert.deepEqual(await col(h.raw), [{ data_type: 'boolean', is_nullable: 'NO', column_default: 'false' }])
    assert.deepEqual((await h.raw.query(`SELECT removed FROM ai_prism.model_catalog_overrides WHERE endpoint_id = 'm-kept'`)).rows, [{ removed: false }])
    const up = await readSchemaCatalog(h.raw)
    const d = await migrateDown(h.raw, { to: 18, log: quiet })
    assert.deepEqual(d.reverted, [...ABOVE_18()].reverse())
    assert.deepEqual(await col(h.raw), [])
    assert.deepEqual(await readSchemaCatalog(h.raw), before, 'after down the schema equals a database that never had 0019')
    assert.equal((await h.raw.query(`SELECT 1 FROM ai_prism.model_catalog_overrides WHERE endpoint_id = 'm-kept'`)).rowCount, 1, 'down keeps the rows')
    await migrateUp(h.raw, { log: quiet })
    assert.deepEqual(await readSchemaCatalog(h.raw), up)
  } finally {
    await h.close()
  }
})

test('0019 up and down are idempotent (replaying the SQL changes nothing and does not fail)', { skip: SKIP }, async () => {
  const h = await open()
  try {
    const { readSchemaCatalog } = await import('./db/migrate.ts')
    const withCol = await readSchemaCatalog(h.raw)
    await h.raw.query(sql('0019_model_removed.up.sql'))
    assert.deepEqual(await readSchemaCatalog(h.raw), withCol)
    await h.raw.query(sql('0019_model_removed.down.sql'))
    await h.raw.query(sql('0019_model_removed.down.sql'))
    assert.deepEqual(await col(h.raw), [])
    await h.raw.query(sql('0019_model_removed.up.sql'))
    assert.deepEqual(await readSchemaCatalog(h.raw), withCol)
  } finally {
    await h.close()
  }
})
