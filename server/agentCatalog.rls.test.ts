// agents-t2 (design-agents §6.3, migration 0045_agent_catalog): the agent catalog (admin-written, everyone reads), each user's per-agent state, the
// A2A conversation ids per chat session and the per-user OAuth tokens, on a real Postgres as the non-owner app role. Tokens exist in the database
// only as AES-256-GCM ciphertext (the raw column is read with the superuser and must hold no plaintext). Skipped without a local Postgres with pgvector.
//
//   node --test server/agentCatalog.rls.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'

import { migrateUp, migrateDown } from './db/migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './db/grants.ts'
import * as cat from './db/agentCatalog.ts'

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
const rowsOf = async (d: Dep, who: Who, sql: string, args: unknown[] = []) => (await asApp(d, who, (c) => c.query(sql, args))).rows


const ANA: Who = { email: 'ana@test.invalid' }
const BOB: Who = { email: 'bob@test.invalid', groups: ['users'] }
const ADM: Who = { email: 'adm@test.invalid', admin: true }
const NOID: Who = { email: '' }

// a key and tokens built at run time (the pre-commit secret scan blocks token-shaped literals)
const KEY = Buffer.alloc(32, 7)
const KEY2 = Buffer.alloc(32, 9)
const tok = (tag: string) => ['at', tag, 'zq', String(Math.floor(Math.random() * 1e9))].join('_')

const A2A = { source: 'a2a' as const, slug: 'vendas', cardUrl: 'https://agents.example.invalid/.well-known/agent-card.json', displayName: 'Vendas', description: 'Agente de vendas', authStrategy: 'oauth2-user' as const, providerId: 'idp-x', cardPublic: { name: 'Vendas', skills: [] } }

async function session(d: Dep, who: Who) {
  return String((await asApp(d, who, (c) => c.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [who.email]))).rows[0].id)
}

test('AC catalog: everyone reads, only an admin writes; every column is bounded; the actor is derived by the database; new entries start disabled', { skip: SKIP }, async () => {
  const d = await deployment()
  const e = await asApp(d, ADM, (c) => cat.upsertCatalogEntry(c, A2A))
  assert.equal(e.enabled, false, 'a new entry is off until an admin enables it')
  assert.equal(e.slug, 'vendas')
  const u = await asApp(d, ADM, (c) => cat.upsertCatalogEntry(c, { source: 'unity_service', slug: 'uc-svc', displayName: 'UC', description: '', authStrategy: 'databricks-obo', cardUrl: null }))
  assert.equal(u.source, 'unity_service')
  // the actor is whoever the database says (the unkeyed hash of the admin's e-mail), not an argument
  const raw = (await admin(`SELECT added_by_hash FROM ai_prism.agent_catalog WHERE slug = 'vendas'`, d.db)).rows[0].added_by_hash
  assert.match(raw, /^[0-9a-f]{12}$/)
  await asApp(d, ADM, (c) => c.query(`UPDATE agent_catalog SET added_by_hash = 'forged' WHERE slug = 'vendas'`)).catch(() => {})
  assert.match((await admin(`SELECT added_by_hash FROM ai_prism.agent_catalog WHERE slug = 'vendas'`, d.db)).rows[0].added_by_hash, /^[0-9a-f]{12}$/, 'a later update cannot rewrite the actor')
  // every user reads; none writes (insert, update, delete), whatever the claim
  for (const w of [ANA, BOB]) {
    assert.equal((await asApp(d, w, (c) => cat.listCatalog(c))).length, 2, w.email)
    await denied(asApp(d, w, (c) => cat.upsertCatalogEntry(c, { ...A2A, slug: 'invasor' })))
    assert.equal((await asApp(d, w, (c) => c.query(`UPDATE agent_catalog SET enabled = true WHERE slug = 'vendas'`))).rowCount, 0)
    assert.equal((await asApp(d, w, (c) => c.query(`DELETE FROM agent_catalog`))).rowCount, 0)
  }
  assert.equal((await asApp(d, ANA, (c) => cat.listCatalog(c, { enabledOnly: true }))).length, 0)
  assert.equal(await asApp(d, ADM, (c) => cat.setCatalogEnabled(c, 'vendas', true)), true)
  assert.deepEqual((await asApp(d, BOB, (c) => cat.listCatalog(c, { enabledOnly: true }))).map((x) => x.slug), ['vendas'])
  // the form of every column
  const bad = async (patch: Record<string, unknown>) => denied(asApp(d, ADM, (c) => cat.upsertCatalogEntry(c, { ...A2A, slug: 'ruim', ...patch } as any)))
  await bad({ slug: 'Com Espaço' })
  await bad({ slug: '' })
  await bad({ source: 'mcp' })
  await bad({ authStrategy: 'basic' })
  await bad({ cardUrl: 'javascript:alert(1)' })
  await bad({ cardUrl: 'file:///etc/passwd' })
  await bad({ cardUrl: null }) // an A2A agent needs its card
  await bad({ cardUrl: 'https://x.invalid/' + 'a'.repeat(2100) })
  await bad({ displayName: '' })
  await bad({ displayName: 'x'.repeat(121) })
  await bad({ description: 'x'.repeat(2001) })
  await bad({ cardPublic: [1] })
  await bad({ cardPublic: { blob: 'x'.repeat(262144) } }) // card_public is capped at 256 KiB
  await denied(asApp(d, ADM, (c) => cat.upsertCatalogEntry(c, { source: 'unity_service', slug: 'uc2', displayName: 'UC2', description: '', authStrategy: 'app-credential', cardUrl: null }))) // a Unity service is only ever called with the user's Databricks identity
  await denied(asApp(d, ADM, (c) => cat.setCatalogConfig(c, 'vendas', { status: 'Falhou bonito', errorCode: null })))
  await denied(asApp(d, ADM, (c) => cat.setCatalogConfig(c, 'vendas', { status: 'error', errorCode: 'https://segredo.invalid?token=abc' })))
  assert.equal(await asApp(d, ADM, (c) => cat.setCatalogConfig(c, 'vendas', { status: 'error', errorCode: 'token_endpoint_5xx' })), true)
  // a slug is unique: a second upsert updates, it does not duplicate
  await asApp(d, ADM, (c) => cat.upsertCatalogEntry(c, { ...A2A, displayName: 'Vendas 2' }))
  assert.equal((await asApp(d, ANA, (c) => cat.listCatalog(c))).length, 2)
  assert.equal((await asApp(d, ANA, (c) => cat.getCatalogEntry(c, 'vendas')))?.displayName, 'Vendas 2')
  assert.equal(await asApp(d, ANA, (c) => cat.deleteCatalogEntry(c, 'vendas')), false)
  assert.equal(await asApp(d, ADM, (c) => cat.deleteCatalogEntry(c, 'vendas')), true)
  // no identity at all: nothing is written either
  await denied(asApp(d, { ...NOID, admin: true }, (c) => cat.upsertCatalogEntry(c, { ...A2A, slug: 'anon' })).catch((e) => { throw e }))
})

test('AC user_agent_state: a user reads and writes only her own rows (IDOR), the codes are bounded', { skip: SKIP }, async () => {
  const d = await deployment()
  await asApp(d, ANA, (c) => cat.setAgentState(c, ANA.email, 'unity:uc-svc', { status: 'no_access', reasonCode: 'http_403' }))
  await asApp(d, ANA, (c) => cat.setAgentState(c, ANA.email, 'unity:uc-svc', { status: 'ok', reasonCode: null }))
  assert.deepEqual((await asApp(d, ANA, (c) => cat.listAgentStates(c, ANA.email))).map((s) => [s.agentKey, s.status]), [['unity:uc-svc', 'ok']], 'an upsert, not a second row')
  assert.deepEqual(await asApp(d, BOB, (c) => cat.listAgentStates(c, BOB.email)), [])
  // the query is scoped by owner even when the caller names someone else (and RLS agrees under raw SQL)
  assert.deepEqual(await asApp(d, BOB, (c) => cat.listAgentStates(c, ANA.email)), [])
  assert.equal((await asApp(d, BOB, (c) => c.query(`SELECT 1 FROM user_agent_state`))).rowCount, 0)
  await denied(asApp(d, BOB, (c) => c.query(`INSERT INTO user_agent_state (user_email, agent_key, status) VALUES ($1, 'unity:x', 'no_access')`, [ANA.email])))
  assert.equal((await asApp(d, BOB, (c) => c.query(`UPDATE user_agent_state SET status = 'no_access' WHERE user_email = $1`, [ANA.email]))).rowCount, 0)
  assert.equal((await asApp(d, BOB, (c) => c.query(`DELETE FROM user_agent_state`))).rowCount, 0)
  assert.equal(await asApp(d, BOB, (c) => cat.clearAgentState(c, ANA.email, 'unity:uc-svc')), false)
  await denied(asApp(d, ANA, (c) => cat.setAgentState(c, ANA.email, 'unity:uc-svc', { status: 'No Access!', reasonCode: null })))
  await denied(asApp(d, ANA, (c) => cat.setAgentState(c, ANA.email, 'unity:uc-svc', { status: 'ok', reasonCode: 'a detailed message with text and spaces' })))
  await denied(asApp(d, ANA, (c) => cat.setAgentState(c, ANA.email, 'x'.repeat(300), { status: 'ok', reasonCode: null })))
  // no identity: nothing readable, nothing writable (FORCE: not even the table owner's rows leak to an anonymous session)
  assert.equal((await asApp(d, NOID, (c) => c.query(`SELECT 1 FROM user_agent_state`))).rowCount, 0)
  assert.equal(await asApp(d, ANA, (c) => cat.clearAgentState(c, ANA.email, 'unity:uc-svc')), true)
})

test('AC agent_contexts: only the owner of the chat session reads or writes its A2A context ids; they go with the session', { skip: SKIP }, async () => {
  const d = await deployment()
  const sa = await session(d, ANA)
  const sb = await session(d, BOB)
  await asApp(d, ANA, (c) => cat.saveAgentContext(c, ANA.email, sa, 'a2a:vendas', { contextId: 'ctx-1', taskId: 'task-1' }))
  await asApp(d, ANA, (c) => cat.saveAgentContext(c, ANA.email, sa, 'a2a:vendas', { contextId: 'ctx-1', taskId: null }))
  assert.deepEqual(await asApp(d, ANA, (c) => cat.getAgentContext(c, ANA.email, sa, 'a2a:vendas')), { contextId: 'ctx-1', taskId: null })
  // B: not through the function (scoped by the session's owner), not through raw SQL, not by writing into A's session
  assert.equal(await asApp(d, BOB, (c) => cat.getAgentContext(c, BOB.email, sa, 'a2a:vendas')), null)
  assert.equal(await asApp(d, BOB, (c) => cat.getAgentContext(c, ANA.email, sa, 'a2a:vendas')), null)
  assert.equal((await asApp(d, BOB, (c) => c.query(`SELECT 1 FROM agent_contexts`))).rowCount, 0)
  await denied(asApp(d, BOB, (c) => cat.saveAgentContext(c, BOB.email, sa, 'a2a:vendas', { contextId: 'ctx-b', taskId: null })))
  assert.equal((await asApp(d, BOB, (c) => c.query(`UPDATE agent_contexts SET context_id = 'x'`))).rowCount, 0)
  assert.equal((await asApp(d, BOB, (c) => c.query(`DELETE FROM agent_contexts`))).rowCount, 0)
  await asApp(d, BOB, (c) => cat.saveAgentContext(c, BOB.email, sb, 'a2a:vendas', { contextId: 'ctx-own', taskId: null }))
  assert.equal((await admin(`SELECT count(*)::int AS n FROM ai_prism.agent_contexts`, d.db)).rows[0].n, 2)
  // the ids are bounded
  await denied(asApp(d, ANA, (c) => cat.saveAgentContext(c, ANA.email, sa, 'a2a:vendas', { contextId: 'x'.repeat(300), taskId: null })))
  // ONE agent's conversation: only the owner's session, only that agent
  assert.equal(await asApp(d, BOB, (c) => cat.deleteAgentContext(c, BOB.email, sa, 'a2a:vendas')), false)
  assert.equal(await asApp(d, ANA, (c) => cat.deleteAgentContext(c, ANA.email, sa, 'a2a:outro')), false)
  assert.equal(await asApp(d, ANA, (c) => cat.deleteAgentContext(c, ANA.email, sa, 'a2a:vendas')), true)
  assert.equal(await asApp(d, ANA, (c) => cat.getAgentContext(c, ANA.email, sa, 'a2a:vendas')), null)
  await asApp(d, ANA, (c) => cat.saveAgentContext(c, ANA.email, sa, 'a2a:vendas', { contextId: 'ctx-1', taskId: null }))
  assert.equal(await asApp(d, ANA, (c) => cat.deleteAgentContexts(c, ANA.email, sa)), 1)
  // deleting the chat takes the rest (ON DELETE CASCADE)
  await asApp(d, BOB, (c) => c.query(`DELETE FROM chat_sessions WHERE id = $1`, [sb]))
  assert.equal((await admin(`SELECT count(*)::int AS n FROM ai_prism.agent_contexts`, d.db)).rows[0].n, 0)
})

test('AC tokens: only ciphertext reaches the column (a read of the raw bytes holds no plaintext), bound to its row; owner-only; a missing or wrong key never stores or reveals a token', { skip: SKIP }, async () => {
  const d = await deployment()
  delete process.env.A2A_TOKEN_ENC_KEY // the missing-key case below must not depend on the machine
  const access = tok('access')
  const refresh = tok('refresh')
  const expiresAt = Date.now() + 3600_000
  await asApp(d, ANA, (c) => cat.saveOAuthToken(c, ANA.email, 'idp-x', { accessToken: access, refreshToken: refresh, expiresAt, scopes: ['openid', 'agents.run'], subject: 'sub-ana' }, KEY))
  // the raw column, read as the superuser: not the token, and the format version byte leads it
  const raw = (await admin(`SELECT enc_access, enc_refresh, subject_hash, scopes FROM ai_prism.user_oauth_tokens`, d.db)).rows[0]
  assert.ok(Buffer.isBuffer(raw.enc_access) && Buffer.isBuffer(raw.enc_refresh))
  assert.equal(raw.enc_access.includes(Buffer.from(access)), false, 'the access token is not in the column')
  assert.equal(raw.enc_refresh.includes(Buffer.from(refresh)), false, 'the refresh token is not in the column')
  assert.equal(raw.enc_access[0], 1)
  assert.ok(raw.enc_access.length >= 1 + 12 + 16 + access.length)
  assert.match(raw.subject_hash, /^[0-9a-f]{64}$/)
  assert.notEqual(raw.subject_hash, 'sub-ana')
  assert.deepEqual(raw.scopes, ['openid', 'agents.run'])
  // round trip
  const got = await asApp(d, ANA, (c) => cat.getOAuthToken(c, ANA.email, 'idp-x', KEY))
  assert.equal(got?.accessToken, access)
  assert.equal(got?.refreshToken, refresh)
  assert.equal(got?.expiresAt, expiresAt)
  // the status list names the connection and never a token
  const list = await asApp(d, ANA, (c) => cat.listOAuthConnections(c, ANA.email))
  assert.equal(list.length, 1)
  assert.equal(JSON.stringify(list).includes(access), false)
  assert.equal(JSON.stringify(list).includes('enc_'), false)
  // a wrong key does not reveal it (and says nothing of the token); a missing key cannot store one
  await assert.rejects(asApp(d, ANA, (c) => cat.getOAuthToken(c, ANA.email, 'idp-x', KEY2)), (e: Error) => !e.message.includes(access) && /decrypt|key/i.test(e.message))
  await assert.rejects(asApp(d, ANA, (c) => cat.saveOAuthToken(c, ANA.email, 'idp-x', { accessToken: 'nao-grava' }, undefined as any)), /key/i)
  await assert.rejects(asApp(d, ANA, (c) => cat.saveOAuthToken(c, ANA.email, 'idp-x', { accessToken: 'nao-grava' }, Buffer.alloc(16))), /key/i)
  assert.equal((await admin(`SELECT count(*)::int AS n FROM ai_prism.user_oauth_tokens WHERE enc_access = convert_to('nao-grava', 'UTF8')`, d.db)).rows[0].n, 0)
  // a plaintext value written by raw SQL is refused by the column's CHECK: only the versioned envelope fits
  await denied(asApp(d, ANA, (c) => c.query(`INSERT INTO user_oauth_tokens (user_email, provider_id, enc_access, subject_hash) VALUES ($1, 'idp-plain', convert_to($2, 'UTF8'), repeat('a', 64))`, [ANA.email, tok('plain') + '_'.repeat(40)])))
  // the ciphertext is bound to its row: copying it to another provider (or user) fails to decrypt
  await admin(`INSERT INTO ai_prism.user_oauth_tokens (user_email, provider_id, enc_access, subject_hash) SELECT user_email, 'idp-moved', enc_access, subject_hash FROM ai_prism.user_oauth_tokens`, d.db)
  await assert.rejects(asApp(d, ANA, (c) => cat.getOAuthToken(c, ANA.email, 'idp-moved', KEY)), /decrypt/i)
  // B reaches none of it (function, raw SQL, write, delete); A's own survive
  assert.equal(await asApp(d, BOB, (c) => cat.getOAuthToken(c, BOB.email, 'idp-x', KEY)), null)
  assert.equal(await asApp(d, BOB, (c) => cat.getOAuthToken(c, ANA.email, 'idp-x', KEY)), null)
  assert.deepEqual(await asApp(d, BOB, (c) => cat.listOAuthConnections(c, ANA.email)), [])
  assert.equal((await asApp(d, BOB, (c) => c.query(`SELECT 1 FROM user_oauth_tokens`))).rowCount, 0)
  await denied(asApp(d, BOB, (c) => c.query(`INSERT INTO user_oauth_tokens (user_email, provider_id, enc_access, subject_hash) VALUES ($1, 'idp-y', decode('01' || repeat('00', 40), 'hex'), repeat('a', 64))`, [ANA.email])))
  assert.equal((await asApp(d, BOB, (c) => c.query(`UPDATE user_oauth_tokens SET expires_at = now()`))).rowCount, 0)
  assert.equal((await asApp(d, BOB, (c) => c.query(`DELETE FROM user_oauth_tokens`))).rowCount, 0)
  assert.equal(await asApp(d, BOB, (c) => cat.deleteOAuthToken(c, ANA.email, 'idp-x')), false)
  // an admin is not an owner either
  assert.equal((await asApp(d, ADM, (c) => c.query(`SELECT 1 FROM user_oauth_tokens`))).rowCount, 0)
  // Disconnect deletes the ciphertext
  assert.equal(await asApp(d, ANA, (c) => cat.deleteOAuthToken(c, ANA.email, 'idp-x')), true)
  assert.equal(await asApp(d, ANA, (c) => cat.getOAuthToken(c, ANA.email, 'idp-x', KEY)), null)
})

test('the token envelope: AES-256-GCM with a fresh nonce, bound to its row, tamper-evident; the key comes from the environment and is validated', () => {
  const t = tok('unit')
  const a = cat.encryptToken(t, KEY, 'ana@test.invalid|idp-x')
  const b = cat.encryptToken(t, KEY, 'ana@test.invalid|idp-x')
  assert.notDeepEqual(a, b, 'a fresh nonce per call')
  assert.equal(a[0], 1)
  assert.equal(cat.decryptToken(a, KEY, 'ana@test.invalid|idp-x'), t)
  assert.throws(() => cat.decryptToken(a, KEY, 'bob@test.invalid|idp-x'), /decrypt/i)
  assert.throws(() => cat.decryptToken(a, KEY2, 'ana@test.invalid|idp-x'), /decrypt/i)
  const flipped = Buffer.from(a)
  flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 1
  assert.throws(() => cat.decryptToken(flipped, KEY, 'ana@test.invalid|idp-x'), /decrypt/i)
  assert.throws(() => cat.decryptToken(Buffer.from([2, ...a.subarray(1)]), KEY, 'ana@test.invalid|idp-x'), /decrypt|version/i)
  // the key: 32 bytes, base64, from A2A_TOKEN_ENC_KEY only
  assert.equal(cat.tokenKeyFromEnv({ A2A_TOKEN_ENC_KEY: KEY.toString('base64') }).equals(KEY), true)
  for (const bad of [undefined, '', 'nao-base64!', Buffer.alloc(16).toString('base64'), Buffer.alloc(33).toString('base64')]) {
    assert.throws(() => cat.tokenKeyFromEnv({ A2A_TOKEN_ENC_KEY: bad }), (e: Error) => /A2A_TOKEN_ENC_KEY/.test(e.message) && !e.message.includes(String(bad || 'zzzz-none')))
  }
})

test('AC migration: 0045 is idempotent, lists its tables in rls.ts, and rolls back cleanly', { skip: SKIP }, async () => {
  let d = await deployment(false)
  const { RLS_0045_TABLES } = await import('./db/rls.ts')
  assert.deepEqual([...RLS_0045_TABLES], ['agent_catalog', 'user_agent_state', 'agent_contexts', 'user_oauth_tokens'])
  const rows = (await admin(`SELECT k.relname, k.relrowsecurity AS rls, k.relforcerowsecurity AS forced, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = k.oid) AS policies
    FROM pg_class k WHERE k.relnamespace = 'ai_prism'::regnamespace AND k.relname = ANY($1) ORDER BY k.relname`.replace('$1', `ARRAY['agent_catalog','user_agent_state','agent_contexts','user_oauth_tokens']`), d.db)).rows
  assert.deepEqual(rows.map((r) => [r.relname, r.rls, r.forced, r.policies]), [['agent_catalog', true, true, 4], ['agent_contexts', true, true, 1], ['user_agent_state', true, true, 1], ['user_oauth_tokens', true, true, 1]])
  // the policies use the InitPlan form for the identity (one evaluation per statement)
  const pol = (await admin(`SELECT p.polname, coalesce(pg_get_expr(p.polqual, p.polrelid), '') AS q FROM pg_policy p JOIN pg_class k ON k.oid = p.polrelid WHERE k.relname IN ('user_agent_state', 'user_oauth_tokens', 'agent_contexts')`, d.db)).rows
  for (const p of pol) assert.match(p.q, /\( ?SELECT NULLIF\(current_setting\('app\.user_email'/, `${p.polname}: identity read once per statement`)
  assert.equal(pol.some((p) => /scheduler/.test(p.q)), false)
  // down then up again
  await as(d.db, d.sp, (c) => migrateDown(c, { log: quiet, ownerRole: d.owner, to: 44 }))
  assert.equal((await admin(`SELECT to_regclass('ai_prism.agent_catalog') AS a, to_regclass('ai_prism.user_oauth_tokens') AS t, to_regclass('ai_prism.studio_agents') AS s`, d.db)).rows[0].a, null)
  assert.notEqual((await admin(`SELECT to_regclass('ai_prism.studio_agents') AS s`, d.db)).rows[0].s, null, '0043/0044 stay')
  await as(d.db, d.sp, (c) => migrateUp(c, { log: quiet, ownerRole: d.owner }))
  assert.notEqual((await admin(`SELECT to_regclass('ai_prism.agent_catalog') AS a`, d.db)).rows[0].a, null)
  // the statement itself is idempotent: running the up file again changes nothing
  const fs = await import('node:fs')
  const up = fs.readFileSync(new URL('./migrations/0045_agent_catalog.up.sql', import.meta.url), 'utf8')
  await as(d.db, d.sp, async (c) => { await c.query(`SET ROLE ${d.owner}`); await c.query(up); await c.query(up) })
})
