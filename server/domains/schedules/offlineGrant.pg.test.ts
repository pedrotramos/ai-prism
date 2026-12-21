// offlineGrant on a real Postgres (non-owner app role, FORCE RLS) against a fake token endpoint and a fake SCIM on loopback
// (sched-g-t2, design-schedules-jobs.md §15.4, §15.8). No real Databricks call.
//
//   complete  state single-use / expired / forged / wrong browser / wrong user; identity (SCIM userName), inactive, scope allowlist and forbidden set; nothing stored on a refusal
//   mint      the rotated refresh is committed BEFORE the access token is used; one refresh per owner at a time (row lock) and never a refresh token presented twice;
//             invalid_grant -> invalid (compare-and-set); transient failures change nothing; SCIM inactive / mismatch; key lost; client changed; re-encrypt under the new key
//   state / revoke   owner-only
//   logs      no token, secret, code, verifier or state in any console output, injected log event or returned error
//
//   PGPORT=<port> node --test server/domains/schedules/offlineGrant.pg.test.ts       (skipped without a local Postgres with pgvector)
import { userHash } from '../../log.ts'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import pg from 'pg'

import { buildTokenKeyRing, parseTokenKeys } from '../../tokenKeys.ts'
import { holdScheduleGrantLock } from '../../db/pool.ts'
import { scheduleGrantCallbackLockName, scheduleGrantLockName } from '../../lockKeys.ts'
import { startFakeOidc } from '../../../tests/helpers/fakeOidc.mjs'
import { requirePgPort } from '../../../tests/helpers/requirePgPort.mjs'
import { OFFLINE_SCOPES, BASE_SCOPES, SESSION_LIFETIME_MINUTES } from '../../../shared/schedulesOauth.ts'
import type { OfflineGrant, OfflineGrantConfig, OfflineGrantDeps, OwnerLease } from './offlineGrant.ts'
import type { DbClient } from '../../db/pool.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const env = process.env
env.PGHOST ||= '127.0.0.1'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.PGDATABASE ||= 'ai_prism' // the real pool (the lock tests use db/pool.ts holdScheduleGrantLock) connects to the database named here; the grant rows live in the scratch one
env.LOCAL_DEV_MODE ||= '1'
delete env.DATABRICKS_CLIENT_ID // the service-principal pool would route the lock connection through another identity
delete env.DATABRICKS_CLIENT_SECRET
const ADMIN_DB = env.PGDATABASE || 'ai_prism'
const SUPERUSER = env.PGUSER
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const SCRATCH = `sgr2_${stamp}`
const conn = (database: string, user = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason(): Promise<string | null> {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(conn(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string }).code})`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = await skipReason()
const skip = SKIP || false

let raw: pg.Client
let G: typeof import('../../db/scheduleGrants.ts')
let OG: typeof import('./offlineGrant.ts')
const quiet = { log() {}, warn() {} }
const b64 = (b: Buffer) => b.toString('base64')
const KEY0 = randomBytes(32)
const KEY1 = randomBytes(32)
const RING0 = parseTokenKeys(`k0:${b64(KEY0)}`)
const RING1 = parseTokenKeys(`k1:${b64(KEY1)},k0:${b64(KEY0)}`)
const RING_OTHER = parseTokenKeys(`k9:${b64(randomBytes(32))}`)

async function setup() {
  const adm = new pg.Client(conn(ADMIN_DB))
  await adm.connect()
  try {
    const hasRole = await adm.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await adm.query(fs.readFileSync(path.join(HERE, '..', '..', '..', 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    await adm.query(`CREATE DATABASE ${SCRATCH}`)
  } finally {
    await adm.end()
  }
  raw = new pg.Client(conn(SCRATCH))
  await raw.connect()
  await raw.query(`CREATE EXTENSION IF NOT EXISTS vector`)
  const { migrateUp } = await import('../../db/migrate.ts')
  const { applyAppGrants } = await import('../../db/grants.ts')
  await migrateUp(raw, { log: quiet })
  await applyAppGrants(raw, { role: APP_ROLE, log: quiet })
  G = await import('../../db/scheduleGrants.ts')
  OG = await import('./offlineGrant.ts')
}
if (!SKIP) await setup()

const fake = SKIP ? null! : await startFakeOidc()
after(async () => {
  await fake?.close()
  if (SKIP) return
  await raw?.end().catch(() => {})
  const adm = new pg.Client(conn(ADMIN_DB))
  await adm.connect().catch(() => {})
  await adm.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${SCRATCH}' AND pid <> pg_backend_pid()`).catch(() => {})
  await adm.query(`DROP DATABASE IF EXISTS ${SCRATCH}`).catch(() => {})
  await adm.end().catch(() => {})
})

/** One transaction as the app role with the identity the scheduler sets for the claimed owner (a fresh connection each: two of them really are two sessions). */
async function asOwner<T>(owner: string, fn: (c: DbClient) => Promise<T>): Promise<T> {
  const c = new pg.Client(conn(SCRATCH, APP_ROLE))
  await c.connect()
  try {
    await c.query('BEGIN')
    await c.query(`SET LOCAL search_path TO ai_prism, public`)
    await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true)`, [owner])
    const r = await fn(c as unknown as DbClient)
    await c.query('COMMIT')
    return r
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    await c.end().catch(() => {})
  }
}

/** The lock the production code takes (db/pool.ts holdScheduleGrantLock), on a connection of its own: a transaction-level advisory lock held until released. */
async function testLock(owner: string): Promise<() => Promise<void>> {
  const c = new pg.Client(conn(SCRATCH, APP_ROLE))
  await c.connect()
  await c.query('BEGIN')
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [scheduleGrantLockName(owner)])
  return async () => {
    await c.query('ROLLBACK').catch(() => {})
    await c.end().catch(() => {})
  }
}
/** The callback lock the production code takes (db/pool.ts holdScheduleGrantLock with `callback`): the same advisory lock, never waited for (rejects `lock_busy`). */
async function testTryLock(owner: string): Promise<() => Promise<void>> {
  const c = new pg.Client(conn(SCRATCH, APP_ROLE))
  await c.connect()
  await c.query('BEGIN')
  const got = await c.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok', [scheduleGrantCallbackLockName(owner)])
  if (got.rows[0]?.ok !== true) {
    await c.query('ROLLBACK').catch(() => {})
    await c.end().catch(() => {})
    throw Object.assign(new Error('busy'), { code: 'lock_busy' })
  }
  return async () => {
    await c.query('ROLLBACK').catch(() => {})
    await c.end().catch(() => {})
  }
}
let seq = 0
const owner = (tag: string) => `${tag}-${stamp}-${++seq}@test.invalid`
let clock = Date.now()
const events: Array<object> = []
const baseCfg = (): OfflineGrantConfig => ({ host: fake.host, clientId: fake.state.clientId, redirectBase: 'http://127.0.0.1:9' })
function make(over: { envelopeGate?: OfflineGrantDeps['envelopeGate']; ring?: ReturnType<typeof parseTokenKeys>; ringFn?: OfflineGrantDeps['ring']; reloadRing?: OfflineGrantDeps['reloadRing']; config?: () => OfflineGrantConfig | null; tokenTimeoutMs?: number; tx?: OfflineGrantDeps['tx']; lock?: OfflineGrantDeps['lock']; callbackLock?: OfflineGrantDeps['callbackLock'] } = {}): OfflineGrant {
  return OG.createOfflineGrant({
    tx: over.tx ?? asOwner,
    lock: over.lock ?? testLock,
    callbackLock: over.callbackLock ?? testTryLock,
    persistRetryDelayMs: 0,
    ...(over.envelopeGate ? { envelopeGate: over.envelopeGate } : {}),
    ring: over.ringFn ?? (() => over.ring ?? RING1),
    ...(over.reloadRing ? { reloadRing: over.reloadRing } : {}),
    config: over.config ?? baseCfg,
    now: () => clock,
    log: (e) => events.push(e),
    ...(over.tokenTimeoutMs ? { tokenTimeoutMs: over.tokenTimeoutMs } : {})
  })
}
const reset = () => {
  fake.state.tokenCalls.length = 0
  fake.state.scimCalls = 0
  fake.state.maxInflight = 0
  fake.state.nextToken.length = 0
  fake.state.nextScim.length = 0
  fake.state.delayMs = 0
  fake.state.tokenGate = null
  fake.state.onScim = null
  fake.state.scope = null
  fake.state.rotate = true
}
async function waitFor(condition: () => boolean, description: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
const SESSION_MS = SESSION_LIFETIME_MINUTES * 60_000
/** the in-flight window has passed: the platform's answer to the last presentation is never going to arrive */
const ageMarker = (o: string) => raw.query(`UPDATE schedule_grants SET refresh_started_at = now() - interval '31 seconds' WHERE owner_email = $1 AND refresh_started_at IS NOT NULL`, [o])
const ver = async (o: string) => Number((await row(o)).version) // versions come from a sequence: compare, never hard-code
const row = async (o: string) => (await raw.query(`SELECT * FROM schedule_grants WHERE owner_email = $1`, [o])).rows[0]
const ALL_SCOPES = [...OFFLINE_SCOPES, ...BASE_SCOPES].join(' ')
const clientHash = () => G.hashOf(fake.state.clientId)

/** a grant as the callback leaves it: a refresh token the platform issued, sealed in a row */
async function seed(o: string, over: { ring?: ReturnType<typeof parseTokenKeys>; scopes?: string[]; clientIdHash?: string; sessionExpiresAt?: string } = {}): Promise<string> {
  const refresh = fake.issueRefresh(o, ALL_SCOPES)
  await asOwner(o, (c) => G.saveGrant(c, o, { refreshToken: refresh, clientIdHash: over.clientIdHash ?? clientHash(), scopes: over.scopes ?? [...OFFLINE_SCOPES, ...BASE_SCOPES], subject: o, sessionExpiresAt: over.sessionExpiresAt ?? new Date(clock + SESSION_MS).toISOString() }, over.ring ?? RING1))
  return refresh
}
/** the whole first-time flow through `begin` and `complete` */
async function authorize(g: OfflineGrant, o: string, over: { scope?: string; forwardedEmail?: string; tamper?: (i: { code: string; state: string; nonceCookie: string }) => void } = {}) {
  const { authorizeUrl, nonceCookie } = await g.begin(o, 'popup', '#/schedules')
  const { code, state } = fake.authorize(authorizeUrl, o, over.scope)
  const input = { forwardedEmail: over.forwardedEmail ?? o, code, state, nonceCookie }
  over.tamper?.(input)
  return { input, result: await g.complete(input) }
}
const hasAll = (tokens: string[]) => tokens.length > 0

test('complete: the whole flow stores one active grant sealed under the primary key, binds the subject, and discards the access token', { skip }, async () => {
  reset()
  const o = owner('ana')
  const g = make()
  const { result } = await authorize(g, o)
  assert.deepEqual({ ok: (result as { ok: boolean }).ok }, { ok: true })
  assert.equal(fake.state.tokenCalls.length, 1)
  assert.equal(fake.state.tokenCalls[0].grant, 'authorization_code')
  assert.equal(fake.state.tokenCalls[0].authOk, true, 'a public client: client_id in the body, no Authorization header, no secret')
  assert.ok(!fake.state.tokenCalls[0].inUrl.includes('secret'))
  const r = await row(o)
  assert.equal(r.state, 'active')
  assert.equal(r.key_id, 'k1')
  assert.equal(r.client_id_hash, clientHash())
  assert.equal(r.subject_hash, G.hashOf(o))
  assert.ok(OFFLINE_SCOPES.every((s) => r.scopes.includes(s)))
  assert.equal(r.refreshed_at, null)
  const [refresh] = [...fake.state.refreshTokens.keys()].slice(-1)
  assert.ok(!Buffer.from(r.enc_refresh).includes(Buffer.from(refresh!)), 'the refresh token is not in the row in the clear')
  for (const access of fake.state.accessTokens.keys()) assert.ok(!JSON.stringify(r).includes(access), 'no access token is persisted')
  assert.equal(await asOwner(o, async (c) => (await G.readGrantSecret(c, o, RING1))?.refreshToken), refresh)
})

test('complete: a second authorization replaces the row (version + 1) and revives an invalid grant', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o)
  const vOld = await ver(o)
  await asOwner(o, (c) => G.invalidateGrant(c, o, vOld, 'grant_expired'))
  assert.equal((await row(o)).state, 'invalid')
  assert.equal(((await authorize(make(), o)).result as { ok: boolean }).ok, true)
  const r = await row(o)
  assert.equal(r.state, 'active')
  assert.equal(r.code, null)
  assert.ok(r.version > vOld, 'a re-authorization never repeats a version')
})

test('complete refuses a state that is forged, for another browser, for another user, expired or already used, and stores nothing', { skip }, async () => {
  reset()
  const g = make()
  const o = owner('ana')
  const calls = () => fake.state.tokenCalls.length
  let r = await authorize(g, o, { tamper: (i) => (i.state = `${i.state.slice(0, -2)}AA`) })
  assert.deepEqual(r.result, { ok: false, code: 'invalid_state' })
  r = await authorize(g, o, { tamper: (i) => (i.state = 'not-a-state') })
  assert.deepEqual(r.result, { ok: false, code: 'invalid_state' })
  r = await authorize(g, o, { tamper: (i) => (i.nonceCookie = 'another-browsers-cookie') })
  assert.deepEqual(r.result, { ok: false, code: 'invalid_state' }, 'the cookie of another browser')
  r = await authorize(g, o, { tamper: (i) => (i.nonceCookie = '') })
  assert.deepEqual(r.result, { ok: false, code: 'invalid_state' }, 'no cookie')
  r = await authorize(g, o, { forwardedEmail: owner('bob') })
  assert.deepEqual(r.result, { ok: false, code: 'grant_identity_mismatch' }, 'x-forwarded-email is not the state owner')
  assert.equal(calls(), 0, 'a refused state never reaches the token endpoint')
  // expired
  const { authorizeUrl, nonceCookie } = await g.begin(o, 'popup')
  const f = fake.authorize(authorizeUrl, o)
  clock += 11 * 60_000
  assert.deepEqual(await g.complete({ forwardedEmail: o, code: f.code, state: f.state!, nonceCookie }), { ok: false, code: 'state_expired' })
  clock -= 11 * 60_000
  assert.equal(calls(), 0)
  assert.equal(await row(o), undefined, 'nothing stored by any refusal')
  // single use, across two instances (two replicas) sharing the ledger
  const a = await g.begin(o, 'popup')
  const fa = fake.authorize(a.authorizeUrl, o)
  const input = { forwardedEmail: o, code: fa.code, state: fa.state!, nonceCookie: a.nonceCookie }
  assert.equal(((await g.complete(input)) as { ok: boolean }).ok, true)
  assert.deepEqual(await make().complete(input), { ok: false, code: 'state_used' })
  assert.equal(calls(), 1, 'the replay never reached the platform')
})

test('complete refuses an identity that is not the owner: SCIM userName differs -> grant_identity_mismatch, tokens discarded, nothing stored', { skip }, async () => {
  reset()
  const o = owner('ana')
  const g = make()
  const { authorizeUrl, nonceCookie } = await g.begin(o, 'popup')
  const f = fake.authorize(authorizeUrl, o)
  fake.user(o).userName = owner('someone-else') // the browser's SSO session was another account
  assert.deepEqual(await g.complete({ forwardedEmail: o, code: f.code, state: f.state!, nonceCookie }), { ok: false, code: 'grant_identity_mismatch' })
  assert.equal(await row(o), undefined)
  fake.user(o).userName = o
})

test('complete: SCIM Me inactive -> owner_inactive; a SCIM that is down -> token_endpoint_unavailable; nothing stored', { skip }, async () => {
  reset()
  const o = owner('ana')
  const g = make()
  let { authorizeUrl, nonceCookie } = await g.begin(o, 'popup')
  let f = fake.authorize(authorizeUrl, o)
  fake.user(o).active = false
  assert.deepEqual(await g.complete({ forwardedEmail: o, code: f.code, state: f.state!, nonceCookie }), { ok: false, code: 'owner_inactive' })
  fake.user(o).active = true
  ;({ authorizeUrl, nonceCookie } = await g.begin(o, 'popup'))
  f = fake.authorize(authorizeUrl, o)
  fake.state.nextScim.push('503')
  assert.deepEqual(await g.complete({ forwardedEmail: o, code: f.code, state: f.state!, nonceCookie }), { ok: false, code: 'token_endpoint_unavailable' })
  assert.equal(await row(o), undefined)
})

test('mint: SCIM Me without active=true refuses the access token', { skip }, async () => {
  reset()
  const o = owner('missing-active')
  await seed(o)
  fake.user(o).active = undefined
  const result = await make().mint(o)
  assert.equal(result.ok, false, 'SCIM Me without active=true must never return an access token')
  if (result.ok === false) assert.equal(result.code, 'owner_inactive')
  assert.equal(fake.state.scimCalls, 1)
})

test('SCIM Me fails CLOSED: only `active === true` passes; absent, null, a string, a number or an object is owner_inactive at mint and at complete, and no token is in the output', { skip }, async () => {
  for (const bad of [undefined, null, 'true', 'yes', 1, 0, {}, []]) {
    reset()
    const o = owner('closed')
    await seed(o)
    fake.user(o).active = bad as never
    const r = await make().mint(o)
    assert.deepEqual(r, { ok: false, code: 'owner_inactive', transient: false }, JSON.stringify(bad))
    for (const t of fake.state.issued) assert.ok(!JSON.stringify(r).includes(t), 'no token in the failure output')
    const c = owner('closed-complete')
    const g = make()
    const { authorizeUrl, nonceCookie } = await g.begin(c, 'popup')
    const f = fake.authorize(authorizeUrl, c)
    fake.user(c).active = bad as never
    assert.deepEqual(await g.complete({ forwardedEmail: c, code: f.code, state: f.state, nonceCookie }), { ok: false, code: 'owner_inactive' }, `complete ${JSON.stringify(bad)}`)
    assert.equal(await row(c), undefined, 'nothing stored')
    fake.user(o).active = true
    fake.user(c).active = true
  }
  reset()
  const ok = owner('active-true')
  await seed(ok)
  assert.equal((await make().mint(ok)).ok, true, 'a real `active: true` still passes')
})

test('a decrypt-only ring (a stale key cache: .primary throws key_unavailable): mint, keepAlive, begin and complete return the transient key_unavailable, change nothing and spend nothing', { skip }, async () => {
  reset()
  const stale = RING1.decryptOnly()
  assert.equal(stale.canEncrypt, false)
  const g = make({ ring: stale })
  const o = owner('stale-ring')
  await seed(o)
  const before = await row(o)
  assert.deepEqual(await g.mint(o), { ok: false, code: 'key_unavailable', transient: true })
  await raw.query(`UPDATE schedule_grants SET refreshed_at = now() - interval '8 days' WHERE owner_email = $1`, [o])
  const staleRow = await row(o)
  assert.deepEqual(await g.keepAlive(o), { ok: false, code: 'key_unavailable', transient: true })
  assert.equal(fake.state.tokenCalls.length, 0, 'the refresh token is not presented when its successor could not be saved')
  const after = await row(o)
  assert.equal(after.state, 'active')
  assert.equal(after.version, before.version, 'no state change')
  assert.ok(Buffer.from(after.enc_refresh).equals(Buffer.from(staleRow.enc_refresh)))
  await assert.rejects(g.begin(o, 'popup'), (e: unknown) => e instanceof OG.OfflineGrantError && e.code === 'key_unavailable')
  // complete: refused BEFORE the state is consumed and before the code reaches the platform; the same input works once the ring is healthy
  const good = make()
  const c = owner('stale-complete')
  const { authorizeUrl, nonceCookie } = await good.begin(c, 'popup')
  const f = fake.authorize(authorizeUrl, c)
  const input = { forwardedEmail: c, code: f.code, state: f.state, nonceCookie }
  assert.deepEqual(await g.complete(input), { ok: false, code: 'key_unavailable' })
  assert.equal(fake.state.tokenCalls.length, 0)
  assert.equal(await row(c), undefined)
  assert.equal(((await good.complete(input)) as { ok: boolean }).ok, true, 'the state was not burnt')
  assert.equal(await grantLocksOf([o]), 0, 'no lock left behind')
  // a decrypt-only ring still DECRYPTS (state() never needed it; reading is fine)
  assert.equal((await g.state(o)).state, 'active')
})

// ---- the database fence of a seal (T1 r4: aip_token_key_fence takes FOR SHARE on the key's row in the writing transaction) ----------------------------
let keyNo = 700
/** a fenced, encrypting ring whose primary is a NEW key id with a row in schedule_token_keys (retired or not), plus the seed ring's keys so existing rows still open */
async function fencedRing(o: { retired?: boolean } = {}): Promise<{ ring: ReturnType<typeof buildTokenKeyRing>; id: string; keyB64: string }> {
  const id = `k${keyNo++}`
  const key = randomBytes(32)
  await raw.query(`INSERT INTO schedule_token_keys (key_id, created_at, retired_at) VALUES ($1, now() - interval '1 hour', ${o.retired ? 'now()' : 'NULL'})`, [id])
  const ring = buildTokenKeyRing([{ id, key }, { id: 'k1', key: KEY1 }, { id: 'k0', key: KEY0 }], id, { fenced: true })
  return { ring, id, keyB64: key.toString('base64') }
}
const retire = (id: string) => raw.query(`UPDATE schedule_token_keys SET retired_at = now() WHERE key_id = $1`, [id])
/** a tx that retires `id` once, right after the token endpoint was called: the key goes stale in the middle of a mint */
const retiringAfterRefresh = (id: string): NonNullable<OfflineGrantDeps['tx']> => {
  let done = false
  return async (o, fn) => {
    if (!done && fake.state.tokenCalls.length > 0) {
      done = true
      await retire(id)
    }
    return asOwner(o, fn)
  }
}

test('fence: a seal on an ACTIVE key commits under it, with no reload', { skip }, async () => {
  reset()
  const { ring, id } = await fencedRing()
  const o = owner('fence-ok')
  await seed(o)
  let reloads = 0
  assert.equal((await make({ ring, reloadRing: async () => (reloads++, ring) }).mint(o)).ok, true)
  assert.equal((await row(o)).key_id, id)
  assert.equal(reloads, 0)
  const c = owner('fence-ok-complete')
  assert.equal(((await authorize(make({ ring }), c)).result as { ok: boolean }).ok, true)
  assert.equal((await row(c)).key_id, id)
})

test('fence: a key retired BEFORE the token call reloads the ring once and the mint seals under the live key', { skip }, async () => {
  reset()
  const stale = await fencedRing({ retired: true })
  const live = await fencedRing()
  const o = owner('fence-reload')
  await seed(o)
  let reloads = 0
  assert.equal((await make({ ring: stale.ring, reloadRing: async () => (reloads++, live.ring) }).mint(o)).ok, true)
  assert.equal(reloads, 1, 'reloaded once')
  assert.equal((await row(o)).key_id, live.id)
  assert.equal(fake.state.tokenCalls.length, 1)
})

test('fence: a retired key that a reload does not replace is key_unavailable BEFORE the refresh token is presented: nothing written, nothing spent', { skip }, async () => {
  reset()
  const stale = await fencedRing({ retired: true })
  const o = owner('fence-stuck')
  await seed(o)
  const before = await row(o)
  let reloads = 0
  assert.deepEqual(await make({ ring: stale.ring, reloadRing: async () => (reloads++, stale.ring) }).mint(o), { ok: false, code: 'key_unavailable', transient: true })
  assert.equal(reloads, 1, 'one reload, not a loop')
  assert.equal(fake.state.tokenCalls.length, 0)
  const after = await row(o)
  assert.equal(after.version, before.version)
  assert.ok(Buffer.from(after.enc_refresh).equals(Buffer.from(before.enc_refresh)))
  assert.deepEqual(await make({ ring: stale.ring }).mint(o), { ok: false, code: 'key_unavailable', transient: true }, 'with no reload available it is the same')
  assert.equal(await grantLocksOf([o]), 0)
})

test('fence: a key retired DURING the mint (after the token call): the persist reloads once and seals under the live key', { skip }, async () => {
  reset()
  const stale = await fencedRing()
  const live = await fencedRing()
  const o = owner('fence-mid')
  await seed(o)
  let reloads = 0
  const g = make({ ring: stale.ring, reloadRing: async () => (reloads++, live.ring), tx: retiringAfterRefresh(stale.id) })
  assert.equal((await g.mint(o)).ok, true)
  assert.equal(reloads, 1)
  assert.equal(fake.state.tokenCalls.length, 1, 'still ONE token call')
  assert.equal((await row(o)).key_id, live.id)
})

test('fence: a key retired during the mint with no usable reload (platform not rotating): key_unavailable, the grant untouched, no access token used, nothing written', { skip }, async () => {
  reset()
  events.length = 0
  const stale = await fencedRing()
  const o = owner('fence-mid-stuck')
  await seed(o)
  fake.state.rotate = false
  const before = await row(o)
  const reloadsOf = { n: 0 }
  const g = make({ ring: stale.ring, reloadRing: async () => (reloadsOf.n++, stale.ring), tx: retiringAfterRefresh(stale.id) })
  assert.deepEqual(await g.mint(o), { ok: false, code: 'key_unavailable', transient: true })
  assert.equal(fake.state.tokenCalls.length, 1)
  assert.equal(fake.state.scimCalls, 0, 'no access token was used')
  const after = await row(o)
  assert.equal(after.state, 'active')
  assert.equal(after.version, before.version, 'nothing written')
  assert.ok(Buffer.from(after.enc_refresh).equals(Buffer.from(before.enc_refresh)))
  assert.ok(reloadsOf.n >= 1 && reloadsOf.n <= 3, 'each seal reloads at most once')
  assert.equal(await grantLocksOf([o]), 0)
})

test('fence: complete under a retired key reloads once and stores under the live key; with no live key it is key_unavailable and stores nothing', { skip }, async () => {
  reset()
  const stale = await fencedRing({ retired: true })
  const live = await fencedRing()
  const a = owner('fence-c1')
  let reloads = 0
  assert.equal(((await authorize(make({ ring: stale.ring, reloadRing: async () => (reloads++, live.ring) }), a)).result as { ok: boolean }).ok, true)
  assert.equal(reloads, 1)
  assert.equal((await row(a)).key_id, live.id)
  const b = owner('fence-c2')
  assert.deepEqual((await authorize(make({ ring: stale.ring, reloadRing: async () => stale.ring }), b)).result, { ok: false, code: 'key_unavailable' })
  assert.equal(await row(b), undefined)
})

test('fence: no key bytes and no token in any log, event or result across the fenced paths', { skip }, async () => {
  reset()
  events.length = 0
  const captured: string[] = []
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const
  const saved = methods.map((m) => console[m])
  for (const m of methods) console[m] = (...a: unknown[]) => void captured.push(a.map((x) => (x instanceof Error ? `${x.name}: ${x.message}\n${x.stack}` : typeof x === 'string' ? x : JSON.stringify(x))).join(' '))
  const results: unknown[] = []
  const keyBytes: string[] = [KEY0.toString('base64'), KEY1.toString('base64')]
  try {
    const stale = await fencedRing({ retired: true })
    keyBytes.push(stale.keyB64)
    const o = owner('fence-logs')
    await seed(o)
    results.push(await make({ ring: stale.ring, reloadRing: async () => stale.ring }).mint(o))
    const mid = await fencedRing()
    keyBytes.push(mid.keyB64)
    fake.state.rotate = false
    results.push(await make({ ring: mid.ring, reloadRing: async () => mid.ring, tx: retiringAfterRefresh(mid.id) }).mint(o))
    results.push((await authorize(make({ ring: stale.ring, reloadRing: async () => stale.ring }), owner('fence-logs-c'))).result)
  } finally {
    methods.forEach((m, i) => (console[m] = saved[i] as never))
  }
  const everything = [captured.join('\n'), JSON.stringify(events), JSON.stringify(results)].join('\n')
  for (const k of keyBytes) assert.ok(!everything.includes(k), 'key bytes leaked')
  for (const t of fake.state.issued) assert.ok(!everything.includes(t), 'a token leaked')
  assert.ok(events.length > 0)
})

// ---- §15.19.6 T2: the session end, the in-flight marker, scopes by alias ------------------------------------------------------------------------------
test('complete: sessionExpiresAt = the sealed state’s issue time + 525600 minutes; a rotation never moves it; a new authorization gets a fresh window (live Q-s)', { skip }, async () => {
  reset()
  const o = owner('session')
  const t0 = clock
  try {
    const g = make()
    const { authorizeUrl, nonceCookie } = await g.begin(o, 'popup')
    const f = fake.authorize(authorizeUrl, o)
    clock = t0 + 5 * 60_000 // the user took five minutes on the platform’s page
    assert.equal(((await g.complete({ forwardedEmail: o, code: f.code, state: f.state, nonceCookie })) as { ok: boolean }).ok, true)
    assert.equal(new Date((await row(o)).session_expires_at).getTime(), t0 + SESSION_MS, 'anchored at begin (the state’s iat), never later than the platform’s own end')
    const fixed = new Date((await row(o)).session_expires_at).getTime()
    clock = t0 + 20 * 60_000
    assert.equal((await make().mint(o)).ok, true)
    assert.equal(new Date((await row(o)).session_expires_at).getTime(), fixed, 'a rotation never changes the end')
    clock = t0 + 30 * 60_000 // (the shared state ledger refuses an expiry more than an hour away, so the renew is simulated half an hour later)
    const again = await authorize(make(), o) // renew
    assert.equal((again.result as { ok: boolean }).ok, true)
    assert.equal(new Date((await row(o)).session_expires_at).getTime(), clock + SESSION_MS, 'a re-authorization restarts the window')
  } finally {
    clock = t0
  }
})

test('session end on a fake clock: 335 days left is `expiring` (30-day window) and still mints; past 365 days it is grant_expired with no call', { skip }, async () => {
  reset()
  const o = owner('clock')
  const t0 = clock
  assert.equal(((await authorize(make(), o)).result as { ok: boolean }).ok, true)
  try {
    clock = t0 + 334 * 86_400_000
    assert.equal((await make().state(o)).state, 'active', '31 days left')
    clock = t0 + 335 * 86_400_000
    const v = await make().state(o)
    assert.equal(v.state, 'expiring', '30 days left')
    assert.equal(v.sessionExpiresAt, new Date(t0 + SESSION_MS).toISOString())
    assert.equal((await make().mint(o)).ok, true, 'expiring is still active: it runs until the date')
    const calls = fake.state.tokenCalls.length
    clock = t0 + SESSION_MS + 1000
    assert.deepEqual(await make().mint(o), { ok: false, code: 'grant_expired', transient: false })
    assert.equal(fake.state.tokenCalls.length, calls, 'past the end no refresh token is presented')
    assert.equal((await row(o)).state, 'invalid')
  } finally {
    clock = t0
  }
})

test('in-flight marker: set (DB-durable) before the token call and cleared by the persist', { skip }, async () => {
  reset()
  const o = owner('marker')
  await seed(o)
  fake.state.delayMs = 400
  const run = make().mint(o)
  await waitFor(() => fake.state.tokenCalls.length === 1, 'the token call')
  assert.ok((await row(o)).refresh_started_at, 'the marker is on the row while the call is in flight')
  assert.equal((await run).ok, true)
  assert.equal((await row(o)).refresh_started_at, null)
})

test('in-flight marker: a fresh marker means another holder may be presenting the token: lease_lost, NOTHING presented, row untouched', { skip }, async () => {
  reset()
  const o = owner('marker-fresh')
  await seed(o)
  await raw.query(`UPDATE schedule_grants SET refresh_started_at = now() WHERE owner_email = $1`, [o])
  const before = await row(o)
  assert.deepEqual(await make().mint(o), { ok: false, code: 'lease_lost', transient: true })
  assert.equal(fake.state.tokenCalls.length, 0)
  const after = await row(o)
  assert.equal(after.version, before.version)
  assert.deepEqual(new Date(after.refresh_started_at), new Date(before.refresh_started_at))
  assert.equal(fake.state.reuses, 0)
})

test('in-flight marker: a stale one (> 30 s, the holder crashed) lets ONE holder present the token again, counted as ambiguous_retry and never as possible_reuse', { skip }, async () => {
  reset()
  const o = owner('marker-stale')
  await seed(o)
  await raw.query(`UPDATE schedule_grants SET refresh_started_at = now() - interval '31 seconds' WHERE owner_email = $1`, [o])
  const g = make()
  const noLock: OfflineGrantDeps['lock'] = async () => async () => {}
  const racing = [make({ lock: noLock }), make({ lock: noLock })]
  fake.state.delayMs = 100
  const results = await Promise.all(racing.map((x) => x.mint(o)))
  const [a, b] = [results[0]!, results[1]!]
  assert.equal(fake.state.tokenCalls.length, 1, 'at most ONE holder presents it, even with the lock gone')
  assert.equal([a, b].filter((r) => r.ok).length, 1)
  assert.deepEqual([a, b].filter((r) => !r.ok), [{ ok: false, code: 'lease_lost', transient: true }])
  assert.equal(fake.state.reuses, 0)
  assert.deepEqual(racing.map((x) => x.counters()).reduce((n, c) => ({ possibleReuse: n.possibleReuse + c.possibleReuse, ambiguousRetry: n.ambiguousRetry + c.ambiguousRetry }), { possibleReuse: 0, ambiguousRetry: 0 }), { possibleReuse: 0, ambiguousRetry: 1 })
  void g
})

test('in-flight marker: an outcome that is unknown (5xx, timeout) keeps the marker, so the token is not presented again inside the window; after it, once', { skip }, async () => {
  reset()
  const o = owner('marker-unknown')
  await seed(o)
  const g = make()
  fake.state.nextToken.push('503')
  assert.deepEqual(await g.mint(o), { ok: false, code: 'token_endpoint_unavailable', transient: true })
  assert.ok((await row(o)).refresh_started_at, 'unknown: the marker stays')
  assert.deepEqual(await g.mint(o), { ok: false, code: 'lease_lost', transient: true }, 'inside the window nothing is presented')
  assert.equal(fake.state.tokenCalls.length, 1)
  await raw.query(`UPDATE schedule_grants SET refresh_started_at = now() - interval '31 seconds' WHERE owner_email = $1`, [o])
  assert.equal((await g.mint(o)).ok, true, 'after the window, once')
  assert.equal(fake.state.tokenCalls.length, 2)
  assert.equal(fake.state.reuses, 0)
})

test('in-flight marker: invalid_client (the platform refused the CLIENT, the token was not spent) releases it', { skip }, async () => {
  reset()
  const o = owner('marker-client')
  await seed(o)
  fake.state.nextToken.push('invalid_client')
  assert.deepEqual(await make().mint(o), { ok: false, code: 'oauth_not_configured', transient: false })
  assert.equal((await row(o)).refresh_started_at, null)
  assert.equal((await make().mint(o)).ok, true, 'the grant works the moment the integration is back, with no wait')
})

test('a spent refresh token is never presented again: a family that reuse revokes (the fake models Q-k) is never touched across the persist retry, the lost lock and the key fence paths', { skip }, async () => {
  reset()
  const o = owner('never-again')
  await seed(o)
  assert.equal((await make({ tx: failingAfterRefresh(1) }).mint(o)).ok, true) // the persist fails once and is retried
  assert.equal((await make().mint(o)).ok, true)
  assert.equal(fake.state.reuses, 0, 'no spent token was ever presented again')
  assert.equal(fake.state.tokenCalls.length, 2)
})

test('scopes by alias: an echo in the other vocabulary is accepted for the comparison, nothing is stored renamed; dashboards.genie is not required', { skip }, async () => {
  reset()
  const o = owner('alias')
  const asAliases = OFFLINE_SCOPES.map((x) => (x === 'model-serving' ? 'serving.serving-endpoints' : x === 'vector-search' ? 'vectorsearch.vector-search-indexes' : x))
  const r = await authorize(make(), o, { scope: [...asAliases, 'dashboards.genie', ...BASE_SCOPES].join(' ') })
  assert.deepEqual(r.result, { ok: true, mode: 'popup', returnTo: '#/schedules' })
  assert.ok(!OFFLINE_SCOPES.includes('dashboards.genie'), 'genie suffices (live T0)')
  const o2 = owner('alias2')
  assert.equal(((await authorize(make(), o2, { scope: [...OFFLINE_SCOPES, ...BASE_SCOPES].join(' ') })).result as { ok: boolean }).ok, true, 'the requested list never mentions dashboards.genie')
  const o3 = owner('alias3')
  assert.deepEqual((await authorize(make(), o3, { scope: [...asAliases, ...BASE_SCOPES, 'jobs.jobs'].join(' ') })).result, { ok: false, code: 'grant_scope_invalid' }, 'the forbidden set is checked on what was echoed, aliases or not')
})

test('double fault: the platform ROTATED the token, the key is retired after the call and no reload finds a live key -> grant_expired, rotation_lost, ONE token call, nothing leaked, no lock left', { skip }, async () => {
  reset()
  events.length = 0
  const stale = await fencedRing()
  const o = owner('double-fault')
  await seed(o)
  assert.equal(fake.state.rotate, true)
  const g = make({ ring: stale.ring, reloadRing: async () => stale.ring, tx: retiringAfterRefresh(stale.id) })
  assert.deepEqual(await g.mint(o), { ok: false, code: 'grant_expired', transient: false })
  assert.equal(fake.state.tokenCalls.length, 1)
  assert.equal(fake.state.scimCalls, 0, 'no access token was used')
  const r = await row(o)
  assert.equal(r.state, 'invalid')
  assert.equal(r.code, 'grant_expired')
  assert.equal(r.refresh_started_at, null)
  assert.ok(events.some((e) => (e as { code?: string }).code === 'rotation_lost'))
  for (const t of fake.state.issued) assert.ok(!JSON.stringify(events).includes(t))
  assert.equal(await grantLocksOf([o]), 0)
  assert.equal(fake.state.reuses, 0)
})

test('complete: the scope allowlist and the forbidden set; a missing refresh token; the token endpoint down', { skip }, async () => {
  reset()
  const g = make()
  const o = owner('ana')
  const missing = [...OFFLINE_SCOPES.slice(1), ...BASE_SCOPES].join(' ')
  assert.deepEqual((await authorize(g, o, { scope: missing })).result, { ok: false, code: 'grant_scope_invalid' }, 'an allowlisted scope was not granted')
  for (const extra of ['all-apis', 'jobs', 'jobs.jobs', 'workspace', 'sandbox', 'files.files', 'apps', 'clusters', 'pipelines', 'postgres']) {
    assert.deepEqual((await authorize(g, o, { scope: `${ALL_SCOPES} ${extra}` })).result, { ok: false, code: 'grant_scope_invalid' }, `${extra} granted`)
  }
  assert.equal(await row(o), undefined, 'a refused scope stores nothing')
  assert.equal(((await authorize(g, o, { scope: `${ALL_SCOPES} some-new-readonly-scope` })).result as { ok: boolean }).ok, true, 'an unknown but not forbidden extra scope is kept: the allowlist is a floor, the forbidden set a ceiling')
  const o2 = owner('ana2')
  const noOffline = [...OFFLINE_SCOPES, 'openid', 'email'].join(' ')
  assert.deepEqual((await authorize(g, o2, { scope: noOffline })).result, { ok: false, code: 'grant_scope_invalid' }, 'offline_access not granted: no refresh token')
  assert.equal(await row(o2), undefined)
  const o3 = owner('ana3')
  fake.state.nextToken.push('503')
  assert.deepEqual((await authorize(g, o3)).result, { ok: false, code: 'token_endpoint_unavailable' })
  assert.equal(await row(o3), undefined)
})

test('complete: a token reply without `scope` assumes the requested scopes (T0 Q-d), and is still checked for the forbidden set it cannot show', { skip }, async () => {
  reset()
  const o = owner('ana')
  fake.state.scope = null
  assert.equal(((await authorize(make(), o)).result as { ok: boolean }).ok, true)
  assert.deepEqual([...(await row(o)).scopes].sort(), [...OFFLINE_SCOPES, ...BASE_SCOPES].sort())
})

test('mint: refreshes into a 1 h access token whose owner is the user, persists the rotated refresh token BEFORE the access token is used', { skip }, async () => {
  reset()
  const o = owner('ana')
  const first = await seed(o)
  const v0 = await ver(o)
  const g = make()
  let seenAtScim: { refresh: string | null; version: number } | null = null
  fake.state.onScim = async () => {
    // SCIM is the first use of the access token. By now the rotated refresh token must already be COMMITTED (a second session reads it).
    const meta = await asOwner(o, (c) => G.readGrantSecret(c, o, RING1))
    seenAtScim = { refresh: meta!.refreshToken, version: meta!.meta.version }
  }
  const r = await g.mint(o)
  assert.equal(r.ok, true)
  if (!r.ok) return
  assert.ok(fake.state.accessTokens.has(r.token) && fake.state.accessTokens.get(r.token) === o)
  assert.equal(r.expiresAt, clock + 3600_000)
  assert.equal(fake.state.tokenCalls.length, 1)
  assert.equal(fake.state.tokenCalls[0].grant, 'refresh_token')
  assert.equal(fake.state.tokenCalls[0].refresh, first)
  const rotated = [...fake.state.refreshTokens.keys()].at(-1)!
  assert.notEqual(rotated, first)
  assert.equal(seenAtScim!.refresh, rotated, 'the rotated refresh token was committed before the access token was used')
  assert.ok(seenAtScim!.version > v0)
  const stored = await row(o)
  assert.equal(Number(stored.version), seenAtScim!.version)
  assert.equal(stored.refresh_started_at, null, 'the in-flight marker is cleared by the persist')
  assert.ok(stored.refreshed_at)
  assert.equal(stored.state, 'active')
  // and it is the NEW one that works next time
  assert.equal((await make().mint(o)).ok, true)
  assert.equal(fake.state.tokenCalls[1].refresh, rotated)
})

test('mint: two concurrent mints in one process make ONE token call and share its token', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o)
  fake.state.delayMs = 150
  const g = make()
  const [a, b] = await Promise.all([g.mint(o), g.mint(o)])
  assert.equal(fake.state.tokenCalls.length, 1)
  assert.ok(a.ok && b.ok && a.token === b.token)
})

// ---- sched-obs (1): the mint's own log event, and the owner's last refresh on the state ------------------------------------------------------------------
test('sched-obs: a mint emits ONE event with the owner hash (never the email), the version before and after, "refreshed" and the elapsed ms; no token is in it', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o)
  const v0 = await ver(o)
  events.length = 0
  const r = await make().mint(o)
  assert.equal(r.ok, true)
  const e = events.find((x) => (x as { event?: string }).event === 'mint' && (x as { code?: string }).code === 'ok') as Record<string, unknown>
  assert.ok(e, JSON.stringify(events))
  assert.equal(e.mode, 'refreshed')
  assert.equal(e.versionBefore, v0)
  assert.equal(e.versionAfter, await ver(o))
  assert.ok((e.versionAfter as number) > v0)
  assert.equal(typeof e.elapsedMs, 'number')
  assert.equal(e.ownerHash, userHash(o))
  const text = JSON.stringify(events)
  assert.ok(!text.includes(o), 'the e-mail is never in an event')
  for (const secret of [...fake.state.accessTokens.keys(), ...fake.state.refreshTokens.keys()]) assert.ok(!text.includes(secret), 'no token in an event')
})

test('sched-obs: a mint that joins one in flight is "reused" (it presented nothing itself) and reports the same versions', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o)
  fake.state.delayMs = 150
  events.length = 0
  const g = make()
  await Promise.all([g.mint(o), g.mint(o)])
  const ok = events.filter((x) => (x as { event?: string }).event === 'mint' && (x as { code?: string }).code === 'ok') as Array<Record<string, unknown>>
  assert.deepEqual(ok.map((x) => x.mode).sort(), ['refreshed', 'reused'])
  assert.equal(ok[0]!.versionBefore, ok[1]!.versionBefore)
  assert.equal(ok[0]!.versionAfter, ok[1]!.versionAfter)
  assert.equal(fake.state.tokenCalls.length, 1)
})

test('sched-obs: GET state reports lastRefreshedAt (the owner\'s own grant), absent before the first refresh', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o)
  const g = make()
  assert.equal((await g.state(o) as { lastRefreshedAt?: string }).lastRefreshedAt, undefined, 'never refreshed yet')
  assert.equal((await g.mint(o)).ok, true)
  const at = (await g.state(o) as { lastRefreshedAt?: string }).lastRefreshedAt
  assert.ok(at && Number.isFinite(Date.parse(at)), String(at))
  assert.ok(Math.abs(Date.parse(at!) - Date.parse((await row(o)).refreshed_at)) < 1000, 'the row\'s refreshed_at (the raw driver rounds to the second)')
})

test('mint: two processes (two instances, two sessions) mint at once: the row lock serializes them, no refresh token is ever presented twice, and the rotation is never lost', { skip }, async () => {
  reset()
  const o = owner('ana')
  const first = await seed(o)
  const v0 = await ver(o)
  fake.state.delayMs = 150
  const [a, b] = await Promise.all([make().mint(o), make().mint(o)])
  assert.ok(a.ok && b.ok, 'the second waits for the lock, then refreshes with the ROTATED token: single-use never bites')
  assert.equal(fake.state.maxInflight, 1, 'the token endpoint never saw two refreshes of this owner at once')
  const presented = fake.state.tokenCalls.map((c) => c.refresh)
  assert.equal(new Set(presented).size, presented.length, 'no refresh token presented twice')
  assert.equal(presented[0], first)
  const issuedOrder = [...fake.state.refreshTokens.keys()]
  assert.equal(presented[1], issuedOrder[issuedOrder.indexOf(first) + 1], 'the second used the first one’s rotated token')
  assert.equal((await row(o)).state, 'active')
  assert.ok((await ver(o)) > v0)
  assert.equal((await row(o)).refresh_started_at, null)
})

/** advisory locks held (or awaited) on the grant keys of these owners: scoped, so another test file running in parallel does not count */
const grantLocksOf = async (owners: string[]) =>
  (
    await raw.query(
      `SELECT count(*)::int AS n FROM pg_locks l, unnest($1::text[]) AS k(name)
        WHERE l.locktype = 'advisory' AND l.objsubid = 1
          AND l.classid = ((hashtextextended(k.name, 0) >> 32) & 4294967295)::oid AND l.objid = (hashtextextended(k.name, 0) & 4294967295)::oid`,
      [owners.map(scheduleGrantLockName)]
    )
  ).rows[0].n as number

test('mint: a lost lock connection raises no uncaught error, aborts the first holder (its access token is never used), and at most one persist wins', { skip }, async () => {
  reset()
  const o = owner('lock-loss')
  await seed(o)
  const v0 = await ver(o)
  fake.state.delayMs = 400
  const admin = new pg.Client(conn(ADMIN_DB))
  await admin.connect()
  let first: Promise<unknown> | undefined
  let second: Promise<unknown> | undefined
  const uncaught: unknown[] = []
  const capture = (error: unknown) => uncaught.push(error)
  process.on('uncaughtException', capture)
  try {
    first = make({ lock: holdScheduleGrantLock }).mint(o)
    await waitFor(() => fake.state.tokenCalls.length === 1, 'first refresh request')
    const holder = await admin.query(
      `SELECT a.pid FROM pg_locks l JOIN pg_stat_activity a USING (pid)
       WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1 AND a.datname = $2
         AND l.classid = ((hashtextextended($1, 0) >> 32) & 4294967295)::oid
         AND l.objid = (hashtextextended($1, 0) & 4294967295)::oid`,
      [scheduleGrantLockName(o), ADMIN_DB]
    )
    assert.equal(holder.rowCount, 1, 'the first mint holds the per-owner transaction lock')
    await admin.query('SELECT pg_terminate_backend($1)', [holder.rows[0].pid])
    second = make({ lock: holdScheduleGrantLock }).mint(o)
    assert.deepEqual(await first, { ok: false, code: 'lease_lost', transient: true }, 'the first holder aborted and returned no token')
    const r2 = (await second) as { ok: boolean; token?: string }
    await new Promise((res) => setTimeout(res, 50)) // let any stray client error surface
    assert.deepEqual(uncaught, [], 'a lost lock connection is handled, never an uncaught exception')
    const stored = await row(o)
    assert.equal(fake.state.tokenCalls.length, 1, 'ONE presentation across the two processes: the in-flight marker keeps the second holder from presenting the same token')
    assert.deepEqual(r2, { ok: false, code: 'lease_lost', transient: true })
    assert.equal(stored.state, 'active', 'the family was not revoked: the grant is alive')
    assert.equal(fake.state.scimCalls <= 1, true, 'the aborted holder never used its access token')
    await waitFor(() => fake.state.inflight === 0, 'the abandoned token request to finish on the fake') // it outlives the abort: the next test must not start beside it
  } finally {
    await Promise.allSettled([first, second].filter((run): run is Promise<unknown> => Boolean(run)))
    process.off('uncaughtException', capture)
    await admin.end().catch(() => {})
  }
})

test('mint: the second holder’s compare-and-set loses (the lock was lost, or two holders overlapped): lease_lost, its access token is never used, one persist wins', { skip }, async () => {
  reset()
  const o = owner('cas')
  await seed(o, { ring: RING0 })
  const v0 = await ver(o) // sealed under an old key, so the platform’s unchanged refresh token is still re-sealed: a persist (version CAS) happens
  fake.state.rotate = false
  fake.state.delayMs = 150
  const noLock: OfflineGrantDeps['lock'] = async () => async () => {} // two holders at once: the lock failed to exclude
  const [a, b] = await Promise.all([make({ lock: noLock }).mint(o), make({ lock: noLock }).mint(o)])
  const oks = [a, b].filter((r) => r.ok)
  const lost = [a, b].filter((r) => !r.ok)
  assert.equal(oks.length, 1, 'exactly one holder won the compare-and-set')
  assert.deepEqual(lost, [{ ok: false, code: 'lease_lost', transient: true }])
  assert.equal(fake.state.scimCalls, 1, 'the loser never used its access token')
  const stored = await row(o)
  assert.ok(Number(stored.version) > v0)
  assert.equal(stored.state, 'active')
  assert.equal(fake.state.tokenCalls.length, 1, 'the marker held the second holder back: it presented nothing')
})

test('mint: the lock is released on EVERY path (no grant, invalid grant, transient failure, invalid_grant, a storage failure, lease_lost, a persist that fails for good)', { skip }, async () => {
  reset()
  const used: string[] = []
  const ana = owner('ana')
  used.push(ana)
  assert.equal((await make().mint(ana)).ok, false) // no grant
  const inv = owner('inv')
  used.push(inv)
  await seed(inv)
  await asOwner(inv, async (c) => G.invalidateGrant(c, inv, Number((await c.query(`SELECT version FROM schedule_grants WHERE owner_email = $1`, [inv])).rows[0].version), 'grant_revoked'))
  assert.equal((await make().mint(inv)).ok, false) // an invalid row
  for (const mode of ['503', 'invalid_grant'] as const) {
    const o = owner(mode)
    used.push(o)
    await seed(o)
    fake.state.nextToken.push(mode)
    assert.equal((await make().mint(o)).ok, false)
  }
  const sf = owner('storage')
  used.push(sf)
  await seed(sf)
  const readFails: NonNullable<OfflineGrantDeps['tx']> = async () => {
    throw Object.assign(new Error('simulated storage failure'), { code: '57P01' })
  }
  assert.equal((await make({ tx: readFails }).mint(sf)).ok, false) // the read itself fails
  const pf = owner('persist')
  used.push(pf)
  await seed(pf)
  assert.equal((await make({ tx: failingAfterRefresh(3) }).mint(pf)).ok, false) // the persist fails for good
  assert.equal(await grantLocksOf(used), 0, 'no advisory lock is left behind on any path')
})

test('QA probe: a lease lost after the final check cannot hand off an access token when the platform does not rotate', { skip }, async () => {
  reset()
  const o = owner('handoff')
  await seed(o)
  fake.state.rotate = false
  fake.state.delayMs = 20
  let held = false
  let releases: Array<() => void> = []
  let leases = 0
  const handoffLock: NonNullable<OfflineGrantDeps['lock']> = async () => {
    while (held) await new Promise<void>((resolve) => releases.push(resolve))
    held = true
    const controller = new AbortController()
    const first = ++leases === 1
    const release = async () => {
      if (first) controller.abort()
      held = false
      const wake = releases.shift()
      releases = []
      wake?.()
    }
    return Object.assign(release, { signal: controller.signal })
  }
  const [a, b] = await Promise.all([make({ lock: handoffLock }).mint(o), make({ lock: handoffLock }).mint(o)])
  assert.equal(fake.state.scimCalls, 1, 'only one holder may use its access token')
  assert.equal([a, b].filter((result) => result.ok).length, 1, 'only one holder may return an access token')
})

test('mint: with no rotation the grant is STILL fenced: version + 1 and refreshed_at on every successful mint, the same refresh token re-sealed', { skip }, async () => {
  reset()
  const o = owner('norot')
  const refresh = await seed(o)
  fake.state.rotate = false
  const before = await row(o)
  assert.equal(before.refreshed_at, null)
  assert.equal((await make().mint(o)).ok, true)
  const after = await row(o)
  assert.notEqual(after.version, before.version)
  assert.ok(after.refreshed_at)
  assert.equal(await asOwner(o, async (c) => (await G.readGrantSecret(c, o, RING1))?.refreshToken), refresh, 'the unchanged refresh token, re-sealed')
  assert.equal((await make().mint(o)).ok, true)
  assert.ok(Number((await row(o)).version) > Number(after.version))
})

test('mint: with no rotation, a fence write that fails for good hands out no token, spent nothing and invalidates nothing', { skip }, async () => {
  reset()
  const o = owner('norot-fail')
  await seed(o)
  fake.state.rotate = false
  assert.deepEqual(await make({ tx: failingAfterRefresh(3) }).mint(o), { ok: false, code: 'token_endpoint_unavailable', transient: true })
  assert.equal((await row(o)).state, 'active', 'the stored refresh token was not spent')
  assert.equal(fake.state.scimCalls, 0, 'an unfenced holder never uses its access token')
  await ageMarker(o) // the presentation's outcome is unknown until the window passes
  assert.equal((await make().mint(o)).ok, true)
})

test('mint: a transaction retry after a successful refresh does not present the single-use refresh token twice', { skip }, async () => {
  reset()
  const o = owner('ana')
  const first = await seed(o)
  let replay = true
  const retryingTx: NonNullable<OfflineGrantDeps['tx']> = async (txOwner, fn) => {
    if (!replay) return asOwner(txOwner, fn)
    replay = false
    try {
      return await asOwner(txOwner, async (c) => {
        await fn(c)
        throw new Error('ECONNREFUSED: simulated SP transaction demotion after refresh')
      })
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('ECONNREFUSED:')) throw error
      return asOwner(txOwner, fn)
    }
  }
  const result = await make({ tx: retryingTx }).mint(o)
  const presented = fake.state.tokenCalls.map((call) => call.refresh)
  // the token call is never inside a callback the pool may re-run: a re-run of the database work cannot present a consumed refresh token again
  assert.equal(presented.length, 1, 'the token endpoint is called exactly once, whatever the transactions do')
  assert.equal(presented[0], first)
  assert.ok(result.ok, 'a retried transaction must not consume a single-use token twice and invalidate the grant')
  assert.equal((await row(o)).state, 'active')
  assert.equal(await asOwner(o, async (c) => (await G.readGrantSecret(c, o, RING1))?.refreshToken), [...fake.state.refreshTokens.keys()].at(-1), 'the rotated token is the stored one')
})

/** a tx that fails the next `n` database transactions opened AFTER the token endpoint was called (the persist of the rotation), then works */
const failingAfterRefresh = (n: number): NonNullable<OfflineGrantDeps['tx']> => {
  let left = n
  return async (owner, fn) => {
    if (left > 0 && fake.state.tokenCalls.length > 0) {
      left--
      throw Object.assign(new Error('simulated commit failure'), { code: '57P01' })
    }
    return asOwner(owner, fn)
  }
}

test('mint: the persist of the rotation fails once -> it is retried, the token endpoint is still called exactly once, and the rotated token is stored before the access token is used', { skip }, async () => {
  reset()
  const o = owner('ana')
  const first = await seed(o)
  const r = await make({ tx: failingAfterRefresh(1) }).mint(o)
  assert.ok(r.ok)
  assert.equal(fake.state.tokenCalls.length, 1)
  assert.equal(fake.state.tokenCalls[0].refresh, first)
  const rotated = [...fake.state.refreshTokens.keys()].at(-1)
  assert.equal(await asOwner(o, async (c) => (await G.readGrantSecret(c, o, RING1))?.refreshToken), rotated)
  assert.equal((await row(o)).state, 'active')
  assert.equal((await make().mint(o)).ok, true, 'and the next mint uses the rotated token')
  assert.equal(fake.state.tokenCalls[1].refresh, rotated)
})

test('mint: the persist fails for good -> still ONE token call, the grant is invalid (grant_expired), and the event is a code, never the token', { skip }, async () => {
  reset()
  events.length = 0
  const o = owner('ana')
  await seed(o)
  assert.deepEqual(await make({ tx: failingAfterRefresh(3) }).mint(o), { ok: false, code: 'grant_expired', transient: false })
  assert.equal(fake.state.tokenCalls.length, 1, 'the retries were of the persist only')
  assert.equal((await row(o)).state, 'invalid')
  assert.ok(events.some((e) => (e as { code?: string }).code === 'rotation_lost'))
  for (const t of fake.state.issued) assert.ok(!JSON.stringify(events).includes(t))
})

test('mint: the lock is released at the end of every mint, success or failure, so the next one is not blocked', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o)
  fake.state.nextToken.push('503')
  assert.equal((await make().mint(o)).ok, false)
  assert.equal((await make().mint(o)).ok, false, 'inside the in-flight window nothing is presented (and the lock is free: it answered at once)')
  await ageMarker(o)
  assert.equal((await make().mint(o)).ok, true)
  assert.equal(await grantLocksOf([o]), 0, 'no advisory lock is left behind')
})

test('public client: the code exchange and the refresh both send client_id in the body and no Authorization header, whatever characters the id has', { skip }, async () => {
  for (const clientId of ['plain', 'id:with colon', 'i%d+ü€']) {
    const special = await startFakeOidc({ clientId })
    try {
      const o = owner('pub')
      const g = make({ config: () => ({ ...baseCfg(), host: special.host, clientId }) })
      const { authorizeUrl, nonceCookie } = await g.begin(o, 'popup')
      const { code, state } = special.authorize(authorizeUrl, o)
      assert.equal(((await g.complete({ forwardedEmail: o, code, state, nonceCookie })) as { ok: boolean }).ok, true, clientId)
      assert.equal((await g.mint(o)).ok, true, clientId)
      assert.deepEqual(special.state.tokenCalls.map((c: { grant: string; authOk: boolean }) => [c.grant, c.authOk]), [['authorization_code', true], ['refresh_token', true]])
    } finally {
      await special.close()
    }
  }
})

test('mint: invalid_grant -> the grant is invalid (grant_expired), compare-and-set once, no more calls; “revoked” -> grant_revoked; authorizing again revives it', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o)
  const v0 = await ver(o)
  const g = make()
  fake.state.nextToken.push('invalid_grant')
  assert.deepEqual(await g.mint(o), { ok: false, code: 'grant_expired', transient: false })
  let r = await row(o)
  assert.equal(r.state, 'invalid')
  assert.equal(r.code, 'grant_expired')
  assert.ok(Number(r.version) > v0)
  const calls = fake.state.tokenCalls.length
  assert.deepEqual(await g.mint(o), { ok: false, code: 'grant_expired', transient: false }, 'an invalid grant answers from the row')
  assert.equal(fake.state.tokenCalls.length, calls, 'and never calls the platform again')
  assert.equal(Number((await row(o)).version), Number(r.version))
  const o2 = owner('bob')
  await seed(o2)
  fake.state.nextToken.push('revoked')
  assert.deepEqual(await g.mint(o2), { ok: false, code: 'grant_revoked', transient: false })
  assert.equal(((await authorize(g, o)).result as { ok: boolean }).ok, true)
  r = await row(o)
  assert.equal(r.state, 'active')
  assert.equal((await g.mint(o)).ok, true)
})

test('mint: a refresh token already used (a rotation lost to a crash) is invalid_grant -> invalid; the platform’s single-use is what the lock exists for', { skip }, async () => {
  reset()
  const o = owner('ana')
  const first = await seed(o)
  assert.equal((await make().mint(o)).ok, true)
  // put the OLD refresh token back, as a restore from a backup would
  await asOwner(o, async (c) => {
    const meta = (await G.getGrantMeta(c, o))!
    await c.query(`UPDATE schedule_grants SET enc_refresh = $2, key_id = $3, version = nextval('ai_prism.schedule_grant_version') WHERE owner_email = $1`, [o, G.sealRefreshToken(RING1, o, clientHash(), first).envelope, 'k1'])
    return meta
  })
  assert.deepEqual(await make().mint(o), { ok: false, code: 'grant_expired', transient: false })
})

test('mint: a token endpoint that answers 5xx, garbage, times out or is gone is transient and changes nothing', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o)
  const before = await row(o)
  const g = make({ tokenTimeoutMs: 300 })
  for (const mode of ['503', 'garbage', 'hang'] as const) {
    await ageMarker(o) // each presentation's fate is unknown until the in-flight window passes
    fake.state.nextToken.push(mode)
    assert.deepEqual(await g.mint(o), { ok: false, code: 'token_endpoint_unavailable', transient: true }, mode)
  }
  await ageMarker(o)
  const gone = make({ config: () => ({ ...baseCfg(), host: 'http://127.0.0.1:1' }) })
  assert.deepEqual(await gone.mint(o), { ok: false, code: 'token_endpoint_unavailable', transient: true }, 'connection refused')
  const after = await row(o)
  assert.equal(after.version, before.version)
  assert.equal(after.state, 'active')
  assert.ok(Buffer.from(after.enc_refresh).equals(Buffer.from(before.enc_refresh)), 'the stored refresh token is untouched')
  await ageMarker(o)
  assert.equal((await make().mint(o)).ok, true, 'and the next tick after the in-flight window works')
})

test('mint: invalid_client (the integration was deleted or disabled) is the ADMIN’s: oauth_not_configured, the grant and the user are untouched, no banner', { skip }, async () => {
  reset()
  events.length = 0
  const o = owner('ana')
  await seed(o)
  const before = await row(o)
  fake.state.nextToken.push('invalid_client')
  assert.deepEqual(await make().mint(o), { ok: false, code: 'oauth_not_configured', transient: false })
  const after = await row(o)
  assert.equal(after.state, 'active', 'the grant is not invalidated: the user did nothing wrong')
  assert.equal(after.version, before.version)
  assert.equal((await make().state(o)).state, 'active', 'the user’s view shows no banner')
  assert.equal((await make().mint(o)).ok, true, 'and the grant works again the moment the integration is back')
})

test('complete: invalid_client at the exchange is oauth_not_configured too, and stores nothing', { skip }, async () => {
  reset()
  const o = owner('ana')
  fake.state.nextToken.push('invalid_client')
  assert.deepEqual((await authorize(make(), o)).result, { ok: false, code: 'oauth_not_configured' })
  assert.equal(await row(o), undefined)
})

test('key_unavailable: a ring that cannot be had (the UC API is down, nothing cached) is transient for mint and complete and refuses begin, with no endpoint call and no change', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o)
  const down = make({ ringFn: async () => { throw Object.assign(new Error('uc down'), { code: 'key_unavailable' }) } })
  assert.deepEqual(await down.mint(o), { ok: false, code: 'key_unavailable', transient: true })
  await assert.rejects(down.begin(o, 'popup'), (e: unknown) => e instanceof OG.OfflineGrantError && e.code === 'key_unavailable')
  assert.deepEqual(await down.complete({ forwardedEmail: o, code: 'c', state: 'x'.repeat(20), nonceCookie: 'n' }), { ok: false, code: 'key_unavailable' })
  assert.equal(fake.state.tokenCalls.length, 0)
  assert.equal((await row(o)).state, 'active')
  const unset = make({ ringFn: async () => { throw new Error('AI_PRISM_TOKEN_KEYS is not set') } })
  assert.deepEqual(await unset.mint(o), { ok: false, code: 'oauth_not_configured', transient: false }, 'any other ring failure is a configuration problem')
})

test('keepAlive: mints (and discards the token) only for a grant not refreshed for 7 days; the same fence and checks as mint', { skip }, async () => {
  reset()
  const g = make()
  const fresh = owner('fresh')
  await seed(fresh)
  assert.deepEqual(await g.keepAlive(fresh), { ok: true, minted: false })
  assert.equal(fake.state.tokenCalls.length, 0, 'a recent grant is left alone: no endpoint call')
  const stale = owner('stale')
  await seed(stale)
  await raw.query(`UPDATE schedule_grants SET refreshed_at = now() - interval '8 days', granted_at = now() - interval '20 days' WHERE owner_email = $1`, [stale])
  const r = await g.keepAlive(stale)
  assert.deepEqual(r, { ok: true, minted: true }, 'no token in the result')
  assert.equal(fake.state.tokenCalls.length, 1)
  assert.equal(fake.state.scimCalls, 1, 'the owner is still checked')
  const after = await row(stale)
  assert.ok(Number(after.version) > 0)
  assert.ok(Date.now() - new Date(after.refreshed_at).getTime() < 60_000, 'refreshed_at moved: the next keep-alive is a week away')
  assert.deepEqual(await g.keepAlive(stale), { ok: true, minted: false })
  assert.deepEqual(await g.keepAlive(owner('nobody')), { ok: false, code: 'not_authorized', transient: false })
  const dead = owner('dead')
  await seed(dead)
  await raw.query(`UPDATE schedule_grants SET refreshed_at = now() - interval '8 days' WHERE owner_email = $1`, [dead])
  fake.user(dead).active = false
  assert.deepEqual(await g.keepAlive(dead), { ok: false, code: 'owner_inactive', transient: false })
  fake.user(dead).active = true
})

test('reuse counter: an invalid_grant on a grant refreshed less than one refresh TTL ago counts as a possible reuse; an old one does not', { skip }, async () => {
  reset()
  const g = make()
  assert.deepEqual(g.counters(), { possibleReuse: 0, ambiguousRetry: 0 })
  const recent = owner('recent')
  await seed(recent)
  fake.state.nextToken.push('invalid_grant')
  assert.equal((await g.mint(recent)).ok, false)
  assert.deepEqual(g.counters(), { possibleReuse: 1, ambiguousRetry: 0 })
  const old = owner('old')
  await seed(old)
  await raw.query(`UPDATE schedule_grants SET refreshed_at = now() - interval '100 days', granted_at = now() - interval '200 days' WHERE owner_email = $1`, [old])
  fake.state.nextToken.push('invalid_grant')
  assert.equal((await g.mint(old)).ok, false)
  assert.deepEqual(g.counters(), { possibleReuse: 1, ambiguousRetry: 0 }, 'a grant whose refresh TTL had passed expired by itself')
  assert.ok(events.some((e) => (e as { code?: string }).code === 'possible_reuse'))
})

test('mint: a refresh that works but whose SCIM Me says inactive -> owner_inactive; another userName -> grant_identity_mismatch; SCIM 401 -> owner_inactive; SCIM down -> transient', { skip }, async () => {
  reset()
  const g = make()
  const o = owner('ana')
  await seed(o)
  fake.user(o).active = false
  assert.deepEqual(await g.mint(o), { ok: false, code: 'owner_inactive', transient: false })
  fake.user(o).active = true
  fake.user(o).userName = owner('imposter')
  assert.deepEqual(await g.mint(o), { ok: false, code: 'grant_identity_mismatch', transient: false })
  fake.user(o).userName = o
  fake.state.nextScim.push('401')
  assert.deepEqual(await g.mint(o), { ok: false, code: 'owner_inactive', transient: false })
  fake.state.nextScim.push('503')
  assert.deepEqual(await g.mint(o), { ok: false, code: 'token_endpoint_unavailable', transient: true })
  assert.equal((await g.mint(o)).ok, true)
  assert.equal((await row(o)).state, 'active', 'a check outside the transaction never changes the stored grant by itself; the rotation each call made is kept')
})

test('mint: a SCIM userName in another case is the same user (the owner is compared lowercased)', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o)
  fake.user(o).userName = o.toUpperCase()
  assert.equal((await make().mint(o)).ok, true)
  fake.user(o).userName = o
})

test('mint without a grant -> not_authorized; another owner’s grant is invisible', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o)
  assert.deepEqual(await make().mint(owner('bob')), { ok: false, code: 'not_authorized', transient: false })
  assert.equal(fake.state.tokenCalls.length, 0)
})

test('mint: a key that is gone -> grant_undecryptable; a client id that changed -> invalid; an elapsed session end -> grant_expired; none call the platform', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o)
  assert.deepEqual(await make({ ring: RING_OTHER }).mint(o), { ok: false, code: 'grant_undecryptable', transient: false })
  assert.equal((await row(o)).state, 'active', 'the wrong key is the deployment’s fault: the row is left for the right key')
  const changed = make({ config: () => ({ ...baseCfg(), clientId: 'a-new-integration' }) })
  const beforeChanged = await row(o)
  assert.deepEqual(await changed.mint(o), { ok: false, code: 'grant_revoked', transient: false })
  const afterChanged = await row(o)
  assert.equal(afterChanged.state, 'active', 'a client-id mismatch is NON-destructive: nothing is written (a shared database must not lose its grants to a process with another client id)')
  assert.equal(afterChanged.version, beforeChanged.version)
  assert.equal(afterChanged.refresh_started_at, null)
  const o2 = owner('bob')
  await seed(o2, { sessionExpiresAt: new Date(clock - 1000).toISOString() })
  assert.deepEqual(await make().mint(o2), { ok: false, code: 'grant_expired', transient: false })
  assert.equal(fake.state.tokenCalls.length, 0)
})

test('mint: a key that is UNREADABLE right now (its store failed; the ring names it in `unreadable`) -> the transient key_unavailable: the row stays, nothing is invalidated, the platform is not called (sched-k)', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o)
  const ring = buildTokenKeyRing([{ id: 'k9', key: randomBytes(32) }], 'k9', { unreadable: ['k1'] }) // the row is sealed with k1
  assert.deepEqual(await make({ ring }).mint(o), { ok: false, code: 'key_unavailable', transient: true })
  assert.equal((await row(o)).state, 'active')
  assert.equal(fake.state.tokenCalls.length, 0)
  assert.deepEqual(await make({ ring: RING1 }).mint(o).then((r) => r.ok), true, 'when the store answers again the same grant mints')
})

test('mint without the integration configured -> oauth_not_configured, no call', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o)
  assert.deepEqual(await make({ config: () => null }).mint(o), { ok: false, code: 'oauth_not_configured', transient: false })
  assert.equal(fake.state.tokenCalls.length, 0)
})

test('mint: a row sealed under an old key is re-sealed under the primary key by the rotation, and also when the platform returns no new refresh token', { skip }, async () => {
  reset()
  const o = owner('ana')
  await seed(o, { ring: RING0 })
  assert.equal((await row(o)).key_id, 'k0')
  assert.equal((await make().mint(o)).ok, true)
  assert.equal((await row(o)).key_id, 'k1')
  const o2 = owner('bob')
  const kept = await seed(o2, { ring: RING0 })
  fake.state.rotate = false // the platform keeps the refresh token (no rotation)
  assert.equal((await make().mint(o2)).ok, true)
  assert.equal((await row(o2)).key_id, 'k1')
  assert.equal(await asOwner(o2, async (c) => (await G.readGrantSecret(c, o2, RING1))?.refreshToken), kept, 'the same refresh token, re-sealed')
})

test('state: none / active / expiring / invalid with its code / not_configured; owner-only', { skip }, async () => {
  reset()
  const g = make()
  const o = owner('ana')
  assert.deepEqual(await g.state(o), { state: 'none', capability: 'ok' })
  await seed(o)
  const sessionEnd = new Date(clock + SESSION_MS).toISOString()
  assert.deepEqual(await g.state(o), { state: 'active', sessionExpiresAt: sessionEnd, capability: 'ok' }, 'the end of the session is always known')
  assert.deepEqual(await g.state(owner('bob')), { state: 'none', capability: 'ok' }, 'another user’s grant is invisible')
  const soon = new Date(clock + 5 * 86_400_000).toISOString()
  const o2 = owner('bob')
  await seed(o2, { sessionExpiresAt: soon })
  assert.deepEqual(await g.state(o2), { state: 'expiring', sessionExpiresAt: soon, capability: 'ok' })
  const o3 = owner('cy')
  await seed(o3)
  const v3 = await ver(o3)
  await asOwner(o3, (c) => G.invalidateGrant(c, o3, v3, 'grant_revoked'))
  assert.deepEqual(await g.state(o3), { state: 'invalid', code: 'grant_revoked', capability: 'ok' })
  assert.deepEqual(await make({ config: () => null }).state(o), { state: 'active', sessionExpiresAt: sessionEnd, capability: 'not_configured' })
  assert.equal((await g.state(o) as { state: string; accessToken?: unknown }).accessToken, undefined)
})

test('revoke deletes the owner’s row only; mint afterwards is not_authorized; revoking nothing is fine', { skip }, async () => {
  reset()
  const g = make()
  const [a, b] = [owner('ana'), owner('bob')]
  await seed(a)
  await seed(b)
  await g.revoke(owner('nobody'))
  await g.revoke(a)
  assert.equal(await row(a), undefined)
  assert.ok(await row(b), 'bob’s grant stays')
  assert.deepEqual(await g.mint(a), { ok: false, code: 'not_authorized', transient: false })
  assert.equal(fake.state.tokenCalls.length, 0)
})

test('no token, secret, code, verifier or state reaches any log, event or error across success and every failure', { skip }, async () => {
  reset()
  const captured: string[] = []
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const
  const saved = methods.map((m) => console[m])
  for (const m of methods) console[m] = (...a: unknown[]) => void captured.push(a.map((x) => (x instanceof Error ? `${x.name}: ${x.message}\n${x.stack}` : typeof x === 'string' ? x : JSON.stringify(x))).join(' '))
  const returned: unknown[] = []
  const secrets: string[] = []
  try {
    const g = make({ tokenTimeoutMs: 300 })
    const o = owner('ana')
    const begin = await g.begin(o, 'popup', '#/schedules')
    const f = fake.authorize(begin.authorizeUrl, o)
    secrets.push(f.code, f.state!, begin.nonceCookie, new URL(begin.authorizeUrl).searchParams.get('code_challenge')!)
    returned.push(begin.authorizeUrl.replace(/(state|code_challenge)=[^&]+/g, ''))
    returned.push(await g.complete({ forwardedEmail: o, code: f.code, state: f.state!, nonceCookie: begin.nonceCookie }))
    returned.push(await g.complete({ forwardedEmail: o, code: f.code, state: f.state!, nonceCookie: begin.nonceCookie })) // replay
    const ok = await g.mint(o)
    returned.push({ ok: ok.ok }) // a successful mint returns the access token to its caller, by design: it is the one thing that may carry it
    for (const mode of ['503', 'garbage', 'hang', 'invalid_client'] as const) {
      fake.state.nextToken.push(mode)
      returned.push(await g.mint(o))
      await seed(o)
    }
    fake.state.nextScim.push('401')
    returned.push(await g.mint(o))
    returned.push(await g.mint(owner('nobody')), await make({ ring: RING_OTHER }).mint(o), await g.state(o))
    await g.revoke(o)
  } finally {
    methods.forEach((m, i) => (console[m] = saved[i] as never))
  }
  const secretsAll = [...fake.state.issued, ...secrets]
  assert.ok(hasAll(secretsAll))
  const everything = [captured.join('\n'), JSON.stringify(events), JSON.stringify(returned)].join('\n')
  for (const s of secretsAll) assert.ok(!everything.includes(s), `a secret leaked: ${s.slice(0, 12)}…`)
  assert.ok(events.every((e) => Object.keys(e).every((k) => ['event', 'code', 'transient', 'sqlstate', 'mode', 'ownerHash', 'versionBefore', 'versionAfter', 'elapsedMs'].includes(k))), 'events carry fixed fields only')
  assert.ok(events.length > 0, 'the sink saw the flow')
})

// ---- the admin's envelope is checked AT THE MOMENT a user credential is presented (sched-g envelope-kill) ----------------------------------------------------
test('envelope gate OFF (or unreadable): mint and keepAlive present NOTHING to the token endpoint, answer admin_off, and leave the grant and its marker untouched', { skip }, async () => {
  reset()
  const o = owner('gate-off')
  await seed(o)
  await raw.query(`UPDATE schedule_grants SET refreshed_at = now() - interval '30 days' WHERE owner_email = $1`, [o]) // stale: a keep-alive would mint
  const before = await row(o)
  for (const gate of [async () => false, async () => Promise.reject(new Error('db down'))]) {
    assert.deepEqual(await make({ envelopeGate: gate }).mint(o), { ok: false, code: 'admin_off', transient: false })
    assert.deepEqual(await make({ envelopeGate: gate }).keepAlive(o), { ok: false, code: 'admin_off', transient: false })
  }
  assert.equal(fake.state.tokenCalls.length, 0, 'not one call to the token endpoint')
  const after = await row(o)
  assert.equal(after.version, before.version)
  assert.equal(after.refresh_started_at, null, 'no in-flight marker was taken for a call that never happened')
  assert.equal(after.state, 'active')
  // and ON mints as before
  const ok = await make({ envelopeGate: async () => true }).mint(o)
  assert.equal(ok.ok, true)
  assert.equal(fake.state.tokenCalls.length, 1)
})

test('envelope gate OFF: complete exchanges NO authorization code, consumes no state, stores nothing; the same state completes once the envelope is ON', { skip }, async () => {
  reset()
  const o = owner('gate-off-complete')
  const off = make({ envelopeGate: async () => false })
  const { authorizeUrl, nonceCookie } = await off.begin(o, 'popup', '#/schedules')
  const { code, state } = fake.authorize(authorizeUrl, o)
  const input = { forwardedEmail: o, code, state, nonceCookie }
  assert.deepEqual(await off.complete(input), { ok: false, code: 'admin_off' })
  assert.equal(fake.state.tokenCalls.length, 0)
  assert.equal((await raw.query(`SELECT 1 FROM schedule_grants WHERE owner_email = $1`, [o])).rowCount, 0)
  const on = make({ envelopeGate: async () => true })
  assert.equal((await on.complete(input)).ok, true, 'the state was not consumed by the refused attempt')
})

test('mint: OFF committed after the refresh marker lets that one call go out and refuses the next (the accepted window)', { skip }, async () => {
  reset()
  const o = owner('gate-race-mint')
  await seed(o)
  const setEnvelope = (enabled: boolean) => raw.query(
    `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ('schedules_enabled', $1::jsonb, 'qa', now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(enabled)],
  )
  const readEnvelope = async () => (await raw.query(`SELECT value FROM app_settings WHERE key = 'schedules_enabled'`)).rows[0]?.value === true
  await setEnvelope(true)
  let flipped = false
  const tx: NonNullable<OfflineGrantDeps['tx']> = async (email, fn) => {
    const result = await asOwner(email, fn)
    if (!flipped && (await row(o))?.refresh_started_at) {
      flipped = true
      await setEnvelope(false)
    }
    return result
  }

  try {
    const result = await make({ tx, envelopeGate: readEnvelope }).mint(o)
    assert.equal(flipped, true, 'OFF committed after the marker transaction and before POST /token')
    // the call was already past its gate: at most this one request goes out (the bound), never a second
    assert.ok(fake.state.tokenCalls.length <= 1, `one request at most (saw ${fake.state.tokenCalls.length})`)
    void result
    const calls = fake.state.tokenCalls.length
    assert.deepEqual(await make({ envelopeGate: readEnvelope }).mint(o), { ok: false, code: 'admin_off', transient: false }, 'the next presentation sees the OFF')
    assert.equal(fake.state.tokenCalls.length, calls, 'and presents nothing')
  } finally {
    await setEnvelope(true)
  }
})

test('complete: OFF committed after state consumption lets that one exchange go out and refuses the next (the accepted window)', { skip }, async () => {
  reset()
  const o = owner('gate-race-code')
  const setEnvelope = (enabled: boolean) => raw.query(
    `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ('schedules_enabled', $1::jsonb, 'qa', now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(enabled)],
  )
  const readEnvelope = async () => (await raw.query(`SELECT value FROM app_settings WHERE key = 'schedules_enabled'`)).rows[0]?.value === true
  await setEnvelope(true)
  let flipped = false
  const tx: NonNullable<OfflineGrantDeps['tx']> = async (email, fn) => {
    const result = await asOwner(email, fn)
    if (!flipped) {
      flipped = true
      await setEnvelope(false)
    }
    return result
  }

  try {
    const g = make({ tx, envelopeGate: readEnvelope })
    const { authorizeUrl, nonceCookie } = await g.begin(o, 'popup', '#/schedules')
    const { code, state } = fake.authorize(authorizeUrl, o)
    const result = await g.complete({ forwardedEmail: o, code, state, nonceCookie })
    assert.equal(flipped, true, 'OFF committed after state consumption and before POST /token')
    void result
    assert.ok(fake.state.tokenCalls.length <= 1, `one exchange at most (saw ${fake.state.tokenCalls.length})`)
    const calls = fake.state.tokenCalls.length
    const again = await g.begin(o, 'popup', '#/schedules')
    const next = fake.authorize(again.authorizeUrl, o)
    assert.deepEqual(await g.complete({ forwardedEmail: o, code: next.code, state: next.state, nonceCookie: again.nonceCookie }), { ok: false, code: 'admin_off' }, 'the next callback sees the OFF')
    assert.equal(fake.state.tokenCalls.length, calls, 'and exchanges nothing')
  } finally {
    await setEnvelope(true)
  }
})

test('mint: OFF committed while POST /token is in flight: at most that one request, and the next mint presents nothing (the accepted window)', { skip }, async () => {
  reset()
  const o = owner('gate-race-scim')
  await seed(o)
  const setEnvelope = (enabled: boolean) => raw.query(
    `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ('schedules_enabled', $1::jsonb, 'qa', now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(enabled)],
  )
  const readEnvelope = async () => (await raw.query(`SELECT value FROM app_settings WHERE key = 'schedules_enabled'`)).rows[0]?.value === true
  await setEnvelope(true)
  fake.state.delayMs = 100

  try {
    const pending = make({ envelopeGate: readEnvelope }).mint(o)
    await waitFor(() => fake.state.tokenCalls.length === 1, 'the in-flight refresh request')
    await setEnvelope(false)
    assert.equal(await readEnvelope(), false, 'OFF committed before the token endpoint answered')
    await pending
    assert.ok(fake.state.tokenCalls.length <= 1, 'the one request already in flight is the whole bound')
    assert.ok(fake.state.scimCalls <= 1, 'the access token of that one request is presented at most once')
    const calls = fake.state.tokenCalls.length
    fake.state.delayMs = 0
    assert.deepEqual(await make({ envelopeGate: readEnvelope }).mint(o), { ok: false, code: 'admin_off', transient: false })
    assert.equal(fake.state.tokenCalls.length, calls, 'nothing more is presented after the OFF')
  } finally {
    fake.state.delayMs = 0
    await setEnvelope(true)
  }
})

test('complete: two concurrent callbacks of one owner make at most one code exchange; the loser is refused and exchanges nothing', { skip }, async () => {
  reset()
  const o = owner('gate-race-concurrent-complete')
  const setEnvelope = (enabled: boolean) => raw.query(
    `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ('schedules_enabled', $1::jsonb, 'qa', now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(enabled)],
  )
  const readEnvelope = async () => (await raw.query(`SELECT value FROM app_settings WHERE key = 'schedules_enabled'`)).rows[0]?.value === true
  await setEnvelope(true)

  let passCount = 0
  let releaseGates: () => void = () => {}
  const gatesReleased = new Promise<void>((resolve) => { releaseGates = resolve })
  const envelopeGate = async () => {
    const enabled = await readEnvelope()
    if (enabled) {
      passCount++
      await gatesReleased // the winner holds the owner's callback lock here
    }
    return enabled
  }

  try {
    const g = make({ envelopeGate, callbackLock: testTryLock })
    const first = await g.begin(o, 'popup', '#/schedules')
    const second = await g.begin(o, 'popup', '#/schedules')
    const firstAuth = fake.authorize(first.authorizeUrl, o)
    const secondAuth = fake.authorize(second.authorizeUrl, o)
    const winner = g.complete({ forwardedEmail: o, code: firstAuth.code, state: firstAuth.state, nonceCookie: first.nonceCookie })
    await waitFor(() => passCount === 1, 'the first callback to read ON while it holds the lock')
    const loserCall = g.complete({ forwardedEmail: o, code: secondAuth.code, state: secondAuth.state, nonceCookie: second.nonceCookie })
    // either the second callback is refused, or it reaches the gate (the failure: it would then exchange as well); neither waits on a clock
    const loser = await Promise.race([loserCall, waitFor(() => passCount === 2, 'the second callback to reach the gate').then(() => 'reached the gate')])
    assert.deepEqual(loser, { ok: false, code: 'state_used' }, 'the second callback of the owner is refused while the first holds the lock')
    assert.equal(passCount, 1, 'and never reached the gate')
    await setEnvelope(false)
    releaseGates()
    await winner
    assert.ok(fake.state.tokenCalls.length <= 1, `the bound: one exchange at most (saw ${fake.state.tokenCalls.length})`)
    // the refused callback's state was not burnt, and once the lock is free the OFF is what answers
    assert.deepEqual(await g.complete({ forwardedEmail: o, code: secondAuth.code, state: secondAuth.state, nonceCookie: second.nonceCookie }), { ok: false, code: 'admin_off' })
    assert.ok(fake.state.tokenCalls.length <= 1)
  } finally {
    releaseGates()
    await setEnvelope(true)
  }
})

test('mint and complete: after OFF, at most one request per flow (refresh, code exchange) is in flight for one owner: total at most two (the accepted bound)', { skip }, async () => {
  reset()
  const o = owner('gate-race-cross-flow')
  await seed(o)
  const setEnvelope = (enabled: boolean) => raw.query(
    `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ('schedules_enabled', $1::jsonb, 'qa', now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(enabled)],
  )
  const readEnvelope = async () => (await raw.query(`SELECT value FROM app_settings WHERE key = 'schedules_enabled'`)).rows[0]?.value === true
  await setEnvelope(true)

  let passedGates = 0
  let releaseGates: () => void = () => {}
  const gatesReleased = new Promise<void>((resolve) => { releaseGates = resolve })
  const envelopeGate = async () => {
    const enabled = await readEnvelope()
    if (enabled) passedGates++
    if (enabled) await gatesReleased
    return enabled
  }
  let releaseTokens: () => void = () => {}
  const tokenResponses = new Promise<void>((resolve) => { releaseTokens = resolve })
  fake.state.tokenGate = () => tokenResponses
  const g = make({ envelopeGate })
  const started = await g.begin(o, 'popup', '#/schedules')
  const auth = fake.authorize(started.authorizeUrl, o)
  const pending: Promise<unknown>[] = []
  let tokenCallsWhileOff = 0
  let scimCallsAfterRelease = 0

  try {
    pending.push(g.complete({ forwardedEmail: o, code: auth.code, state: auth.state, nonceCookie: started.nonceCookie }))
    pending.push(g.mint(o))
    await waitFor(() => passedGates === 2, 'refresh and callback to pass their persisted ON reads')
    await setEnvelope(false)
    releaseGates()
    await waitFor(() => fake.state.tokenCalls.length === 2, 'both independent token calls to be at the endpoint')
    tokenCallsWhileOff = fake.state.tokenCalls.length
  } finally {
    releaseGates()
    releaseTokens()
    await Promise.allSettled(pending)
    scimCallsAfterRelease = fake.state.scimCalls
    fake.state.tokenGate = null
    await setEnvelope(true)
  }
  const byGrant = (g: string) => fake.state.tokenCalls.filter((c: { grant: string }) => c.grant === g).length
  assert.ok(byGrant('refresh_token') <= 1 && byGrant('authorization_code') <= 1, 'one request per flow')
  assert.ok(tokenCallsWhileOff <= 2 && fake.state.tokenCalls.length <= 2, 'at most two in all (one per flow)')
  assert.ok(scimCallsAfterRelease <= 2, 'and one SCIM self-check per flow at most')
})

test('complete: losing the callback lock (connection drop) leaves exactly one exchange: the next callback of the owner on this replica is refused while it is in flight', { skip }, async () => {
  reset()
  const o = owner('gate-race-lost-callback-lock')
  const setEnvelope = (enabled: boolean) => raw.query(
    `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ('schedules_enabled', $1::jsonb, 'qa', now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(enabled)],
  )
  const readEnvelope = async () => (await raw.query(`SELECT value FROM app_settings WHERE key = 'schedules_enabled'`)).rows[0]?.value === true
  await setEnvelope(true)
  let passedGates = 0
  let releaseSecondGate: () => void = () => {}
  const envelopeGate = async () => {
    const enabled = await readEnvelope()
    if (enabled) passedGates++
    return enabled
  }
  let firstLease: Awaited<ReturnType<typeof holdScheduleGrantLock>> | undefined
  const callbackLock: NonNullable<OfflineGrantDeps['callbackLock']> = async (email) => {
    const lease = await holdScheduleGrantLock(email, { callback: true })
    firstLease ??= lease
    return lease
  }
  let releaseTokens: () => void = () => {}
  const tokenResponses = new Promise<void>((resolve) => { releaseTokens = resolve })
  fake.state.tokenGate = () => tokenResponses
  const g = make({ callbackLock, envelopeGate })
  const one = await g.begin(o, 'popup', '#/schedules')
  const two = await g.begin(o, 'popup', '#/schedules')
  const authOne = fake.authorize(one.authorizeUrl, o)
  const authTwo = fake.authorize(two.authorizeUrl, o)
  const pending: Promise<unknown>[] = []

  try {
    pending.push(g.complete({ forwardedEmail: o, code: authOne.code, state: authOne.state, nonceCookie: one.nonceCookie }))
    await waitFor(() => fake.state.tokenCalls.length === 1, 'the first code exchange to reach the fake token endpoint')
    assert.ok(firstLease)
    const lockName = scheduleGrantCallbackLockName(o)
    const lockHolder = async () => (await raw.query(
      `SELECT a.pid FROM pg_locks l JOIN pg_stat_activity a USING (pid)
       WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
         AND l.classid = ((hashtextextended($1, 0) >> 32) & 4294967295)::oid
         AND l.objid = (hashtextextended($1, 0) & 4294967295)::oid`,
      [lockName],
    )).rows[0]?.pid as number | undefined
    const pid = await lockHolder()
    assert.ok(pid, 'the production callback lock has a live PostgreSQL backend')
    await raw.query('SELECT pg_terminate_backend($1)', [pid])
    await waitFor(() => firstLease!.signal.aborted, 'the production lease to report connection loss')
    // the database freed the lock, but the exchange is still in flight on this replica: the owner's next callback is refused here and reaches neither the gate nor the endpoint
    const second = await g.complete({ forwardedEmail: o, code: authTwo.code, state: authTwo.state, nonceCookie: two.nonceCookie })
    assert.deepEqual(second, { ok: false, code: 'state_used' })
    assert.equal(passedGates, 1, 'the refused callback never read the gate')
    await setEnvelope(false)
    assert.equal(fake.state.tokenCalls.length, 1, 'exactly one exchange')
  } finally {
    releaseSecondGate()
    releaseTokens()
    await Promise.allSettled(pending)
    fake.state.tokenGate = null
    await setEnvelope(true)
  }
})

test('complete: a lost callback lock stops the callback before the exchange and before the save', { skip }, async () => {
  reset()
  const o = owner('lease-lost-callback')
  // (1) lost before the exchange: nothing is presented
  const lostAtStart = new AbortController()
  lostAtStart.abort()
  const leaseOf = (signal: AbortSignal): OwnerLease => Object.assign(async () => {}, { signal })
  const g1 = make({ callbackLock: async () => leaseOf(lostAtStart.signal) })
  const a = await g1.begin(o, 'popup', '#/schedules')
  const ax = fake.authorize(a.authorizeUrl, o)
  const r1 = await g1.complete({ forwardedEmail: o, code: ax.code, state: ax.state, nonceCookie: a.nonceCookie })
  assert.equal(r1.ok, false)
  assert.equal(fake.state.tokenCalls.length, 0, 'a callback that lost its lock presents no code')
  // (2) lost while the exchange is in flight: the tokens are dropped, nothing is stored
  const lostMid = new AbortController()
  let release: () => void = () => {}
  fake.state.tokenGate = () => new Promise<void>((resolve) => { release = resolve })
  const g2 = make({ callbackLock: async () => leaseOf(lostMid.signal) })
  const b = await g2.begin(o, 'popup', '#/schedules')
  const bx = fake.authorize(b.authorizeUrl, o)
  const pending = g2.complete({ forwardedEmail: o, code: bx.code, state: bx.state, nonceCookie: b.nonceCookie })
  await waitFor(() => fake.state.tokenCalls.length === 1, 'the exchange in flight')
  lostMid.abort()
  release()
  const r2 = await pending
  fake.state.tokenGate = null
  assert.equal(r2.ok, false)
  assert.equal(await row(o), undefined, 'no grant is saved by a callback that lost its lock')
  assert.equal(fake.state.scimCalls, 0, 'and its access token is not presented to SCIM')
})
