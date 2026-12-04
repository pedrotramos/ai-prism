// C2: migration 0018_message_sources (up/down/up round trip) and the database-side guarantees it adds, proven as the
// NON-OWNER app role (scripts/ci/pg-roles.sql):
//   - chat_messages.sources JSONB NULL, with a 64 KB CHECK; legacy rows stay NULL;
//   - the column rides the row policies of chat_messages: a non-owner cannot read another user's sources;
//   - down removes exactly the column and its CHECK (the schema equals a database that never had 0018); up again is the
//     identity; the SQL is idempotent.
// Scratch databases on the local test server; no Postgres with pgvector → skipped.
//
//   node --test server/messageSources.migration.test.ts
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
const ANA = `c2-ana-${stamp}@test.invalid`
const BEA = `c2-bea-${stamp}@test.invalid`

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c2-migrations-'))
  tmpDirs.push(dir)
  for (const f of fs.readdirSync(MIGRATIONS)) {
    const v = Number(f.slice(0, 4))
    if (Number.isFinite(v) && v <= max) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f))
  }
  return dir
}

async function open(dir?: string) {
  const db = `c2_db_${stamp}_${createdDbs.length + 1}`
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

/** Everything 0018 touches, read back from the catalog. */
async function snapshot(c: pg.Client) {
  const { readSchemaCatalog } = await import('./db/migrate.ts')
  const catalog = await readSchemaCatalog(c)
  const triggers = (await c.query(`SELECT tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = 'ai_prism.chat_messages'::regclass AND NOT tgisinternal ORDER BY 1`)).rows
  const fns = (await c.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'ai_prism'::regnamespace ORDER BY 1`)).rows.map((r) => r.proname)
  return { catalog, triggers, fns }
}
async function asIdentity<T>(app: pg.Client, email: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  await app.query('BEGIN')
  try {
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', '', true), set_config('app.user_groups', '[]', true)`, [email ?? ''])
    return await fn(app)
  } finally {
    await app.query('ROLLBACK')
  }
}

const MIGRATIONS_ABOVE = (n: number) => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.up.sql')).map((f) => Number(f.slice(0, 4))).filter((v) => v > n).sort((a, b) => a - b)
const ABOVE_17 = () => fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.up.sql')).map((f) => Number(f.slice(0, 4))).filter((v) => v > 17).sort((a, b) => a - b)

test('0018 adds chat_messages.sources with its size CHECK; down removes exactly them; up again is the identity', { skip: SKIP }, async () => {
  const h = await open()
  try {
    const { migrateDown, migrateUp } = await import('./db/migrate.ts')
    assert.ok(fs.existsSync(path.join(MIGRATIONS, '0018_message_sources.up.sql')) || fs.readdirSync(MIGRATIONS).some((f) => /^00\d\d_message_sources\.up\.sql$/.test(f)), 'the migration exists')
    const up = await snapshot(h.raw)
    assert.ok(up.catalog.columns.some((c) => c.startsWith('chat_messages.sources')), 'column present')
    assert.ok(up.catalog.constraints.some((c) => /chat_messages_sources_size/.test(c)), 'size CHECK present')

    const downOpts = { to: 17, log: quiet }
    const d = await migrateDown(h.raw, downOpts)
    assert.deepEqual(d.reverted, [...ABOVE_17()].reverse())
    const down = await snapshot(h.raw)
    const reference = await open(migrationsUpTo(17))
    try {
      assert.deepEqual(down, await snapshot(reference.raw), 'after down the schema equals a database that never had 0018')
    } finally {
      await reference.close()
    }
    assert.ok(!down.catalog.columns.some((c) => c.startsWith('chat_messages.sources')))

    const u = await migrateUp(h.raw, { log: quiet })
    assert.deepEqual(u.applied, ABOVE_17())
    assert.deepEqual(await snapshot(h.raw), up)
  } finally {
    await h.close()
  }
})

test('0018 up and down are idempotent (re-running the SQL changes nothing and does not fail)', { skip: SKIP }, async () => {
  const h = await open()
  try {
    const file = fs.readdirSync(MIGRATIONS).find((f) => /^\d{4}_message_sources\.up\.sql$/.test(f))!
    const downFile = file.replace('.up.', '.down.')
    const before = await snapshot(h.raw)
    await h.raw.query(fs.readFileSync(path.join(MIGRATIONS, file), 'utf8'))
    assert.deepEqual(await snapshot(h.raw), before)
    await h.raw.query(fs.readFileSync(path.join(MIGRATIONS, downFile), 'utf8'))
    await h.raw.query(fs.readFileSync(path.join(MIGRATIONS, downFile), 'utf8'))
    await h.raw.query(fs.readFileSync(path.join(MIGRATIONS, file), 'utf8'))
    assert.deepEqual(await snapshot(h.raw), before)
  } finally {
    await h.close()
  }
})

test('sources: NULL for older rows, JSON round-trips, a value past 64 KB is refused by the database', { skip: SKIP }, async () => {
  const h = await open()
  try {
    const s = (await h.raw.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [ANA])).rows[0].id
    const legacy = (await h.raw.query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'assistant', 'antes') RETURNING sources`, [s])).rows[0]
    assert.equal(legacy.sources, null)
    const ok = (await h.raw.query(`INSERT INTO chat_messages (session_id, role, content, sources) VALUES ($1, 'assistant', 'x', $2) RETURNING sources`, [s, JSON.stringify([{ id: 'S1', n: 1, kind: 'file', title: 'a.pdf' }])])).rows[0]
    assert.equal(ok.sources[0].id, 'S1')
    const big = JSON.stringify([{ id: 'S1', title: Array.from({ length: 70000 }, (_, i) => String((i * 7919) % 10)).join('') + Math.random() }])
    await assert.rejects(h.raw.query(`INSERT INTO chat_messages (session_id, role, content, sources) VALUES ($1, 'assistant', 'x', $2)`, [s, big]), /chat_messages_sources_size|check constraint/)
  } finally {
    await h.close()
  }
})

test('RLS: a non-owner cannot read the sources of another user\'s message; the owner can', { skip: SKIP }, async () => {
  const h = await open()
  try {
    const s = (await h.raw.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [ANA])).rows[0].id
    await h.raw.query(`INSERT INTO chat_messages (session_id, role, content, sources) VALUES ($1, 'assistant', 'x', $2)`, [s, JSON.stringify([{ id: 'S1' }])])
    const mine = await asIdentity(h.app, ANA, async (c) => (await c.query(`SELECT sources FROM chat_messages WHERE session_id = $1`, [s])).rows)
    assert.equal(mine.length, 1)
    assert.equal(mine[0].sources[0].id, 'S1')
    const theirs = await asIdentity(h.app, BEA, async (c) => (await c.query(`SELECT sources FROM chat_messages WHERE session_id = $1`, [s])).rows)
    assert.deepEqual(theirs, [], 'row policies of chat_messages cover the new column')
  } finally {
    await h.close()
  }
})

test('0017 + 0018 together: down to 16 reverts both (newest first) and up re-applies both, identically', { skip: SKIP }, async () => {
  const h = await open()
  try {
    const { migrateDown, migrateUp } = await import('./db/migrate.ts')
    const up = await snapshot(h.raw)
    const d = await migrateDown(h.raw, { to: 16, log: quiet })
    assert.deepEqual(d.reverted, MIGRATIONS_ABOVE(16).reverse()) // 0018, 0017 and every later migration, newest first
    const reference = await open(migrationsUpTo(16))
    try {
      assert.deepEqual(await snapshot(h.raw), await snapshot(reference.raw), 'the schema equals a database at 0016')
    } finally {
      await reference.close()
    }
    const u = await migrateUp(h.raw, { log: quiet })
    assert.deepEqual(u.applied, MIGRATIONS_ABOVE(16))
    assert.deepEqual(await snapshot(h.raw), up)
  } finally {
    await h.close()
  }
})
