// SEC-D C-06 (migration 0064) on a real Postgres: mcp_tool_approvals is owner-only (RLS), a decision is one conditional UPDATE (owner, nonce hash,
// pending, unexpired), and the admin's per-tool class override is written with the admin flag and audited.
// Same harness as server/domains/mcp/mcpApps.rls.test.ts; skipped without a local Postgres with pgvector.
//
//   node --test server/db/mcpApprovals.rls.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'

import { migrateUp } from './migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './grants.ts'
import { DECIDE_SQL } from './mcpApprovals.ts'
import { hashNonce } from '../domains/mcp/mcpApproval.ts'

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
  const name = `mwa_${kind}_${stamp}_${++seq}`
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
  const owner = `mwa_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = `mwa_db_${stamp}_${++seq}`
  await admin(`CREATE DATABASE ${db} OWNER ${dep}`)
  createdDbs.push(db)
  await admin(`CREATE EXTENSION IF NOT EXISTS vector`, db)
  await as(db, dep, (c) => prepareOwnerHandoff(c, { role: sp, owner }))
  await as(db, sp, (c) => migrateUp(c, { log: quiet, ownerRole: owner }))
  await as(db, dep, (c) => applyAppGrants(c, { role: sp, owner } as any))
  return { db, sp }
}

// writeExternalAssetOrigins uses withTx (the pooled app identity); the RLS proof drives the same SQL through the SP role with
// the identity set the way withTx sets it.
async function asApp<T>(d: { db: string; sp: string }, who: { email: string; admin: boolean }, fn: (c: pg.Client) => Promise<T>) {
  return as(d.db, d.sp, async (c) => {
    await c.query('BEGIN')
    try {
      await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true)`, [who.email, who.admin ? 'on' : 'off'])
      const r = await fn(c)
      await c.query('COMMIT')
      return r
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {})
      throw e
    }
  })
}
const WRITE_SQL = `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ($1, $2::jsonb, 'h', NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`


const INSERT_SQL = `INSERT INTO mcp_tool_approvals (owner_email, tool_call_id, server, tool, nonce_hash, expires_at) VALUES ($1, 'c1', 'x', 'create_issue', $2, now() + $3::interval) RETURNING id`

test('0064: a user reads and decides only their own approval; another user sees nothing and changes nothing', { skip: SKIP }, async () => {
  const d = await deployment()
  const ana = { email: 'ana@test.invalid', admin: false }
  const bob = { email: 'bob@test.invalid', admin: false }
  const id = (await asApp(d, ana, (c) => c.query(INSERT_SQL, [ana.email, hashNonce('n-ana'), '1 minute']))).rows[0].id
  assert.equal((await asApp(d, ana, (c) => c.query(`SELECT 1 FROM mcp_tool_approvals WHERE id = $1`, [id]))).rowCount, 1)
  assert.equal((await asApp(d, bob, (c) => c.query(`SELECT 1 FROM mcp_tool_approvals WHERE id = $1`, [id]))).rowCount, 0, 'invisible to another user')
  assert.equal((await asApp(d, bob, (c) => c.query(DECIDE_SQL, [id, ana.email, hashNonce('n-ana'), 'approved']))).rowCount, 0, 'even naming the owner and holding the nonce')
  await assert.rejects(asApp(d, bob, (c) => c.query(INSERT_SQL, [ana.email, hashNonce('x'), '1 minute'])), /row-level security/i, 'no row on another user\'s behalf')
  assert.equal((await asApp(d, ana, (c) => c.query(`SELECT state FROM mcp_tool_approvals WHERE id = $1`, [id]))).rows[0].state, 'pending')
})

test('0064: the decision needs the right nonce, works once, and not after the deadline', { skip: SKIP }, async () => {
  const d = await deployment()
  const ana = { email: 'ana@test.invalid', admin: false }
  const mk = async (ttl: string) => (await asApp(d, ana, (c) => c.query(INSERT_SQL, [ana.email, hashNonce('good'), ttl]))).rows[0].id
  const id = await mk('1 minute')
  assert.equal((await asApp(d, ana, (c) => c.query(DECIDE_SQL, [id, ana.email, hashNonce('bad'), 'approved']))).rowCount, 0, 'wrong nonce')
  assert.equal((await asApp(d, ana, (c) => c.query(DECIDE_SQL, [id, ana.email, hashNonce('good'), 'approved']))).rowCount, 1)
  assert.equal((await asApp(d, ana, (c) => c.query(DECIDE_SQL, [id, ana.email, hashNonce('good'), 'denied']))).rowCount, 0, 'a nonce is single use')
  assert.equal((await asApp(d, ana, (c) => c.query(`SELECT state FROM mcp_tool_approvals WHERE id = $1`, [id]))).rows[0].state, 'approved')
  const late = await mk('-1 second')
  assert.equal((await asApp(d, ana, (c) => c.query(DECIDE_SQL, [late, ana.email, hashNonce('good'), 'approved']))).rowCount, 0, 'after the deadline')
})

test('0064: tool_classes is admin-written (RLS) and starts empty; a non-admin cannot set it', { skip: SKIP }, async () => {
  const d = await deployment()
  const adm = { email: 'ana@test.invalid', admin: true }
  const user = { email: 'bob@test.invalid', admin: false }
  const SET = `INSERT INTO app_mcp_catalog (service_name, hidden, tool_classes) VALUES ('svc', false, '{"create_issue":"write"}'::jsonb) ON CONFLICT (service_name) DO UPDATE SET tool_classes = EXCLUDED.tool_classes`
  await assert.rejects(asApp(d, user, (c) => c.query(SET)), /row-level security|permission denied/i)
  await asApp(d, adm, (c) => c.query(SET))
  const read = await asApp(d, user, (c) => c.query(`SELECT tool_classes FROM app_mcp_catalog WHERE service_name = 'svc'`))
  assert.deepEqual(read.rows[0].tool_classes, { create_issue: 'write' }, 'everyone reads it: the turn needs it')
  const fresh = await asApp(d, adm, (c) => c.query(`INSERT INTO app_mcp_catalog (service_name) VALUES ('svc2') RETURNING tool_classes`))
  assert.deepEqual(fresh.rows[0].tool_classes, {})
})
