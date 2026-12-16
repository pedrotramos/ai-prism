// schedule_token_keys and the key rotation on a real Postgres as the non-owner app role with FORCE RLS (sched-g-t1, design-schedules-jobs.md §15.15.4; migration 0056).
//
//   RLS     the scheduler identity reads and writes; an admin only reads (the admin card); an owner, another user and no identity see 0 rows and write nothing
//   CHECK   key_id is k<N>, retired_at is never before created_at; the table holds no key material (its columns are the three the design names)
//   LEADER  pg_try_advisory_xact_lock(SCHEDULE_KEY_ROTATION_LOCK_KEY): while one holds it the other is told "not leader"; two replicas race on k1 once
//   FLOW    k1 -> (90 d) k2 -> (97 d) k1 retired: a row re-encrypted under k2 survives, a row still on k1 becomes invalid(grant_expired); the fake UC sees
//           create k2 before delete k1; the rows are reached per owner through the scheduler's read of `schedules` (schedule_grants keeps its one owner policy)
//   DOWN    0056 down drops the table and leaves 0055 and 0054 alone
//
//   PGPORT=<port> node --test server/db/scheduleTokenKeys.rls.test.ts       (skipped without a local Postgres with pgvector)
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

import { randomBytes } from 'node:crypto'
import { createFakeUcSecrets } from '../../tests/helpers/ucSecretsFake.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE ||= '1'
env.LOCAL_PGVECTOR = '1'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
const ADMIN_DB = env.PGDATABASE || 'ai_prism'
const SUPERUSER = env.PGUSER
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const SCRATCH = `stk1_${stamp}`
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
let A: typeof import('./agentScheduler.ts')
let K: typeof import('./scheduleTokenKeys.ts')
let G: typeof import('./scheduleGrants.ts')
let P: typeof import('./pool.ts')
let R: typeof import('../scheduler/keyRotation.ts')
let S: typeof import('../tokenKeyStore.ts')
const quiet = { log() {}, warn() {} }
const b64 = (b: Buffer) => b.toString('base64')
const nolog = { info() {}, warn() {} }

async function setup() {
  const adm = new pg.Client(conn(ADMIN_DB))
  await adm.connect()
  try {
    const hasRole = await adm.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await adm.query(fs.readFileSync(path.join(HERE, '..', '..', 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    await adm.query(`CREATE DATABASE ${SCRATCH}`)
  } finally {
    await adm.end()
  }
  raw = new pg.Client(conn(SCRATCH))
  await raw.connect()
  await raw.query(`CREATE EXTENSION IF NOT EXISTS vector`)
  const { migrateUp } = await import('./migrate.ts')
  const { applyAppGrants } = await import('./grants.ts')
  await migrateUp(raw, { log: quiet })
  await applyAppGrants(raw, { role: APP_ROLE, log: quiet })
  env.PGDATABASE = SCRATCH
  env.PGUSER = APP_ROLE
  A = await import('./agentScheduler.ts')
  K = await import('./scheduleTokenKeys.ts')
  G = await import('./scheduleGrants.ts')
  P = await import('./pool.ts')
  R = await import('../scheduler/keyRotation.ts')
  S = await import('../tokenKeyStore.ts')
}
if (!SKIP) await setup()

after(async () => {
  if (SKIP) return
  await raw?.end().catch(() => {})
  const adm = new pg.Client(conn(ADMIN_DB))
  await adm.connect().catch(() => {})
  await adm.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${SCRATCH}' AND pid <> pg_backend_pid()`).catch(() => {})
  await adm.query(`DROP DATABASE IF EXISTS ${SCRATCH}`).catch(() => {})
  await adm.end().catch(() => {})
})

type Who = { email?: string; admin?: boolean; scheduler?: boolean }
async function asApp<T>(who: Who, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client(conn(SCRATCH, APP_ROLE))
  await c.connect()
  try {
    await c.query('BEGIN')
    await c.query(`SET LOCAL search_path TO ai_prism, public`)
    await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true), set_config('app.scheduler', $3, true)`, [who.email ?? '', who.admin ? 'on' : 'off', who.scheduler ? 'on' : 'off'])
    const r = await fn(c)
    await c.query('COMMIT')
    return r
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    await c.end().catch(() => {})
  }
}
const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows
const count = (who: Who) => asApp(who, async (c) => (await c.query(`SELECT count(*)::int AS n FROM schedule_token_keys`)).rows[0].n as number)
const denied = (p: Promise<unknown>) => assert.rejects(p, /row-level security|permission denied|violates|schedule_token_keys/i)
const clean = async () => {
  await q(`DELETE FROM schedule_token_keys`)
  await q(`DELETE FROM schedule_grants`)
  await q(`DELETE FROM schedules`)
}
const MIN = 60_000
const FAR = '2099-01-01T00:00:00Z' // a grant's absolute session end (migration 0055: NOT NULL)
const DAY = 24 * 60 * MIN
const T0 = new Date('2027-01-01T00:00:00Z')
function clock() {
  let t = T0.getTime()
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) }
}
let seq = 0
const owner = (tag: string) => `${tag}-${stamp}-${++seq}@test.invalid`
const name = (id: string) => `schedules_token_key_${id}`

test('schedule_token_keys has ENABLE + FORCE RLS, is owned by the table owner, has exactly the three columns of the design and four policies (scheduler all, admin read, two definer-only for the fence)', { skip }, async () => {
  const r = await q(
    `SELECT c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) AS owner, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
            (SELECT array_agg(attname::text ORDER BY attnum) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS cols
       FROM pg_class c WHERE c.relnamespace = 'ai_prism'::regnamespace AND c.relname = 'schedule_token_keys'`
  )
  assert.equal(r.length, 1)
  assert.equal(r[0].relrowsecurity, true)
  assert.equal(r[0].relforcerowsecurity, true)
  assert.notEqual(r[0].owner, APP_ROLE)
  assert.equal(r[0].policies, 4, 'scheduler all + admin read + aistk_definer_read + aistk_definer_lock (a SELECT ... FOR SHARE needs the UPDATE policy too)')
  assert.deepEqual(r[0].cols, ['key_id', 'created_at', 'retired_at'], 'no key material in the table')
})

test('schedule_grants has its owner policy and ONE more: a read that only a definer function inside the scheduler identity passes (r2/1); no plain statement of anyone sees a row', { skip }, async () => {
  const r = await q(`SELECT polname, polcmd FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE c.relname = 'schedule_grants' ORDER BY polname`)
  assert.deepEqual(r.map((x) => [x.polname, x.polcmd]), [['aisg_definer_sched', 'r'], ['aisg_owner', '*']])
  await clean()
  const ana = owner('ana')
  await q(`INSERT INTO schedule_grants (owner_email, client_id_hash, key_id, enc_refresh, scopes, subject_hash, state, granted_at, session_expires_at) VALUES ($1, $2, 'k1', $3, '{sql}', $2, 'active', now(), now() + interval '365 days')`, [ana, 'c'.repeat(64), Buffer.concat([Buffer.from([1]), Buffer.alloc(40, 7)])])
  for (const who of [{ scheduler: true }, { scheduler: true, admin: true }, { email: owner('adm'), admin: true }, { email: owner('bob') }, {}]) {
    assert.equal(await asApp(who, async (c) => (await c.query(`SELECT count(*)::int AS n FROM schedule_grants`)).rows[0].n as number), 0, JSON.stringify(who))
  }
})

test('r2/1 aip_sched_key_carriers: the scheduler identity gets owner e-mails (no ciphertext) for ACTIVE grants of the key, schedules or not; every other caller gets an error, never an empty answer', { skip }, async () => {
  await clean()
  const [ana, bob, cleo, dan] = [owner('ana'), owner('bob'), owner('cleo'), owner('dan')]
  const env = Buffer.concat([Buffer.from([1]), Buffer.alloc(40, 7)])
  const ins = (o: string, key: string, state: string) =>
    q(`INSERT INTO schedule_grants (owner_email, client_id_hash, key_id, enc_refresh, scopes, subject_hash, state, code, granted_at, session_expires_at) VALUES ($1, $2, $3, $4, '{sql}', $2, $5, CASE WHEN $5 = 'invalid' THEN 'grant_revoked' END, now(), now() + interval '365 days')`, [o, 'c'.repeat(64), key, env, state])
  await ins(ana, 'k1', 'active')
  await ins(bob, 'k2', 'active')
  await ins(cleo, 'k1', 'active') // no schedule at all
  await ins(dan, 'k1', 'invalid') // never decrypted: does not hold the key in use
  await q(`INSERT INTO schedules (owner_email, cadence, next_run_at) VALUES ($1, '{"freq":"hourly","minute":0,"tz":"UTC"}'::jsonb, now())`, [ana])
  const rows = await asApp({ scheduler: true }, async (c) => (await c.query(`SELECT * FROM aip_sched_key_carriers('k1')`)).rows)
  assert.deepEqual(rows.map((x) => x.owner_email).sort(), [ana, cleo].sort())
  assert.deepEqual(Object.keys(rows[0]), ['owner_email'], 'an e-mail and nothing else')
  assert.deepEqual((await asApp({ scheduler: true }, async (c) => (await c.query(`SELECT * FROM aip_sched_key_carriers('k9')`)).rows)), [])
  for (const who of [{ email: ana }, { email: owner('adm'), admin: true }, { admin: true }, {}, { scheduler: true, email: ana }]) {
    await assert.rejects(asApp(who, (c) => c.query(`SELECT * FROM aip_sched_key_carriers('k1')`)), /scheduler identity|not allowed|permission/i, JSON.stringify(who))
  }
  await assert.rejects(asApp({ scheduler: true }, (c) => c.query(`SELECT * FROM aip_sched_key_carriers('not a key')`)), /key id|violates|invalid/i)
})

test('r2/1 REPRO: an owner with a grant on k1 and NO schedule keeps k1 alive; at 97 days it is expired first, then k1 is deleted', { skip }, async () => {
  await clean()
  const cleo = owner('cleo')
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now })
  const provider = S.createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now })
  const rot = R.createKeyRotation({ api: fake.api, store: K.createPgKeyRotationStore(), catalog: 'cat', schema: 'sch', now: c.now, log: nolog, onChange: () => provider.invalidate() })
  await rot.tick()
  const ring1 = await provider.ring()
  await P.withTx(cleo, null, (cl) => G.saveGrant(cl, cleo, { refreshToken: 'refresh-cleo', clientIdHash: 'f'.repeat(64), scopes: ['sql'], subject: cleo, sessionExpiresAt: FAR }, ring1))
  c.advance(90 * DAY)
  await rot.tick()
  c.advance(31 * MIN)
  const early = await rot.tick()
  assert.deepEqual(early.retired, [], 'cleo still carries k1, and has no schedule for the rotation to find her by')
  assert.equal(fake.store.has(name('k1')), true)
  assert.equal((await q(`SELECT state FROM schedule_grants WHERE owner_email = $1`, [cleo]))[0].state, 'active')
  c.advance(97 * DAY)
  const late = await rot.tick()
  assert.deepEqual(late.retired, ['k1'])
  assert.equal(late.expiredGrants, 1)
  assert.deepEqual((await q(`SELECT state, code FROM schedule_grants WHERE owner_email = $1`, [cleo]))[0], { state: 'invalid', code: 'grant_expired' })
  assert.equal(fake.store.has(name('k1')), false)
})

test('RLS: the scheduler identity reads and writes; an admin reads only; an owner, another user and no identity see nothing and write nothing', { skip }, async () => {
  await clean()
  await asApp({ scheduler: true }, (c) => c.query(`INSERT INTO schedule_token_keys (key_id, created_at) VALUES ('k1', now())`))
  assert.equal(await count({ scheduler: true }), 1)
  assert.equal(await count({ email: owner('adm'), admin: true }), 1, 'the admin card shows the ring metadata')
  assert.equal(await count({ email: owner('ana') }), 0)
  assert.equal(await count({}), 0)
  assert.equal(await count({ scheduler: true, email: owner('x') }), 0, 'the scheduler flag with a user is just that user')
  assert.equal(await count({ admin: true }), 0, 'an admin flag without a user is nobody')
  const w = (who: Who, sql: string) => asApp(who, (c) => c.query(sql))
  await denied(w({ email: owner('adm'), admin: true }, `INSERT INTO schedule_token_keys (key_id) VALUES ('k2')`))
  await denied(w({ email: owner('ana') }, `INSERT INTO schedule_token_keys (key_id) VALUES ('k2')`))
  await denied(w({}, `INSERT INTO schedule_token_keys (key_id) VALUES ('k2')`))
  for (const who of [{ email: owner('adm'), admin: true }, { email: owner('ana') }, {}]) {
    assert.equal((await w(who, `UPDATE schedule_token_keys SET retired_at = now() WHERE key_id = 'k1'`)).rowCount, 0)
    assert.equal((await w(who, `DELETE FROM schedule_token_keys WHERE key_id = 'k1'`)).rowCount, 0)
  }
  assert.equal((await q(`SELECT count(*)::int AS n FROM schedule_token_keys`))[0].n, 1)
})

test('CHECK: key_id is k<N>; retired_at is not before created_at', { skip }, async () => {
  await clean()
  const ins = (id: string, created = 'now()', retired = 'NULL') => asApp({ scheduler: true }, (c) => c.query(`INSERT INTO schedule_token_keys (key_id, created_at, retired_at) VALUES ($1, ${created}, ${retired})`, [id]))
  for (const id of ['', 'K1', 'k', 'k1234', 'key1', 'k-1', 'k1;drop']) await denied(ins(id))
  await denied(ins('k9', `'2027-01-02T00:00:00Z'`, `'2027-01-01T00:00:00Z'`))
  await ins('k9')
  await assert.rejects(ins('k9'), /duplicate key|unique/i)
})

test('the leader lock: while one replica leads the other is told it does not; afterwards it can', { skip }, async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  let started!: () => void
  const running = new Promise<void>((r) => (started = r))
  const first = A.withKeyRotationLeader(async () => {
    started()
    await gate
    return 'a'
  })
  await running
  assert.equal(await A.withKeyRotationLeader(async () => 'b'), null)
  release()
  assert.equal(await first, 'a')
  assert.equal(await A.withKeyRotationLeader(async () => 'c'), 'c')
})

test('two replicas race on k1 on a real database: one secret, one metadata row, no error', { skip }, async () => {
  await clean()
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now })
  const mk = () => R.createKeyRotation({ api: fake.api, store: K.createPgKeyRotationStore(), catalog: 'cat', schema: 'sch', now: c.now, log: nolog })
  const [a, b] = await Promise.all([mk().tick(), mk().tick()])
  assert.deepEqual([...fake.store.keys()], [name('k1')])
  assert.equal(fake.count('create'), 1)
  assert.equal(a.error ?? b.error, null)
  assert.deepEqual((await q(`SELECT key_id FROM schedule_token_keys`)).map((r) => r.key_id), ['k1'])
})

test('FLOW: k1 -> k2 at 90 days -> k1 retired at 97 days; the re-encrypted row survives, the one still on k1 is invalid(grant_expired); create k2 precedes delete k1', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  const bob = owner('bob')
  const cleo = owner('cleo') // a grant but NO schedule: found through the key it carries (r2/1)
  for (const o of [ana, bob]) await q(`INSERT INTO schedules (owner_email, cadence, next_run_at) VALUES ($1, '{"freq":"hourly","minute":0,"tz":"UTC"}'::jsonb, now())`, [o])
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now })
  const provider = S.createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now })
  const rot = R.createKeyRotation({ api: fake.api, store: K.createPgKeyRotationStore(), catalog: 'cat', schema: 'sch', now: c.now, log: nolog, onChange: () => provider.invalidate() })
  assert.equal((await rot.tick()).created, 'k1')
  const ring1 = await provider.ring()
  const HASH = 'e'.repeat(64)
  const save = (o: string, token: string, ring: Awaited<ReturnType<typeof provider.ring>>) =>
    P.withTx(o, null, (cl) => G.saveGrant(cl, o, { refreshToken: token, clientIdHash: HASH, scopes: ['sql'], subject: o, sessionExpiresAt: FAR }, ring))
  for (const o of [ana, bob, cleo]) await save(o, `refresh-${o}`, ring1)
  assert.deepEqual((await q(`SELECT DISTINCT key_id FROM schedule_grants`)).map((r) => r.key_id), ['k1'])

  c.advance(90 * DAY)
  assert.equal((await rot.tick()).created, 'k2')
  c.advance(31 * MIN) // adopted everywhere
  const ring2 = await provider.ring()
  assert.equal(ring2.primaryId, 'k2')
  // ana's next mint rewrites her rotated refresh token under k2
  await P.withTx(ana, null, async (cl) => {
    const cur = (await G.readGrantSecret(cl, ana, ring2, { forUpdate: true }))!
    assert.equal(cur.needsReencrypt, true)
    assert.ok(await G.rotateRefreshToken(cl, ana, HASH, cur.meta.version, 'rotated-ana', ring2))
  })
  const closing = await rot.tick()
  assert.deepEqual([closing.fenced, closing.retired], [['k1'], []], 'k1 is fenced at once (no seal can use it), and kept in UC while bob and cleo carry it')
  assert.ok((await q(`SELECT retired_at FROM schedule_token_keys WHERE key_id = 'k1'`))[0].retired_at, 'the fence is the retired_at row')

  c.advance(97 * DAY)
  const r = await rot.tick()
  assert.deepEqual(r.retired, ['k1'])
  assert.equal(r.expiredGrants, 2, 'bob, and cleo: a grant with no schedule is found by the key it carries, not by a schedule')
  const rows = Object.fromEntries((await q(`SELECT owner_email, key_id, state, code FROM schedule_grants`)).map((x) => [x.owner_email, x]))
  assert.deepEqual([rows[ana].key_id, rows[ana].state], ['k2', 'active'])
  assert.deepEqual([rows[bob].state, rows[bob].code], ['invalid', 'grant_expired'])
  assert.deepEqual([rows[cleo].state, rows[cleo].code], ['invalid', 'grant_expired'])
  // k2 is 97 days old by now, so the 90-day rotation created k3 in the same tick: the real timeline is k1@0 k2@90 k3@187
  assert.deepEqual([...fake.store.keys()].sort(), [name('k2'), name('k3')])
  const order = fake.calls.filter((x) => x.op === 'create' || x.op === 'remove').map((x) => `${x.op}:${x.name}`)
  assert.deepEqual(order, [`create:${name('k1')}`, `create:${name('k2')}`, `create:${name('k3')}`, `remove:${name('k1')}`])
  const meta = await q(`SELECT key_id, retired_at FROM schedule_token_keys ORDER BY key_id`)
  assert.deepEqual(meta.map((m) => [m.key_id, m.retired_at !== null]), [['k1', true], ['k2', false], ['k3', false]])
  provider.invalidate()
  const after = await provider.ring()
  const opened = await P.withTx(ana, null, (cl) => G.readGrantSecret(cl, ana, after))
  assert.equal(opened?.refreshToken, 'rotated-ana')
  assert.equal(JSON.stringify(await q(`SELECT * FROM schedule_token_keys`)).includes(fake.store.get(name('k2'))!.value), false, 'no key bytes in the table')
})

test('the down migration round-trips: 0056 down drops schedule_token_keys and leaves 0055 and 0054 alone; each file runs twice', { skip }, async () => {
  const { migrateDown, migrateUp } = await import('./migrate.ts')
  const { applyAppGrants } = await import('./grants.ts')
  const has = async (t: string) => (await q(`SELECT 1 FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace AND relname = $1`, [t])).length
  const policies = async () => (await q(`SELECT count(*)::int AS n FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE c.relname = 'schedule_token_keys'`))[0].n
  assert.deepEqual([await has('schedule_token_keys'), await policies()], [1, 4])
  const down = await migrateDown(raw, { log: quiet, to: 55 })
  assert.deepEqual(down.reverted, [56])
  assert.deepEqual([await has('schedule_token_keys'), await has('schedule_grants'), await has('schedules')], [0, 1, 1])
  await migrateUp(raw, { log: quiet })
  await applyAppGrants(raw, { role: APP_ROLE, log: quiet })
  assert.deepEqual([await has('schedule_token_keys'), await policies()], [1, 4])
  const up = fs.readFileSync(path.join(HERE, '..', 'migrations', '0056_schedule_token_keys.up.sql'), 'utf8')
  const dn = fs.readFileSync(path.join(HERE, '..', 'migrations', '0056_schedule_token_keys.down.sql'), 'utf8')
  await raw.query(up)
  await raw.query(up)
  await raw.query(dn)
  await raw.query(dn)
  await raw.query(up)
  assert.deepEqual([await has('schedule_token_keys'), await policies()], [1, 4])
  await applyAppGrants(raw, { role: APP_ROLE, log: quiet })
})

// ---- r4: the database fence ---------------------------------------------------------------------------------------------------------------------------------------

const fenceOf = (who: Who, id: string) => asApp(who, async (c) => (await c.query(`SELECT aip_token_key_fence($1) AS ok`, [id])).rows[0].ok as boolean)
async function keyRows(rows: [string, boolean][]) {
  await clean()
  for (const [id, retired] of rows) await q(`INSERT INTO schedule_token_keys (key_id, created_at, retired_at) VALUES ($1, now() - interval '1 day', CASE WHEN $2 THEN now() END)`, [id, retired])
}

test('r4 aip_token_key_fence: true only for a key whose row exists and is not retired; any identity may ask; a malformed id is an error', { skip }, async () => {
  await keyRows([['k1', false], ['k2', true]])
  for (const who of [{ email: owner('ana') }, { email: owner('adm'), admin: true }, {}, { scheduler: true }]) {
    assert.equal(await fenceOf(who, 'k1'), true, JSON.stringify(who))
    assert.equal(await fenceOf(who, 'k2'), false, 'retired')
    assert.equal(await fenceOf(who, 'k9'), false, 'no row: a key that was never recorded is not live')
  }
  await assert.rejects(fenceOf({}, 'not a key'), /not a key id/)
  const cols = await asApp({ email: owner('ana') }, async (c) => (await c.query(`SELECT * FROM aip_token_key_fence('k1')`)).fields.map((f) => f.name))
  assert.deepEqual(cols, ['aip_token_key_fence'], 'a boolean and nothing else')
})

test('r4 aip_token_keys_live: the ids of the live rows to any identity, and nothing else', { skip }, async () => {
  await keyRows([['k1', true], ['k2', false], ['k3', false]])
  for (const who of [{ email: owner('ana') }, {}, { scheduler: true }, { email: owner('adm'), admin: true }]) {
    const r = await asApp(who, async (c) => (await c.query(`SELECT * FROM aip_token_keys_live() ORDER BY 1`)))
    assert.deepEqual(r.rows.map((x) => x.key_id), ['k2', 'k3'], JSON.stringify(who))
    assert.deepEqual(r.fields.map((f) => f.name), ['key_id'])
  }
  assert.deepEqual([...(await K.liveKeyIds())].sort(), ['k2', 'k3'])
})

test('r4 the fence is a LOCK: a seal holds the key row until it commits, so closing the fence waits for it; after the commit the fence is closed for every later seal', { skip }, async () => {
  await keyRows([['k1', false]])
  const a = new pg.Client(conn(SCRATCH, APP_ROLE))
  await a.connect()
  try {
    await a.query('BEGIN')
    await a.query(`SET LOCAL search_path TO ai_prism, public`)
    await a.query(`SELECT set_config('app.user_email', $1, true)`, [owner('ana')])
    assert.equal((await a.query(`SELECT aip_token_key_fence('k1') AS ok`)).rows[0].ok, true) // the seal is "in flight"
    // a second seal is not blocked by the first (shared lock)
    assert.equal(await fenceOf({ email: owner('bob') }, 'k1'), true)
    // the leader tries to close the fence: it must wait for the seal
    const busy = await K.createPgKeyRotationStore({ lockTimeoutMs: 300 }).lead(async (tx) => {
      const r = await tx.closeFence('k1', new Date())
      assert.equal((await tx.keys()).length, 1, 'the leader transaction survived the busy answer (savepoint)')
      return r
    })
    assert.equal(busy, 'busy')
    assert.equal((await q(`SELECT retired_at FROM schedule_token_keys WHERE key_id = 'k1'`))[0].retired_at, null)
    await a.query('COMMIT')
  } finally {
    await a.end().catch(() => {})
  }
  assert.equal(await K.createPgKeyRotationStore().lead((tx) => tx.closeFence('k1', new Date())), 'closed')
  assert.equal(await fenceOf({ email: owner('ana') }, 'k1'), false)
  assert.equal(await K.createPgKeyRotationStore().lead((tx) => tx.closeFence('k1', new Date())), 'closed', 'closing twice is fine')
})

test('r4 saveGrant under the fence: a ring whose primary was fenced reloads once and writes under the live key; a reload that does not help writes NOTHING', { skip }, async () => {
  await keyRows([['k1', false]])
  const ana = owner('ana')
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now })
  const rot = R.createKeyRotation({ api: fake.api, store: K.createPgKeyRotationStore(), catalog: 'cat', schema: 'sch', now: c.now, log: nolog })
  await q(`DELETE FROM schedule_token_keys`)
  await rot.tick() // k1 secret + row
  const provider = S.createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now, live: K.liveKeyIds })
  const stale = await provider.ring()
  assert.equal(stale.primaryId, 'k1')
  c.advance(90 * DAY)
  await rot.tick() // k2
  await rot.tick() // (nothing: the gate)
  c.advance(31 * MIN)
  assert.deepEqual((await rot.tick()).fenced, ['k1'])
  const g = { refreshToken: 'refresh-fenced', clientIdHash: 'e'.repeat(64), scopes: ['sql'], subject: ana, sessionExpiresAt: FAR }
  // a reload that hands back the same stale ring: nothing is written
  await assert.rejects(P.withTx(ana, null, (cl) => G.saveGrant(cl, ana, g, stale, { reload: async () => stale })), { code: 'key_unavailable' })
  assert.equal((await q(`SELECT count(*)::int AS n FROM schedule_grants WHERE owner_email = $1`, [ana]))[0].n, 0)
  // a real reload: the row is sealed under k2
  await P.withTx(ana, null, (cl) => G.saveGrant(cl, ana, g, stale, { reload: () => provider.ring({ fresh: true }) }))
  assert.equal((await q(`SELECT key_id FROM schedule_grants WHERE owner_email = $1`, [ana]))[0].key_id, 'k2')
  // rotateRefreshToken has the same fence
  const ring2 = await provider.ring({ fresh: true })
  const cur = (await P.withTx(ana, null, (cl) => G.readGrantSecret(cl, ana, ring2)))!
  await assert.rejects(P.withTx(ana, null, (cl) => G.rotateRefreshToken(cl, ana, g.clientIdHash, cur.meta.version, 'rotated', stale, { reload: async () => stale })), { code: 'key_unavailable' })
  assert.equal((await P.withTx(ana, null, (cl) => G.readGrantSecret(cl, ana, ring2)))?.refreshToken, 'refresh-fenced', 'the failed rotation changed nothing')
  assert.ok(await P.withTx(ana, null, (cl) => G.rotateRefreshToken(cl, ana, g.clientIdHash, cur.meta.version, 'rotated', stale, { reload: () => provider.ring({ fresh: true }) })))
  assert.equal((await q(`SELECT key_id FROM schedule_grants WHERE owner_email = $1`, [ana]))[0].key_id, 'k2')
})

test('r4 an unfenced (env) ring writes without any key row', { skip }, async () => {
  await clean()
  const ana = owner('ana')
  const unfenced = (await import('../tokenKeys.ts')).parseTokenKeys(`k1:${b64(randomBytes(32))}`)
  await P.withTx(ana, null, (cl) => G.saveGrant(cl, ana, { refreshToken: 'env-ring', clientIdHash: 'e'.repeat(64), scopes: ['sql'], subject: ana, sessionExpiresAt: FAR }, unfenced))
  assert.equal((await q(`SELECT key_id FROM schedule_grants WHERE owner_email = $1`, [ana]))[0].key_id, 'k1')
})
