// SH3 QA r1: the artifact.delete audit row, proven under the shape of a real deployment: the migrations run by a NON-superuser table
// owner (so FORCE row level security binds the SECURITY DEFINER trigger function too), the app as the service-principal role.
//   - a delete by the chat's creator writes ONE row through the trigger (the policy admits it inside the trigger only);
//   - a direct INSERT of artifact.delete by the app role is refused, even for an artifact that exists;
//   - a rolled-back delete and a chat cascade write none.
// Skipped without a local Postgres with pgvector.
//
//   node --test server/artifactAudit.rls.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'

import { migrateUp } from './migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './grants.ts'
import { deleteArtifactTx } from './artifacts.ts'

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
const ADMIN_DB = env.PGDATABASE || 'ai_prism'
const SUPERUSER = env.PGUSER
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const createdDbs: string[] = []
const createdRoles: string[] = []
let seq = 0
const opts = (database: string, user: string = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason(): Promise<string | null> {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string }).code || (e as Error).message})`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false

async function admin(sql: string, database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql)
  } finally {
    await c.end().catch(() => {})
  }
}
async function role(kind: string, extra = '') {
  const name = `aa_${kind}_${stamp}_${++seq}`
  await admin(`CREATE ROLE ${name} LOGIN PASSWORD '${env.PGPASSWORD}' ${extra}`)
  createdRoles.push(name)
  return name
}
async function as<T>(database: string, user: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client(opts(database, user))
  await c.connect()
  try {
    await c.query(`SET search_path TO ai_prism, public`)
    return await fn(c)
  } finally {
    await c.end().catch(() => {})
  }
}
const quiet = { log() {}, warn() {}, info() {}, error() {}, debug() {} }

after(async () => {
  if (SKIP) return
  for (const db of createdDbs) {
    await admin(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`).catch(() => {})
    await admin(`DROP DATABASE IF EXISTS ${db}`).catch(() => {})
  }
  for (const r of createdRoles.reverse()) await admin(`DROP ROLE IF EXISTS ${r}`).catch(() => {})
})

async function deployment() {
  const dep = await role('dep', 'CREATEROLE')
  const sp = await role('sp')
  const owner = `aa_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = `aa_db_${stamp}_${++seq}`
  await admin(`CREATE DATABASE ${db} OWNER ${dep}`)
  createdDbs.push(db)
  await admin(`CREATE EXTENSION IF NOT EXISTS vector`, db)
  await as(db, dep, (c) => prepareOwnerHandoff(c, { role: sp, owner }))
  await as(db, sp, (c) => migrateUp(c, { log: quiet, ownerRole: owner }))
  await as(db, dep, (c) => applyAppGrants(c, { role: sp, owner } as any))
  return { db, sp }
}


async function asApp<T>(d: { db: string; sp: string }, email: string, fn: (c: pg.Client) => Promise<T>, { commit = true } = {}) {
  return as(d.db, d.sp, async (c) => {
    await c.query('BEGIN')
    try {
      await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.user_groups', '[]', true)`, [email])
      const r = await fn(c)
      await c.query(commit ? 'COMMIT' : 'ROLLBACK')
      return r
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {})
      throw e
    }
  })
}
const ALICE = 'alice@test.invalid'
const rows = (d: { db: string }) => as(d.db, SUPERUSER, async (c) => (await c.query(`SELECT actor_hash, target, details FROM admin_audit WHERE action = 'artifact.delete' ORDER BY id`)).rows)

async function seed(d: { db: string; sp: string }) {
  return asApp(d, ALICE, async (c) => {
    const s = (await c.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [ALICE])).rows[0].id
    const k = (await c.query(`INSERT INTO chat_decks (session_id, user_email, title) VALUES ($1, $2, 'd') RETURNING id`, [s, ALICE])).rows[0].id
    return { s: String(s), deck: String(k) }
  })
}

test('under a non-superuser owner: the creator\'s delete writes ONE audit row via the trigger; a direct INSERT is refused', { skip: SKIP }, async () => {
  const d = await deployment()
  const f = await seed(d)
  await assert.rejects(
    asApp(d, ALICE, (c) => c.query(`INSERT INTO admin_audit (actor_hash, action, target, details) VALUES ('h', 'artifact.delete', $1, '{}')`, [`artifact:deck:${f.deck}`])),
    /row-level security|permission denied/i
  )
  assert.deepEqual(await rows(d), [])
  const res = await asApp(d, ALICE, (c) => deleteArtifactTx(c, ALICE, 'deck', f.deck))
  assert.deepEqual(res, { status: 'deleted' })
  const got = await rows(d)
  assert.equal(got.length, 1)
  assert.equal(got[0].target, `artifact:deck:${f.deck}`)
  assert.deepEqual(got[0].details, {})
  assert.match(got[0].actor_hash, /^(h2:)?[0-9a-f]{12}$/)
  assert.ok(!JSON.stringify(got).includes(ALICE))
})

test('under a non-superuser owner: a rolled-back delete and a chat cascade write no row; a delete without an actor writes none', { skip: SKIP }, async () => {
  const d = await deployment()
  const f = await seed(d)
  await asApp(d, ALICE, (c) => deleteArtifactTx(c, ALICE, 'deck', f.deck), { commit: false })
  assert.deepEqual(await rows(d), [])
  await asApp(d, ALICE, (c) => c.query(`DELETE FROM chat_decks WHERE id = $1`, [f.deck])) // no app.artifact_audit_actor
  assert.deepEqual(await rows(d), [])
  const g = await seed(d)
  await asApp(d, ALICE, (c) => c.query(`DELETE FROM chat_sessions WHERE id = $1`, [g.s])) // cascades to the deck
  assert.deepEqual(await rows(d), [])
})
