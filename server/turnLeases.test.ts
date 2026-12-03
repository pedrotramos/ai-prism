// versioning-v2: server/turnLeases.ts, the turn's lease registry: ONE lease per (turn, artifact), taken before any model spend (the update_* tools),
// renewed every 30 s while the turn runs, handed to the commit as the holder, and given back in `finally` (idempotent). It announces the phase on the
// turn's SSE stream: artifact_phase { artifactKind, artifactId, phase, versionNo } when it takes a lease and again (idle) when it gives it back.
//
// Scratch database migrated as the owner, db.ts connected as the app role. No Postgres with pgvector -> skipped.
//
//   node --test server/turnLeases.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')

const env = process.env
env.PGHOST ||= '127.0.0.1'
env.PGPORT ||= '55432'
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
env.LOCAL_PGVECTOR = '1'
env.PG_POOL_IDLE_TIMEOUT_MS = '1000'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const A = `tl-a-${stamp}@test.invalid`
const B = `tl-b-${stamp}@test.invalid`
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

let DB = ''
let raw: pg.Client
if (!SKIP) {
  DB = `tl_db_${stamp}`
  const s = new pg.Client(opts(ADMIN_DB))
  await s.connect()
  await s.query(`CREATE DATABASE ${DB}`)
  await s.end()
  const c = new pg.Client(opts(DB))
  await c.connect()
  const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
  if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
  const { migrateUp } = await import('./db/migrate.ts')
  const { applyAppGrants } = await import('./db/grants.ts')
  await migrateUp(c, { log: quiet })
  await applyAppGrants(c, { role: APP_ROLE, log: quiet } as any) // any: the JS option bag is typed only from its destructure defaults
  await c.end()
  raw = new pg.Client(opts(DB))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  env.PGDATABASE = DB
  env.PGUSER = APP_ROLE
}
const lease = await import('./artifactLease.ts')
const dbmod = await import('./db.ts')
const { withTx } = await import('./db/pool.ts')

after(async () => {
  await raw?.end().catch(() => {})
  if (SKIP) return
  const s = new pg.Client(opts(ADMIN_DB))
  await s.connect()
  await s.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB}' AND pid <> pg_backend_pid()`).catch(() => {})
  await s.query(`DROP DATABASE IF EXISTS ${DB}`).catch(() => {})
  await s.end()
})

const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows
async function seed(table: 'chat_decks' | 'chat_documents', owner = A): Promise<string> {
  const sid = (await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [owner]))[0].id
  const sql = table === 'chat_decks'
    ? `INSERT INTO chat_decks (session_id, user_email, title, slides) VALUES ($1, $2, 'T', '[{"n":1}]'::jsonb) RETURNING id`
    : `INSERT INTO chat_documents (session_id, user_email, title, markdown) VALUES ($1, $2, 'T', 'x') RETURNING id`
  return String((await q(sql, [sid, owner]))[0].id)
}
const claimRow = async (table: string, id: string) => (await q(`SELECT tweak_claim, tweak_claim_until, version_phase FROM ${table} WHERE id = $1`, [id]))[0]
const { createTurnLeases } = await import('./turnLeases.ts')

test('acquire takes ONE lease per (turn, artifact) before any spend, announces generating with the version, and a second acquire returns the same lease', { skip: SKIP }, async () => {
  const id = await seed('chat_decks')
  const events: any[] = []
  const leases = createTurnLeases({ email: A, token: 'tok', send: (e: any) => events.push(e) })
  const got = await leases.acquire('deck', id)
  assert.ok(got && 'lease' in got, JSON.stringify(got))
  assert.equal((await claimRow('chat_decks', id)).tweak_claim, got.lease.claim)
  assert.equal((await claimRow('chat_decks', id)).version_phase, 'generating')
  assert.deepEqual(events, [{ type: 'artifact_phase', artifactKind: 'deck', artifactId: id, phase: 'generating', versionNo: 1 }])
  const again = await leases.acquire('deck', id)
  assert.ok(again && 'lease' in again)
  assert.equal(again.lease.claim, got.lease.claim, 'the same lease: two update_deck calls in one turn take one')
  assert.equal(events.length, 1, 'announced once')
  assert.equal(leases.get('deck', id)?.claim, got.lease.claim)
  assert.equal(leases.get('deck', '999'), null)
  await leases.releaseAll()
})

test('another holder: acquire is busy with the phase and retryAfterMs, nothing is taken or announced; a stranger\'s or a missing artifact is null', { skip: SKIP }, async () => {
  const id = await seed('chat_documents')
  await q(`UPDATE chat_documents SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '60 seconds', version_phase = 'reviewing' WHERE id = $1`, [id])
  const events: any[] = []
  const leases = createTurnLeases({ email: A, token: 'tok', send: (e: any) => events.push(e) })
  const busy = await leases.acquire('document', id)
  assert.ok(busy && 'busy' in busy, JSON.stringify(busy))
  assert.equal(busy.phase, 'reviewing')
  assert.ok(busy.retryAfterMs > 30_000 && busy.retryAfterMs <= 60_000)
  assert.deepEqual(events, [])
  assert.equal(leases.get('document', id), null)
  const other = createTurnLeases({ email: B, token: 'tok', send: () => {} })
  assert.equal(await other.acquire('document', id), null, 'a stranger')
  assert.equal(await leases.acquire('document', '999999999'), null, 'missing')
})

test('releaseAll gives every lease back, announces idle once per artifact, and is idempotent; the lease is renewed while held and never after', { skip: SKIP }, async () => {
  const d = await seed('chat_decks')
  const x = await seed('chat_documents')
  const events: any[] = []
  const leases = createTurnLeases({ email: A, token: 'tok', send: (e: any) => events.push(e), renewEveryMs: 50 })
  assert.ok('lease' in ((await leases.acquire('deck', d)) as any))
  assert.ok('lease' in ((await leases.acquire('document', x)) as any))
  await q(`UPDATE chat_decks SET tweak_claim_until = now() + interval '5 seconds' WHERE id = $1`, [d])
  await new Promise((r) => setTimeout(r, 400))
  const renewed = (await claimRow('chat_decks', d)).tweak_claim_until
  assert.ok(new Date(renewed).getTime() > Date.now() + 60_000, 'renewed to a fresh lease while the turn runs')
  await leases.releaseAll()
  await leases.releaseAll()
  for (const [t, id] of [['chat_decks', d], ['chat_documents', x]] as const) {
    const r = await claimRow(t, id)
    assert.equal(r.tweak_claim, null)
    assert.equal(r.version_phase, 'idle')
  }
  assert.deepEqual(events.filter((e) => e.phase === 'idle').map((e) => [e.artifactKind, e.artifactId]).sort(), [['deck', d], ['document', x]].sort())
  assert.equal(leases.get('deck', d), null, 'forgotten after release')
  // no renewal after release: a later holder's lease is not extended by the dead keeper
  await q(`UPDATE chat_decks SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '5 seconds' WHERE id = $1`, [d])
  const t1 = (await claimRow('chat_decks', d)).tweak_claim_until
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(String((await claimRow('chat_decks', d)).tweak_claim_until), String(t1))
})

test('a lost lease (a successor took the artifact after a lapse) is not renewed, not released over the successor and does not throw', { skip: SKIP }, async () => {
  const id = await seed('chat_decks')
  const leases = createTurnLeases({ email: A, token: 'tok', send: () => {}, renewEveryMs: 50 })
  assert.ok('lease' in ((await leases.acquire('deck', id)) as any))
  await q(`UPDATE chat_decks SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '90 seconds' WHERE id = $1`, [id])
  const successor = (await claimRow('chat_decks', id)).tweak_claim
  await new Promise((r) => setTimeout(r, 300))
  await leases.releaseAll()
  assert.equal((await claimRow('chat_decks', id)).tweak_claim, successor, 'the successor\'s lease survived')
})
