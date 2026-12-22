// v2-scope w1-confidence (AC4): migration 0033 (user_preferences) and GET/PUT /api/preferences against a scratch Postgres, under the
// app role (RLS on). Proves: showConfidence defaults to ON (no row), a PUT persists it, it is the caller's alone (IDOR: B never sees or
// changes A's), the value must be a boolean, and the table is owner-only under row-level security.
// No Postgres with pgvector -> skipped.
//
//   node --test server/preferences.db.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import pg from 'pg'
import { authed } from './routes/authed.ts'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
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
env.APP_AUDIT_HASH_KEY = ['w1c', 'test', 'key', 'not-a-secret'].join('-')
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const A = `w1c-a-${stamp}@test.invalid`
const B = `w1c-b-${stamp}@test.invalid`
const TOK_A = 'tok-a-not-a-secret'
const TOK_B = 'tok-b-not-a-secret'
const quiet = { log() {}, warn() {}, info() {}, error() {}, debug() {} }
const opts = (database: string | undefined) => ({ host: env.PGHOST, port: Number(env.PGPORT), user: SUPERUSER, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason(): Promise<string | null> {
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

async function superuser(sql: string, params: unknown[] = [], database: string | undefined = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}

const DB = `w1c_prefs_${stamp}`
if (!SKIP) {
  await superuser(`CREATE DATABASE ${DB}`)
  const c = new pg.Client(opts(DB))
  await c.connect()
  try {
    if (!(await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])).rows.length && APP_ROLE === 'ai_prism_app') {
      await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    }
    const { migrateUp } = await import('./db/migrate.ts')
    const { applyAppGrants } = await import('./db/grants.ts')
    await migrateUp(c, { log: quiet })
    await applyAppGrants(c, { role: APP_ROLE, log: quiet } as any) // any: JS option bag
  } finally {
    await c.end().catch(() => {})
  }
  env.PGDATABASE = DB
  env.PGUSER = APP_ROLE
}

after(async () => {
  if (SKIP) return
  const db = await import('./db/pool.ts')
  await (db as any).closePool?.().catch?.(() => {})
  await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB}' AND pid <> pg_backend_pid()`).catch(() => {})
  await superuser(`DROP DATABASE IF EXISTS ${DB}`).catch(() => {})
})

function asWho(email: string, token: string) {
  return (req: Request, _res: Response, next: NextFunction) => {
    authed(req).email = email
    authed(req).token = token
    next()
  }
}
async function serve(email: string, token: string) {
  const { default: register } = await import('./routes/preferences.ts')
  const app = express()
  app.use(express.json())
  register(app, { auth: asWho(email, token) })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let parsed: unknown = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      /* the JSON parser's own HTML error page: only the status matters */
    }
    return { status: res.status, body: parsed }
  }
  return { call, close: () => new Promise((r) => server.close(r)) }
}

test('AC4 showConfidence defaults to ON, a PUT persists it, ON restores it', { skip: SKIP }, async () => {
  const a = await serve(A, TOK_A)
  try {
    assert.deepEqual((await a.call('GET', '/api/preferences')).body, { showConfidence: true })
    assert.deepEqual((await a.call('PUT', '/api/preferences', { showConfidence: false })).body, { showConfidence: false })
    assert.deepEqual((await a.call('GET', '/api/preferences')).body, { showConfidence: false })
    assert.deepEqual((await a.call('PUT', '/api/preferences', { showConfidence: true })).body, { showConfidence: true })
    assert.deepEqual((await a.call('GET', '/api/preferences')).body, { showConfidence: true })
  } finally {
    await a.close()
  }
})

test('AC4 the preference is the caller\'s alone (IDOR): B neither sees nor changes A\'s', { skip: SKIP }, async () => {
  const a = await serve(A, TOK_A)
  const b = await serve(B, TOK_B)
  try {
    await a.call('PUT', '/api/preferences', { showConfidence: false })
    assert.deepEqual((await b.call('GET', '/api/preferences')).body, { showConfidence: true }, 'B still has the default')
    await b.call('PUT', '/api/preferences', { showConfidence: true })
    assert.deepEqual((await a.call('GET', '/api/preferences')).body, { showConfidence: false }, 'B\'s write did not touch A')
    const rows = (await superuser(`SELECT user_email FROM ai_prism.user_preferences ORDER BY user_email`, [], DB)).rows.map((r) => r.user_email)
    assert.deepEqual(rows, [A, B].sort())
  } finally {
    await a.close()
    await b.close()
  }
})

test('AC4 a non-boolean value is a 400 and changes nothing', { skip: SKIP }, async () => {
  const a = await serve(A, TOK_A)
  try {
    await a.call('PUT', '/api/preferences', { showConfidence: false })
    for (const bad of [{ showConfidence: 'no' }, { showConfidence: 0 }, { showConfidence: null }, {}]) {
      const r = await a.call('PUT', '/api/preferences', bad)
      assert.equal(r.status, 400, JSON.stringify(bad))
    }
    assert.deepEqual((await a.call('GET', '/api/preferences')).body, { showConfidence: false })
  } finally {
    await a.close()
  }
})

test('AC4 user_preferences is owner-only under RLS (ENABLE + FORCE)', { skip: SKIP }, async () => {
  const r = await superuser(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'ai_prism.user_preferences'::regclass`, [], DB)
  assert.deepEqual(r.rows[0], { relrowsecurity: true, relforcerowsecurity: true })
})
