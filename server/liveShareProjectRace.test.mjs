// F2 under concurrency (ui-polish-r3 SH7, QA r1 blocker 1): a chat is EITHER in a project OR shared live, never both, whichever of the two
// transactions starts first. The rule is the database's: aipj_session_guard (project attach) and a trigger on shares (live create) take a
// lock on the SAME chat row, so the second one waits for the first to commit and then sees its result. Two interleavings, each with the
// real statements of the app role (not the app code), on two connections:
//
//   share first   the live share is inserted (uncommitted); the attach UPDATE must wait; after the share commits the attach is refused
//   attach first  the attach UPDATE ran (uncommitted); the live share INSERT must wait; after the attach commits the share is refused
//
// "Wait" is checked by outcome, never by time: the second statement is started, the first transaction commits, and the final state must
// hold the invariant (exactly one access model) with one of the two refused (23514). Without the lock both commit.
//
//   node --test server/liveShareProjectRace.test.mjs
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')
const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_PGVECTOR = '1'

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const OWNER = `race-owner-${stamp}@test.invalid`
const RECIPIENT = `race-recipient-${stamp}@test.invalid`
const DB = `sh7_race_${stamp}`
const quiet = { log() {}, warn() {}, info() {}, error() {} }
const opts = (database, user = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${e.code || e.message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false

let raw, a, b, projectId
before(async () => {
  if (SKIP) return
  const admin = new pg.Client(opts(ADMIN_DB))
  await admin.connect()
  await admin.query(`CREATE DATABASE ${DB}`)
  await admin.end()
  const setup = new pg.Client(opts(DB))
  await setup.connect()
  try {
    const hasRole = await setup.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await setup.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    const { migrateUp } = await import('./db/migrate.ts')
    const { applyAppGrants } = await import('./db/grants.ts')
    await migrateUp(setup, { log: quiet })
    await applyAppGrants(setup, { role: APP_ROLE, log: quiet })
  } finally {
    await setup.end().catch(() => {})
  }
  raw = new pg.Client(opts(DB))
  a = new pg.Client(opts(DB, APP_ROLE))
  b = new pg.Client(opts(DB, APP_ROLE))
  await Promise.all([raw.connect(), a.connect(), b.connect()])
  await Promise.all([raw, a, b].map((c) => c.query(`SET search_path TO ai_prism, public`)))
  await raw.query(`INSERT INTO app_settings (key, value, updated_by_hash) VALUES ('sharing', '{"live":"on"}', 'test')`)
  projectId = (await raw.query(`INSERT INTO projects (name, created_by) VALUES ('P', $1) RETURNING id`, [OWNER])).rows[0].id
})

after(async () => {
  await Promise.all([a, b, raw].map((c) => c?.end().catch(() => {})))
  if (SKIP) return
  const admin = new pg.Client(opts(ADMIN_DB))
  try {
    await admin.connect()
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [DB])
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`)
  } finally {
    await admin.end().catch(() => {})
  }
})

const begin = async (c) => {
  await c.query('BEGIN')
  await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.user_groups', '[]', true)`, [OWNER])
}
const newChat = async () => (await raw.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'race', 'm') RETURNING id`, [OWNER])).rows[0].id
let n = 0
const token = () => `Q${String(++n).padStart(4, '0')}${stamp}`.padEnd(22, 'x').slice(0, 22)

const attachSql = (sid) => [`UPDATE chat_sessions SET project_id = $1, updated_at = now() WHERE id = $2 AND user_email = $3 AND project_id IS NULL`, [projectId, sid, OWNER]]
async function insertLiveShare(c, sid) {
  const id = (await c.query(
    `INSERT INTO shares (token, mode, kind, session_id, title, created_by, expires_at) VALUES ($1, 'live', 'chat', $2, 'race', $3, now() + interval '1 day') RETURNING id`,
    [token(), sid, OWNER]
  )).rows[0].id
  await c.query(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, 'view', $3)`, [id, RECIPIENT, OWNER])
}

/** Starts `fn` without awaiting; resolves to { ok } or { code } when it settles. */
const settle = (p) => p.then(() => ({ ok: true }), (e) => ({ ok: false, code: e.code, message: e.message }))
/** Waits for the second transaction to reach the conflicting chat-row lock. */
async function waitForLockWait(client, action) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const row = (await raw.query(
      `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`,
      [client.processID]
    )).rows[0]
    if (row?.wait_event_type === 'Lock') return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`${action} did not reach the conflicting chat-row lock`)
}

async function finalState(sid) {
  return (await raw.query(
    `SELECT s.project_id,
            EXISTS (SELECT 1 FROM shares sh WHERE sh.session_id = s.id AND sh.mode = 'live' AND sh.revoked_at IS NULL AND sh.expires_at > now()) AS live
       FROM chat_sessions s WHERE s.id = $1`,
    [sid]
  )).rows[0]
}
const assertOneModel = (st, why) => assert.ok(!(st.project_id != null && st.live), `${why}: the chat is in a project AND shared live`)

test('F2 race, share first: the attach waits for the live share and is then refused; the chat stays personal and shared', { skip: SKIP }, async () => {
  const sid = await newChat()
  await begin(b)
  await insertLiveShare(b, sid) // uncommitted
  await begin(a)
  const attach = settle(a.query(...attachSql(sid))) // must wait on the chat row the share holds
  await waitForLockWait(a, 'attach')
  await b.query('COMMIT')
  const r = await attach
  await a.query(r.ok ? 'COMMIT' : 'ROLLBACK')
  const st = await finalState(sid)
  assertOneModel(st, 'share first')
  assert.equal(r.ok, false, 'the attach was refused after the share committed')
  assert.equal(r.code, '23514', r.message)
  assert.equal(st.live, true)
  assert.equal(st.project_id, null)
})

test('F2 race, attach first: the live share waits for the attach and is then refused; the chat stays in the project, unshared', { skip: SKIP }, async () => {
  const sid = await newChat()
  await begin(a)
  await a.query(...attachSql(sid)) // uncommitted: the guard saw no share
  await begin(b)
  const share = settle(insertLiveShare(b, sid)) // must wait on the chat row the attach holds
  await waitForLockWait(b, 'share')
  await a.query('COMMIT')
  const r = await share
  await b.query(r.ok ? 'COMMIT' : 'ROLLBACK')
  const st = await finalState(sid)
  assertOneModel(st, 'attach first')
  assert.equal(r.ok, false, 'the live share was refused after the attach committed')
  assert.equal(r.code, '23514', r.message)
  assert.equal(st.live, false)
  assert.notEqual(st.project_id, null)
})

test('F2 sequential: either order alone still works (a share on a project chat is refused, an attach of a shared chat is refused, snapshot shares never block)', { skip: SKIP }, async () => {
  const shared = await newChat()
  await begin(b)
  await insertLiveShare(b, shared)
  await b.query('COMMIT')
  await begin(a)
  const r = await settle(a.query(...attachSql(shared)))
  await a.query('ROLLBACK')
  assert.deepEqual([r.ok, r.code], [false, '23514'])
  const inProject = await newChat()
  await raw.query(`INSERT INTO project_members (project_id, kind, principal, role) VALUES ($1, 'user', $2, 'owner') ON CONFLICT DO NOTHING`, [projectId, OWNER])
  await begin(a)
  await a.query(...attachSql(inProject))
  await a.query('COMMIT')
  await begin(b)
  const s = await settle(insertLiveShare(b, inProject))
  await b.query('ROLLBACK')
  assert.deepEqual([s.ok, s.code], [false, '23514'], 'a live share of a project chat is refused by the database (D88)')
  const snap = await newChat()
  await begin(b)
  await b.query(
    `INSERT INTO shares (token, mode, kind, session_id, title, created_by, expires_at, snapshot) VALUES ($1, 'snapshot', 'chat', $2, 't', $3, now() + interval '1 day', '{"v":1,"messages":[],"artifacts":[],"images":[]}'::jsonb)`,
    [token(), snap, OWNER]
  )
  await b.query('COMMIT')
  await begin(a)
  await a.query(...attachSql(snap))
  await a.query('COMMIT')
  assert.notEqual((await finalState(snap)).project_id, null, 'a snapshot is a copy: it does not block the move')
})
