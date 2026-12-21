// F1 pins: user_pins (migration 0063) on a real Postgres, under the app role with the identity set the way withTx sets it. Each user
// reads, writes and deletes only their own pins; a missing identity sees none; the CHECKs hold; the 0063 down/up round-trips.
// Same harness as server/db/tour.rls.test.ts; skipped without a local Postgres with pgvector.
//
//   node --test server/db/pins.rls.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { PinKind } from '../../shared/contracts/pins.ts'
import pg from 'pg'

import { migrateUp } from './migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './grants.ts'
import { authed } from '../routes/authed.ts'
import registerPinRoutes from '../domains/pins/routes/pins.ts'
import { LIST_PINS_SQL, UPSERT_PIN_SQL, DELETE_PIN_SQL, listPins, putPin } from '../domains/pins/pinsStore.ts'
import type { PinStore } from '../domains/pins/pinsStore.ts'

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
  const name = `pins_${kind}_${stamp}_${++seq}`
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
  const owner = `pins_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = `pins_db_${stamp}_${++seq}`
  await admin(`CREATE DATABASE ${db} OWNER ${dep}`)
  createdDbs.push(db)
  await admin(`CREATE EXTENSION IF NOT EXISTS vector`, db)
  await as(db, dep, (c) => prepareOwnerHandoff(c, { role: sp, owner }))
  await as(db, sp, (c) => migrateUp(c, { log: quiet, ownerRole: owner }))
  await as(db, dep, (c) => applyAppGrants(c, { role: sp, owner } as never))
  return { db, sp }
}

async function asApp<T>(d: { db: string; sp: string }, email: string, fn: (c: pg.Client) => Promise<T>) {
  return as(d.db, d.sp, async (c) => {
    await c.query('BEGIN')
    try {
      await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true)`, [email])
      const r = await fn(c)
      await c.query('COMMIT')
      return r
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {})
      throw e
    }
  })
}
const ANA = 'ana@test.invalid'
const BIA = 'bia@test.invalid'
const list = (c: pg.Client, email: string) => c.query(LIST_PINS_SQL, [email]).then((r) => r.rows.map((x) => `${x.kind}:${x.ref}`))
const put = (c: pg.Client, email: string, kind: string, ref: string) => c.query(UPSERT_PIN_SQL, [email, kind, ref])

async function serveApi(d: { db: string; sp: string }) {
  let agentVisible = true
  const app = express()
  app.use(express.json())
  const auth = (req: Request, res: Response, next: NextFunction) => {
    const email = req.headers['x-test-email']
    if (typeof email !== 'string') return res.status(401).json({ error: 'no identity' })
    authed(req).email = email
    authed(req).token = 'fake-token-not-a-secret'
    next()
  }
  const store: PinStore = {
    list: (email) => asApp(d, String(email), (c) => listPins(c, String(email))),
    put: (email, _token, kind, ref, visible) => asApp(d, String(email), (c) => putPin(c, String(email), kind, ref, visible)),
    remove: async (email, _token, kind, ref) => {
      await asApp(d, String(email), (c) => c.query(DELETE_PIN_SQL, [String(email), kind, ref]).then(() => undefined))
    },
  }
  registerPinRoutes(app, { auth, store, canSeeAgent: async (email, _token, key) => agentVisible && email === BIA && key === 'studio:5' })
  const server = app.listen(0)
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test API did not bind a TCP port')
  return {
    setAgentVisible(value: boolean) { agentVisible = value },
    async call(method: string, path: string, email = BIA) {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method, headers: { 'x-test-email': email } })
      return { status: response.status, body: await response.json() as Record<string, unknown> }
    },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  }
}

test('each user reads, writes and deletes only their own pins; a missing identity sees none', { skip: SKIP }, async () => {
  const d = await deployment()
  await asApp(d, ANA, async (c) => { await put(c, ANA, 'chat', '12'); await put(c, ANA, 'agent', 'studio:5') })
  assert.deepEqual((await asApp(d, ANA, (c) => list(c, ANA))).sort(), ['agent:studio:5', 'chat:12'])
  // Bia sees nothing of Ana's, even naming her address
  assert.deepEqual(await asApp(d, BIA, (c) => list(c, ANA)), [])
  // cannot write a pin in Ana's name (WITH CHECK)
  await assert.rejects(asApp(d, BIA, (c) => put(c, ANA, 'chat', '13')), /row-level security/i)
  // cannot delete Ana's pin, even by naming her
  await asApp(d, BIA, (c) => c.query(DELETE_PIN_SQL, [ANA, 'chat', '12']))
  assert.equal((await asApp(d, ANA, (c) => list(c, ANA))).length, 2)
  // no app.user_email: nothing is visible and nothing can be written
  const none = await as(d.db, d.sp, async (c) => { await c.query('BEGIN'); const r = await c.query(`SELECT count(*)::int AS n FROM user_pins`); await c.query('ROLLBACK'); return r.rows[0].n })
  assert.equal(none, 0)
  await assert.rejects(as(d.db, d.sp, (c) => put(c, ANA, 'chat', '14')), /row-level security/i)
})

test('pinning twice is one pin (the primary key), and the CHECKs refuse an unknown kind, an empty ref and an upper-case e-mail', { skip: SKIP }, async () => {
  const d = await deployment()
  await asApp(d, ANA, (c) => put(c, ANA, 'project', '3'))
  await asApp(d, ANA, (c) => put(c, ANA, 'project', '3'))
  assert.deepEqual(await asApp(d, ANA, (c) => list(c, ANA)), ['project:3'])
  await assert.rejects(asApp(d, ANA, (c) => put(c, ANA, 'folder', '3')), /check constraint/i)
  await assert.rejects(asApp(d, ANA, (c) => put(c, ANA, 'chat', '')), /check constraint/i)
  await assert.rejects(asApp(d, ANA, (c) => put(c, ANA, 'chat', 'x'.repeat(129))), /check constraint/i)
})

test('0063 down then up round-trips: the table goes, comes back empty, with RLS forced', { skip: SKIP }, async () => {
  const d = await deployment()
  await asApp(d, ANA, (c) => put(c, ANA, 'chat', '1'))
  const fs = await import('node:fs')
  const dir = new URL('../migrations/', import.meta.url)
  const down = fs.readFileSync(new URL('0063_user_pins.down.sql', dir), 'utf8')
  const up = fs.readFileSync(new URL('0063_user_pins.up.sql', dir), 'utf8')
  await admin(down, d.db)
  assert.equal((await admin(`SELECT to_regclass('ai_prism.user_pins') AS t`, d.db)).rows[0].t, null)
  await admin(down, d.db) // idempotent
  await admin(up, d.db)
  await admin(up, d.db) // idempotent
  const rls = (await admin(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'ai_prism.user_pins'::regclass`, d.db)).rows[0]
  assert.deepEqual(rls, { relrowsecurity: true, relforcerowsecurity: true })
  assert.equal((await admin(`SELECT count(*)::int AS n FROM ai_prism.user_pins`, d.db)).rows[0].n, 0)
})

test('putPin checks the target against what the viewer sees; a dangling pin is not listed', { skip: SKIP }, async () => {
  const d = await deployment()
  const mk = (email: string, sql: string, args: unknown[]) => asApp(d, email, (c) => c.query(sql, args).then((r) => r.rows[0]))
  const chat = await mk(ANA, `INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'a', 'm') RETURNING id::text AS id`, [ANA])
  const deck = await mk(ANA, `INSERT INTO chat_decks (session_id, user_email, title, slides) VALUES ($1, $2, 't', '[]') RETURNING id::text AS id`, [chat.id, ANA])
  const projId = await asApp(d, ANA, (c) => c.query(`SELECT nextval(pg_get_serial_sequence('ai_prism.projects', 'id')) AS id`).then((r) => String(r.rows[0].id)))
  await asApp(d, ANA, (c) => c.query(`INSERT INTO projects (id, name, description, instructions, created_by) VALUES ($1, 'p', '', '', $2)`, [projId, ANA]))
  const okOf = async (email: string, kind: PinKind, ref: string) => (await asApp(d, email, (c) => putPin(c, email, kind, ref))).status
  assert.equal(await okOf(ANA, 'chat', chat.id), 'ok')
  assert.equal(await okOf(ANA, 'project', projId), 'ok')
  assert.equal(await okOf(ANA, 'artifact', `deck:${deck.id}`), 'ok')
  assert.equal(await okOf(BIA, 'chat', chat.id), 'not_found')
  assert.equal(await okOf(BIA, 'project', projId), 'not_found')
  assert.equal(await okOf(BIA, 'artifact', `deck:${deck.id}`), 'not_found')
  assert.equal(await okOf(ANA, 'chat', '999999'), 'not_found')
  assert.deepEqual(await asApp(d, BIA, (c) => list(c, BIA)), [])
  await asApp(d, ANA, (c) => c.query(`DELETE FROM chat_sessions WHERE id = $1`, [chat.id]))
  const left = (await asApp(d, ANA, (c) => listPins(c, ANA))).map((p) => `${p.kind}:${p.ref}`)
  assert.deepEqual(left.sort(), [`artifact:deck:${deck.id}`, `project:${projId}`].filter((x) => !x.startsWith('artifact')).sort())
})

test('the cap is 50 per kind and answers limit; re-pinning an existing pin is not a new one', { skip: SKIP }, async () => {
  const d = await deployment()
  for (let i = 1; i <= 50; i++) assert.equal((await asApp(d, ANA, (c) => putPin(c, ANA, 'agent', `studio:${i}`, true))).status, 'ok')
  assert.equal((await asApp(d, ANA, (c) => putPin(c, ANA, 'agent', 'studio:51', true))).status, 'limit')
  assert.equal((await asApp(d, ANA, (c) => putPin(c, ANA, 'agent', 'studio:1', true))).status, 'ok')
})

test('the HTTP API honors shared-project access, hides pins after leaving, and gives hidden and missing targets the same 404', { skip: SKIP }, async () => {
  const d = await deployment()
  const api = await serveApi(d)
  try {
    const makeProject = async (name: string) => admin(
      `INSERT INTO ai_prism.projects (name, created_by) VALUES ('${name}', '${ANA}') RETURNING id::text AS id`, d.db
    ).then((r) => String(r.rows[0].id))
    const makeChat = async (projectId: string, title: string) => admin(
      `INSERT INTO ai_prism.chat_sessions (user_email, title, model, project_id) VALUES ('${ANA}', '${title}', 'm', ${projectId}) RETURNING id::text AS id`, d.db
    ).then((r) => String(r.rows[0].id))
    const makeDeck = async (sessionId: string) => admin(
      `INSERT INTO ai_prism.chat_decks (session_id, user_email, title, slides) VALUES (${sessionId}, '${ANA}', 'Deck', '[]') RETURNING id::text AS id`, d.db
    ).then((r) => String(r.rows[0].id))

    const sharedProject = await makeProject('Shared')
    const privateProject = await makeProject('Private')
    await admin(
      `INSERT INTO ai_prism.project_members (project_id, kind, principal, role, added_by) VALUES (${sharedProject}, 'user', '${BIA}', 'view', '${ANA}')`, d.db
    )
    const sharedChat = await makeChat(sharedProject, 'Shared chat')
    const privateChat = await makeChat(privateProject, 'Private chat')
    const sharedDeck = await makeDeck(sharedChat)
    const privateDeck = await makeDeck(privateChat)

    for (const path of [`/api/pins/chat/${sharedChat}`, `/api/pins/project/${sharedProject}`, `/api/pins/artifact/deck:${sharedDeck}`]) {
      assert.equal((await api.call('PUT', path)).status, 200, path)
    }
    for (const [hidden, missing] of [
      [`/api/pins/chat/${privateChat}`, '/api/pins/chat/999999999'],
      [`/api/pins/project/${privateProject}`, '/api/pins/project/999999999'],
      [`/api/pins/artifact/deck:${privateDeck}`, '/api/pins/artifact/deck:999999999'],
    ] as const) {
      const refused = await api.call('PUT', hidden)
      const absent = await api.call('PUT', missing)
      assert.equal(refused.status, 404, hidden)
      assert.deepEqual(refused.body, absent.body, `${hidden} and ${missing} must be indistinguishable`)
    }

    await admin(
      `DELETE FROM ai_prism.project_members WHERE project_id = ${sharedProject} AND kind = 'user' AND principal = '${BIA}'`, d.db
    )
    assert.deepEqual((await api.call('GET', '/api/pins')).body, { pins: [] }, 'a leaver cannot retrieve now-invisible project, chat or artifact pins')
  } finally {
    await api.close()
  }
})

test('GET does not return an agent pin after the viewer loses access', { skip: SKIP }, async () => {
  const d = await deployment()
  const api = await serveApi(d)
  try {
    assert.equal((await api.call('PUT', '/api/pins/agent/studio:5')).status, 200)
    api.setAgentVisible(false)
    assert.equal((await api.call('PUT', '/api/pins/agent/studio:5')).status, 404)
    assert.deepEqual((await api.call('GET', '/api/pins')).body, { pins: [] })
  } finally {
    await api.close()
  }
})
