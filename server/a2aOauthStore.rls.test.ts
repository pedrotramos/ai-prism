// agents-t11 (design-agents §6.3): the storage of the per-user OAuth of A2A agents on a real Postgres as the non-owner app role.
//   - a provider is one `app_settings` row: everyone reads it, only an admin writes it, and the write is ONE transaction with its admin_audit row
//     (no secret value in either); a row that no longer validates is skipped, never trusted;
//   - the user's tokens are her own rows of user_oauth_tokens (RLS), only ever ciphertext; Disconnect deletes hers and nobody else's;
//   - a refresh (which names no subject) keeps the subject hash the authorization stored.
// Skipped without a local Postgres with pgvector.
//
//   node --test server/a2aOauthStore.rls.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'

import { migrateUp, migrateDown } from './db/migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './db/grants.ts'
import * as cat from './db/agentCatalog.ts'
import { createOAuthStore, createProviderStore } from './db/a2aOauthStore.ts'
import { insertOwnedToolCalls } from './ownerScopedWrites.ts'
import { fetchActiveMessages } from './db/messages.ts'
import type { Tx } from './db/studioAgentsApi.ts'

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../tests/helpers/requirePgPort.mjs'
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
  const name = `sac_${kind}_${stamp}_${++seq}`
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

// grants=false keeps the owner hand-off open, so this identity can still migrate down and up (after applyAppGrants it cannot act as the owner)
async function deployment(grants = true) {
  const dep = await role('dep', 'CREATEROLE')
  const sp = await role('sp')
  const owner = `sac_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = `sac_db_${stamp}_${++seq}`
  await admin(`CREATE DATABASE ${db} OWNER ${dep}`)
  createdDbs.push(db)
  await admin(`CREATE EXTENSION IF NOT EXISTS vector`, db)
  await as(db, dep, (c) => prepareOwnerHandoff(c, { role: sp, owner }))
  await as(db, sp, (c) => migrateUp(c, { log: quiet, ownerRole: owner }))
  if (grants) await as(db, dep, (c) => applyAppGrants(c, { role: sp, owner } as any))
  return { db, sp, owner, dep }
}
type Dep = Awaited<ReturnType<typeof deployment>>
type Who = { email: string; groups?: string[]; admin?: boolean }

// the identity is set the way withTx sets it (app.user_email / app.user_groups / app.is_admin), per transaction
async function asApp<T>(d: Dep, who: Who, fn: (c: pg.Client) => Promise<T>) {
  return as(d.db, d.sp, async (c) => {
    await c.query('BEGIN')
    try {
      await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true), set_config('app.user_groups', $3, true)`, [
        who.email,
        who.admin ? 'on' : 'off',
        JSON.stringify(who.groups || []),
      ])
      const r = await fn(c)
      await c.query('COMMIT')
      return r
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {})
      throw e
    }
  })
}
async function denied(p: Promise<unknown>) {
  await assert.rejects(p, /row-level security|permission denied|violates|not allowed|immutable/i)
}

const ANA: Who = { email: 'ana@test.invalid' }
const BOB: Who = { email: 'bob@test.invalid' }
const ADM: Who = { email: 'adm@test.invalid', admin: true }
const NOID: Who = { email: '' }
const rowsOf = async (d: Dep, who: Who, sql: string, args: unknown[] = []) => (await asApp(d, who, (c) => c.query(sql, args))).rows
const KEY = Buffer.alloc(32, 7)
const tok = (tag: string) => ['at', tag, 'zq', String(Math.floor(Math.random() * 1e9))].join('_')

/** the store's own Tx, running as the app role with the identity set the way withTx sets it */
const txFor = (d: Dep): Tx => (who, fn, o) => asApp(d, { email: who.email, admin: o?.admin === true }, fn as any) as any
const provider = (over: Record<string, unknown> = {}) => ({ id: 'crm', displayName: 'CRM', authorizeUrl: 'https://login.example.com/authorize', tokenUrl: 'https://login.example.com/token', clientId: 'prism', scopes: ['read'], hostPatterns: ['api.crm.example.com'], clientSecretRef: 'main.agents.crm_secret', clientAuth: 'post' as const, ...over })

test('providers: everyone reads, an admin writes, and the write and its audit row are one transaction with no secret in them', { skip: SKIP }, async () => {
  const d = await deployment()
  const store = createProviderStore(txFor(d))
  await store.put({ email: ADM.email, token: 't' }, provider())
  assert.deepEqual((await store.list({ email: ANA.email, token: 't' })).map((p) => p.id), ['crm'])
  assert.equal((await store.get({ email: BOB.email, token: 't' }, 'crm'))?.clientSecretRef, 'main.agents.crm_secret')
  assert.equal(await store.get({ email: BOB.email, token: 't' }, 'nope'), null)
  const audit = (await admin(`SELECT action, target, details::text AS d FROM ai_prism.admin_audit WHERE action LIKE 'a2a_oauth_provider.%' ORDER BY id`, d.db)).rows
  assert.deepEqual(audit.map((r: any) => [r.action, r.target]), [['a2a_oauth_provider.upsert', 'crm']])
  assert.ok(!audit[0].d.includes('main.agents.crm_secret'), 'not even the reference is in the trail: a flag only')
  // an update replaces, it does not duplicate
  await store.put({ email: ADM.email, token: 't' }, provider({ displayName: 'CRM 2' }))
  assert.equal((await store.list({ email: ANA.email, token: 't' })).length, 1)
  assert.equal((await store.get({ email: ANA.email, token: 't' }, 'crm'))?.displayName, 'CRM 2')
  // a non-admin cannot write the setting, whatever the store would have asked for
  await denied(asApp(d, ANA, (c) => c.query(`INSERT INTO app_settings (key, value) VALUES ('a2a_oauth_provider:evil', '{}'::jsonb)`)))
  await denied(asApp(d, ANA, (c) => c.query(`UPDATE app_settings SET value = '{}'::jsonb WHERE key = 'a2a_oauth_provider:crm'`).then((r) => { if (!r.rowCount) throw new Error('row-level security: no row updated') })))
  assert.equal(await store.remove({ email: ADM.email, token: 't' }, 'nope'), false)
  assert.equal(await store.remove({ email: ADM.email, token: 't' }, 'crm'), true)
  assert.deepEqual(await store.list({ email: ANA.email, token: 't' }), [])
  const after = (await admin(`SELECT action FROM ai_prism.admin_audit WHERE action LIKE 'a2a_oauth_provider.%' ORDER BY id`, d.db)).rows.map((r: any) => r.action)
  assert.deepEqual(after, ['a2a_oauth_provider.upsert', 'a2a_oauth_provider.upsert', 'a2a_oauth_provider.delete'])
})

test('providers: a stored value that no longer validates is skipped, never trusted', { skip: SKIP }, async () => {
  const d = await deployment()
  const store = createProviderStore(txFor(d))
  await store.put({ email: ADM.email, token: 't' }, provider())
  await asApp(d, ADM, (c) => c.query(`INSERT INTO app_settings (key, value) VALUES ('a2a_oauth_provider:bad', '{"displayName":"x","tokenUrl":"http://169.254.169.254/","hostPatterns":["*"]}'::jsonb)`))
  assert.deepEqual((await store.list({ email: ANA.email, token: 't' })).map((p) => p.id), ['crm'])
  assert.equal(await store.get({ email: ANA.email, token: 't' }, 'bad'), null)
})

test('tokens: a user\'s own rows, only as ciphertext; Disconnect is hers; a refresh keeps the subject hash', { skip: SKIP }, async () => {
  const d = await deployment()
  const prev = process.env.A2A_TOKEN_ENC_KEY
  process.env.A2A_TOKEN_ENC_KEY = KEY.toString('base64')
  try {
    const store = createOAuthStore(txFor(d))
    const access = tok('acc')
    const refresh = tok('ref')
    const a = { email: ANA.email, token: 't' }
    const b = { email: BOB.email, token: 't' }
    await store.saveToken(a, 'crm', { accessToken: access, refreshToken: refresh, expiresAt: Date.now() + 3600_000, scopes: ['read'], subject: 'sub-ana' })
    const mine = await store.getToken(a, 'crm')
    assert.equal(mine?.accessToken, access)
    assert.equal(mine?.refreshToken, refresh)
    assert.deepEqual((await store.connections(a)).map((c) => [c.providerId, c.hasRefresh]), [['crm', true]])
    // bob sees none of it and can delete none of it
    assert.equal(await store.getToken(b, 'crm'), null)
    assert.deepEqual(await store.connections(b), [])
    assert.equal(await store.deleteToken(b, 'crm'), false)
    assert.equal((await store.getToken(a, 'crm'))?.accessToken, access)
    // ciphertext only: the raw column holds neither token
    const raw = (await admin(`SELECT enc_access, enc_refresh, subject_hash FROM ai_prism.user_oauth_tokens`, d.db)).rows[0]
    assert.ok(!Buffer.from(raw.enc_access).includes(access) && !Buffer.from(raw.enc_refresh).includes(refresh))
    assert.match(raw.subject_hash, /^[0-9a-f]{64}$/)
    // a refresh names no subject and may not rotate the refresh token: the stored ones stay
    await store.saveToken(a, 'crm', { accessToken: tok('acc2'), refreshToken: null, expiresAt: Date.now() + 7200_000, scopes: ['read'] })
    const after = (await admin(`SELECT subject_hash FROM ai_prism.user_oauth_tokens`, d.db)).rows[0].subject_hash
    assert.equal(after, raw.subject_hash, 'the subject hash survives a refresh')
    assert.equal((await store.getToken(a, 'crm'))?.refreshToken, refresh, 'the refresh token is kept when the reply has none')
    // a new authorization for a different account replaces the hash
    await store.saveToken(a, 'crm', { accessToken: tok('acc3'), refreshToken: tok('ref3'), subject: 'sub-other' })
    assert.notEqual((await admin(`SELECT subject_hash FROM ai_prism.user_oauth_tokens`, d.db)).rows[0].subject_hash, raw.subject_hash)
    assert.equal(await store.deleteToken(a, 'crm'), true)
    assert.equal(await store.getToken(a, 'crm'), null)
  } finally {
    if (prev === undefined) delete process.env.A2A_TOKEN_ENC_KEY
    else process.env.A2A_TOKEN_ENC_KEY = prev
  }
})

test('tool calls: an A2A agent\'s auth descriptor survives the reload of the thread (migration 0050), and only that, bounded', { skip: SKIP }, async () => {
  const d = await deployment()
  const sid = String((await asApp(d, ANA, (c) => c.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [ANA.email]))).rows[0].id)
  const mid = (await asApp(d, ANA, (c) => c.query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'assistant', 'a') RETURNING id`, [sid]))).rows[0].id
  const auth = { source: 'a2a', key: 'a2a:3', state: 'auth_required', provider: 'crm', reason: 'oauth_expired', taskId: 'task-9' }
  await asApp(d, ANA, (c) => insertOwnedToolCalls(c as any, ANA.email, mid, [
    { id: 'c1', name: 'agent_a_crm', label: 'CRM', status: 'ok', result: 'x', agentMeta: auth },
    { id: 'c2', name: 'agent_a_crm', status: 'ok', result: 'x', agentMeta: { ...auth, state: 'ready' } },
  ]))
  const msgs = await asApp(d, ANA, (c) => fetchActiveMessages(c as any, sid, ANA.email))
  const calls = (msgs[0] as any).tool_calls
  assert.deepEqual(calls[0].meta, { source: 'a2a', key: 'a2a:3', state: 'auth_required', provider: 'crm', reason: 'oauth_expired' })
  assert.equal(calls[1].meta, undefined, 'a call that was fine stores no descriptor')
  // the column is bounded: an object of a few fields, never a list or a blob
  await denied(asApp(d, ANA, (c) => c.query(`UPDATE chat_tool_calls SET agent_meta = '[]'::jsonb`)))
  await denied(asApp(d, ANA, (c) => c.query(`UPDATE chat_tool_calls SET agent_meta = jsonb_build_object('k', repeat('x', 5000))`)))
  // and it is the owner's: bob reads none of it
  assert.deepEqual(await asApp(d, BOB, (c) => fetchActiveMessages(c as any, sid, BOB.email)), [])
})

test('migration 0050: down drops the column, up brings it back, and both statements are idempotent', { skip: SKIP }, async () => {
  const d = await deployment(false)
  const has = async () => (await admin(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name = 'chat_tool_calls' AND column_name = 'agent_meta'`, d.db)).rows.length === 1
  assert.equal(await has(), true)
  await as(d.db, d.sp, (c) => migrateDown(c, { log: quiet, ownerRole: d.owner, to: 49 }))
  assert.equal(await has(), false)
  await as(d.db, d.sp, (c) => migrateUp(c, { log: quiet, ownerRole: d.owner }))
  assert.equal(await has(), true)
  const fs = await import('node:fs')
  const up = fs.readFileSync(new URL('./migrations/0050_chat_tool_calls_agent_meta.up.sql', import.meta.url), 'utf8')
  const down = fs.readFileSync(new URL('./migrations/0050_chat_tool_calls_agent_meta.down.sql', import.meta.url), 'utf8')
  await as(d.db, d.sp, async (c) => { await c.query(`SET ROLE ${d.owner}`); await c.query(up); await c.query(up); await c.query(down); await c.query(down); await c.query(up) })
  assert.equal(await has(), true)
})

// ---- QA r1: the shared single-use ledger of `state`, and compare-and-delete of a refused refresh (migration 0052) -------------------------------------

test('state ledger: the first consume wins on ANY replica, a replay is refused, a live row is never deletable, expired rows go', { skip: SKIP }, async () => {
  const d = await deployment()
  const prev = process.env.A2A_TOKEN_ENC_KEY
  process.env.A2A_TOKEN_ENC_KEY = KEY.toString('base64')
  try {
    const replicaA = createOAuthStore(txFor(d))
    const replicaB = createOAuthStore(txFor(d))
    const a = { email: ANA.email, token: 't' }
    const b = { email: BOB.email, token: 't' }
    const exp = Date.now() + 600_000
    assert.equal(await replicaA.consumeState(a, 'a'.repeat(64), exp), true)
    assert.equal(await replicaB.consumeState(a, 'a'.repeat(64), exp), false, 'the second replica sees it used')
    assert.equal(await replicaB.consumeState(b, 'a'.repeat(64), exp), false, 'whoever presents it')
    assert.equal(await replicaA.consumeState(a, 'b'.repeat(64), exp), true, 'another state is unaffected')
    // concurrent consumers of one state: exactly one wins
    const race = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? replicaA : replicaB).consumeState(i % 2 ? a : b, 'c'.repeat(64), exp)))
    assert.equal(race.filter(Boolean).length, 1)
    // the ledger holds opaque hashes and expiries only (no e-mail, no nonce); a request with no identity reads nothing
    assert.deepEqual(Object.keys((await rowsOf(d, ANA, `SELECT * FROM a2a_oauth_states`))[0]).sort(), ['created_at', 'expires_at', 'state_id'])
    assert.deepEqual(await rowsOf(d, NOID, `SELECT * FROM a2a_oauth_states`), [])
    assert.equal((await asApp(d, ANA, (c) => c.query(`DELETE FROM a2a_oauth_states`))).rowCount, 0, 'a live row cannot be deleted by anyone')
    assert.equal((await admin(`SELECT count(*)::int AS n FROM ai_prism.a2a_oauth_states`, d.db)).rows[0].n, 3)
    // an expired row is garbage-collected by the next consume (of anybody), and its key is free again only after that
    await admin(`UPDATE ai_prism.a2a_oauth_states SET expires_at = now() - interval '1 minute' WHERE state_id = '${'b'.repeat(64)}'`, d.db)
    assert.equal(await replicaB.consumeState(b, 'd'.repeat(64), exp), true)
    assert.equal((await admin(`SELECT count(*)::int AS n FROM ai_prism.a2a_oauth_states WHERE state_id = '${'b'.repeat(64)}'`, d.db)).rows[0].n, 0, 'expired rows are removed')
    // nothing can be rewritten or forged by the app role
    await denied(asApp(d, ANA, (c) => c.query(`UPDATE a2a_oauth_states SET expires_at = now() + interval '10 years'`).then((r) => { if (!r.rowCount) throw new Error('row-level security: no row updated') })))
    await denied(asApp(d, NOID, (c) => c.query(`INSERT INTO a2a_oauth_states (state_id, expires_at) VALUES ('${'e'.repeat(64)}', now() + interval '1 minute')`)))
    await denied(asApp(d, ANA, (c) => c.query(`INSERT INTO a2a_oauth_states (state_id, expires_at) VALUES ('short', now() + interval '1 minute')`)))
    await denied(asApp(d, ANA, (c) => c.query(`INSERT INTO a2a_oauth_states (state_id, expires_at) VALUES ('${'f'.repeat(64)}', now() + interval '2 days')`)))
  } finally {
    if (prev === undefined) delete process.env.A2A_TOKEN_ENC_KEY
    else process.env.A2A_TOKEN_ENC_KEY = prev
  }
})

test('tokens: a refused refresh deletes only the version it refreshed (compare-and-delete, one statement)', { skip: SKIP }, async () => {
  const d = await deployment()
  const prev = process.env.A2A_TOKEN_ENC_KEY
  process.env.A2A_TOKEN_ENC_KEY = KEY.toString('base64')
  try {
    const store = createOAuthStore(txFor(d))
    const a = { email: ANA.email, token: 't' }
    await store.saveToken(a, 'crm', { accessToken: tok('old'), refreshToken: tok('r1'), expiresAt: Date.now() + 1000 })
    const stale = (await store.getToken(a, 'crm'))!
    assert.match(stale.version, /^[0-9a-f]{64}$/)
    // another replica rotates the token meanwhile
    await store.saveToken(a, 'crm', { accessToken: tok('fresh'), refreshToken: tok('r2'), expiresAt: Date.now() + 3600_000 })
    const fresh = (await store.getToken(a, 'crm'))!
    assert.notEqual(fresh.version, stale.version, 'every save is a new version')
    assert.equal(await store.deleteToken(a, 'crm', { ifVersion: stale.version }), false, 'the stale replica deletes nothing')
    assert.equal((await store.getToken(a, 'crm'))?.accessToken, fresh.accessToken)
    assert.equal(await store.deleteToken(a, 'crm', { ifVersion: 'f'.repeat(64) }), false)
    assert.equal(await store.deleteToken(a, 'crm', { ifVersion: fresh.version }), true, 'the current version goes')
    assert.equal(await store.getToken(a, 'crm'), null)
    // Disconnect (no version) is unconditional, and still hers only
    await store.saveToken(a, 'crm', { accessToken: tok('again'), refreshToken: null })
    assert.equal(await store.deleteToken({ email: BOB.email, token: 't' }, 'crm'), false)
    assert.equal(await store.deleteToken(a, 'crm'), true)
  } finally {
    if (prev === undefined) delete process.env.A2A_TOKEN_ENC_KEY
    else process.env.A2A_TOKEN_ENC_KEY = prev
  }
})

test('migration 0052: up creates the ledger with its policies (FORCE), down drops it, both idempotent', { skip: SKIP }, async () => {
  const d = await deployment(false)
  const state = async () => (await admin(`SELECT relrowsecurity AS rls, relforcerowsecurity AS forced, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies FROM pg_class c WHERE c.oid = to_regclass('ai_prism.a2a_oauth_states')`, d.db)).rows[0]
  assert.deepEqual(await state(), { rls: true, forced: true, policies: 3 })
  await as(d.db, d.sp, (c) => migrateDown(c, { log: quiet, ownerRole: d.owner, to: 50 }))
  assert.equal(await state(), undefined)
  assert.equal((await admin(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name = 'chat_tool_calls' AND column_name = 'agent_meta'`, d.db)).rows.length, 1, '0050 stays')
  await as(d.db, d.sp, (c) => migrateUp(c, { log: quiet, ownerRole: d.owner }))
  assert.deepEqual(await state(), { rls: true, forced: true, policies: 3 })
  const fs = await import('node:fs')
  const up = fs.readFileSync(new URL('./migrations/0052_a2a_oauth_state_ledger.up.sql', import.meta.url), 'utf8')
  const down = fs.readFileSync(new URL('./migrations/0052_a2a_oauth_state_ledger.down.sql', import.meta.url), 'utf8')
  await as(d.db, d.sp, async (c) => { await c.query(`SET ROLE ${d.owner}`); await c.query(up); await c.query(up); await c.query(down); await c.query(down); await c.query(up) })
  assert.deepEqual(await state(), { rls: true, forced: true, policies: 3 })
})
