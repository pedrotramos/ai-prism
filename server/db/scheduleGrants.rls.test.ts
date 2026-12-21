// schedule_grants on a real Postgres as the non-owner app role with FORCE RLS (sched-g-t1, design-schedules-jobs.md §15.4, §15.6; migration 0055).
//
//   RLS    owner-only: another user and an admin see 0 rows, the scheduler flag alone sees 0 rows, no identity sees 0 rows and cannot write
//   CHECK  the envelope constraints reject plaintext, a wrong format byte, an oversize blob, a bad key id / hash / state / code
//   CRYPTO rotation (k0 -> k1 reads, the next write re-encrypts), compare-and-set on `version`, an envelope copied to another row fails
//   DOWN   0055 down drops the table, up restores it; each file runs twice
//
//   PGPORT=<port> node --test server/db/scheduleGrants.rls.test.ts       (skipped without a local Postgres with pgvector)
import { revertedAbove } from '../../tests/helpers/migrationVersions.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import pg from 'pg'

import { parseTokenKeys } from '../tokenKeys.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// every migration number at or above `from`, newest first: what a `migrateDown({ to: from - 1 })` reverts (derived, so a new migration above never breaks this test)
const REVERTS_FROM = (from: number): number[] => fs.readdirSync(path.join(HERE, '..', 'migrations')).filter((f) => f.endsWith('.up.sql')).map((f) => Number(f.slice(0, 4))).filter((v) => v >= from).sort((a, b) => b - a)
const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
const ADMIN_DB = env.PGDATABASE || 'ai_prism'
const SUPERUSER = env.PGUSER
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const SCRATCH = `sgr1_${stamp}`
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

let raw: pg.Client // the superuser on the scratch database: fixtures and raw checks, past RLS
let G: typeof import('./scheduleGrants.ts')
const quiet = { log() {}, warn() {} }
const b64 = (b: Buffer) => b.toString('base64')
const KEY0 = randomBytes(32)
const KEY1 = randomBytes(32)
const RING0 = parseTokenKeys(`k0:${b64(KEY0)}`)
const RING1 = parseTokenKeys(`k1:${b64(KEY1)},k0:${b64(KEY0)}`)
const HASH = 'c'.repeat(64)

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
  G = await import('./scheduleGrants.ts')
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
const db = (c: pg.Client) => c as unknown as Parameters<typeof G.saveGrant>[0]
const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows
const count = (who: Who) => asApp(who, async (c) => (await c.query(`SELECT count(*)::int AS n FROM schedule_grants`)).rows[0].n as number)
let seq = 0
const owner = (tag: string) => `${tag}-${stamp}-${++seq}@test.invalid`
const REFRESH = ['refresh', 'secret', randomBytes(12).toString('hex')].join('-')
const grant = (over: Record<string, unknown> = {}) => ({ refreshToken: REFRESH, clientIdHash: HASH, scopes: ['sql', 'model-serving'], subject: 'ana@test.invalid', sessionExpiresAt: '2099-01-01T00:00:00Z', ...over })
const denied = (p: Promise<unknown>) => assert.rejects(p, /row-level security|permission denied|violates|schedule_grants/i)

test('schedule_grants has ENABLE + FORCE row-level security, is owned by the table owner and has exactly two policies: the owner’s and a definer-only read (0056, r2/1)', { skip }, async () => {
  const r = await q(
    `SELECT c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) AS owner, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
       FROM pg_class c WHERE c.relnamespace = 'ai_prism'::regnamespace AND c.relname = 'schedule_grants'`
  )
  assert.equal(r.length, 1)
  assert.equal(r[0].relrowsecurity, true)
  assert.equal(r[0].relforcerowsecurity, true)
  assert.notEqual(r[0].owner, APP_ROLE)
  assert.equal(r[0].policies, 2, 'the owner policy, and aisg_definer_sched (a read only a SECURITY DEFINER function under the scheduler identity passes): no admin policy, no plain scheduler policy')
})

test('RLS: the owner reads and writes; another user, an admin, the scheduler flag alone and no identity see 0 rows', { skip }, async () => {
  const ana = owner('ana')
  const bob = owner('bob')
  await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant(), RING1))
  assert.equal(await count({ email: ana }), 1)
  assert.equal(await count({ email: bob }), 0)
  assert.equal(await count({ email: owner('adm'), admin: true }), 0, 'an admin never sees the content (D48)')
  assert.equal(await count({ scheduler: true }), 0, 'the scheduler identity without a user sees nothing: it must set the claimed owner')
  assert.equal(await count({}), 0)
  assert.equal(await count({ email: ana.toUpperCase() }), 0, 'the identity is compared as given (the server lowercases it before it sets it)')
  assert.equal((await asApp({ email: bob }, (c) => G.getGrantMeta(db(c), ana))), null)
  assert.equal((await asApp({ email: owner('adm'), admin: true }, (c) => G.readGrantSecret(db(c), ana, RING1))), null)
  // the scheduler does what the claim does: it sets the claimed owner as app.user_email inside mint's transaction, and then reads that owner's row
  assert.equal((await asApp({ email: ana, scheduler: true }, (c) => G.getGrantMeta(db(c), ana)))?.state, 'active')
})

test('RLS: nobody writes, rewrites, invalidates or deletes another owner’s row; no identity cannot insert', { skip }, async () => {
  const ana = owner('ana')
  const bob = owner('bob')
  await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant(), RING1))
  await denied(asApp({ email: bob }, (c) => G.saveGrant(db(c), ana, grant({ refreshToken: 'x-other' }), RING1)))
  await denied(asApp({}, (c) => G.saveGrant(db(c), ana, grant(), RING1)))
  await denied(asApp({ email: owner('adm'), admin: true }, (c) => G.saveGrant(db(c), ana, grant(), RING1)))
  assert.equal(await asApp({ email: bob }, (c) => G.deleteGrant(db(c), ana)), false)
  assert.equal(await asApp({ email: bob }, (c) => G.invalidateGrant(db(c), ana, 1, 'grant_revoked')), false)
  assert.equal(await asApp({ email: owner('adm'), admin: true }, (c) => G.deleteGrant(db(c), ana)), false)
  assert.equal(await asApp({ email: ana }, async (c) => (await G.getGrantMeta(db(c), ana))?.state), 'active', 'ana’s row survived all of it')
  assert.equal((await q(`SELECT count(*)::int AS n FROM schedule_grants WHERE owner_email = $1`, [ana]))[0].n, 1)
})

test('CHECK: the envelope constraints reject plaintext and every non-envelope value (as the owner, past nothing)', { skip }, async () => {
  const ana = owner('ana')
  const ok = Buffer.concat([Buffer.from([1]), randomBytes(12), randomBytes(1), randomBytes(16)]) // 30 bytes: the smallest envelope
  const ins = (over: Record<string, unknown>) => {
    const v = { owner: ana, hash: HASH, key: 'k0', enc: ok, scopes: ['sql'], subj: HASH, state: 'active', code: null, ...over }
    return asApp({ email: String(v.owner) }, (c) =>
      c.query(`INSERT INTO schedule_grants (owner_email, client_id_hash, key_id, enc_refresh, scopes, subject_hash, state, code, granted_at, session_expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now(), now() + interval '365 days')`, [v.owner, v.hash, v.key, v.enc, v.scopes, v.subj, v.state, v.code])
    )
  }
  await ins({}) // the control: a well-formed row goes in
  await raw.query(`DELETE FROM schedule_grants WHERE owner_email = $1`, [ana])
  await denied(ins({ enc: Buffer.from('plaintext-refresh-token-not-an-envelope') })) // 39 bytes, first byte 'p'
  await denied(ins({ enc: Buffer.from('short') }))
  await denied(ins({ enc: Buffer.concat([Buffer.from([2]), randomBytes(40)]) })) // unknown format byte
  await denied(ins({ enc: Buffer.concat([Buffer.from([0]), randomBytes(40)]) }))
  await denied(ins({ enc: Buffer.concat([Buffer.from([1]), randomBytes(16400)]) })) // over 16384
  await denied(ins({ enc: Buffer.concat([Buffer.from([1]), randomBytes(28)]) })) // 29 bytes: one under the minimum
  for (const key of ['', 'K1', 'k', 'k1234', 'key1', 'k-1', 'k1;drop']) await denied(ins({ key }))
  for (const hash of ['', 'abc', 'C'.repeat(64), 'g'.repeat(64), 'c'.repeat(63), 'c'.repeat(65)]) await denied(ins({ hash }))
  await denied(ins({ subj: 'ana@test.invalid' }))
  await denied(ins({ scopes: Array.from({ length: 33 }, (_, i) => `s${i}`) }))
  await denied(ins({ state: 'revoked' }))
  await denied(ins({ code: 'Has Space' }))
  await denied(ins({ code: 'x'.repeat(49) }))
  await denied(ins({ owner: 'Ana@Test.Invalid' })) // the owner is stored lowercased (the policy compares it with the identity: use a matching identity)
  await denied(ins({ owner: '' }))
  assert.equal((await q(`SELECT count(*)::int AS n FROM schedule_grants WHERE owner_email = $1`, [ana]))[0].n, 0)
})

test('saveGrant stores an envelope, never the token, the hash of the subject, and replaces a previous grant (a NEW version from the sequence, state active again)', { skip }, async () => {
  const ana = owner('ana')
  const v1 = await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant(), RING1))
  assert.ok(v1.version > 0)
  const row = (await q(`SELECT * FROM schedule_grants WHERE owner_email = $1`, [ana]))[0]
  assert.equal(row.key_id, 'k1')
  assert.equal(row.enc_refresh[0], 1)
  assert.equal(row.enc_refresh.includes(Buffer.from(REFRESH)), false)
  assert.equal(JSON.stringify(row).includes(REFRESH), false)
  assert.match(row.subject_hash, /^[0-9a-f]{64}$/)
  assert.notEqual(row.subject_hash, 'ana@test.invalid')
  assert.deepEqual(row.scopes, ['sql', 'model-serving'])
  assert.equal(row.state, 'active')
  assert.ok(row.granted_at)
  await asApp({ email: ana }, (c) => G.invalidateGrant(db(c), ana, 1, 'grant_expired'))
  const v2 = await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant({ refreshToken: 'second-' + REFRESH }), RING1))
  assert.ok(v2.version > v1.version, 'the invalidation took a new version, and so did the re-authorization: they only ever grow')
  const meta = await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana))
  assert.equal(meta?.state, 'active')
  assert.equal(meta?.code, null)
  const s = await asApp({ email: ana }, (c) => G.readGrantSecret(db(c), ana, RING1))
  assert.equal(s?.refreshToken, 'second-' + REFRESH)
})

test('getGrantMeta never carries the envelope or the token', { skip }, async () => {
  const ana = owner('ana')
  await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant({ sessionExpiresAt: '2027-12-16T00:00:00Z' }), RING1))
  const meta = await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana))
  assert.ok(meta)
  assert.equal(JSON.stringify(meta).includes(REFRESH), false)
  assert.equal('encRefresh' in meta! || 'enc_refresh' in meta!, false)
  assert.equal(meta!.keyId, 'k1')
  assert.equal(meta!.sessionExpiresAt, '2027-12-16T00:00:00.000Z')
  assert.equal(meta!.refreshedAt, null)
  assert.equal(typeof meta!.grantedAt, 'string')
})

test('rotation: written under k0, read after the ring moved to k1 (needsReencrypt), re-encrypted under k1 by the next write; the old key may then go', { skip }, async () => {
  const ana = owner('ana')
  await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant(), RING0))
  assert.equal((await q(`SELECT key_id FROM schedule_grants WHERE owner_email = $1`, [ana]))[0].key_id, 'k0')
  const read = await asApp({ email: ana }, (c) => G.readGrantSecret(db(c), ana, RING1, { forUpdate: true }))
  assert.equal(read?.refreshToken, REFRESH)
  assert.equal(read?.needsReencrypt, true)
  const next = await asApp({ email: ana }, (c) => G.rotateRefreshToken(db(c), ana, HASH, read!.meta.version, 'rotated-' + REFRESH, RING1))
  assert.ok(next! > read!.meta.version)
  assert.equal((await q(`SELECT key_id FROM schedule_grants WHERE owner_email = $1`, [ana]))[0].key_id, 'k1')
  const only1 = parseTokenKeys(`k1:${b64(KEY1)}`)
  const again = await asApp({ email: ana }, (c) => G.readGrantSecret(db(c), ana, only1))
  assert.equal(again?.refreshToken, 'rotated-' + REFRESH)
  assert.equal(again?.needsReencrypt, false)
  assert.ok(again?.meta.refreshedAt, 'last-rotated timestamp set')
})

test('compare-and-set: a rotation or an invalidation with a stale version changes nothing', { skip }, async () => {
  const ana = owner('ana')
  await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant(), RING1))
  const meta = (await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana)))!
  assert.equal(await asApp({ email: ana }, (c) => G.rotateRefreshToken(db(c), ana, HASH, meta.version + 5, 'zzz', RING1)), null)
  assert.equal(await asApp({ email: ana }, (c) => G.invalidateGrant(db(c), ana, meta.version + 5, 'grant_revoked')), false)
  assert.equal((await asApp({ email: ana }, (c) => G.readGrantSecret(db(c), ana, RING1)))?.refreshToken, REFRESH)
  assert.equal(await asApp({ email: ana }, (c) => G.invalidateGrant(db(c), ana, meta.version, 'grant_revoked')), true)
  const inv = await asApp({ email: ana }, (c) => G.readGrantSecret(db(c), ana, RING1))
  assert.equal(inv?.meta.state, 'invalid')
  assert.equal(inv?.meta.code, 'grant_revoked')
  assert.equal(inv?.refreshToken, null, 'an invalid grant is not decrypted')
  const curVersion = (await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana)))!.version
  assert.equal(await asApp({ email: ana }, (c) => G.rotateRefreshToken(db(c), ana, HASH, curVersion, 'zzz', RING1)), null, 'an invalid grant cannot be rotated back to life')
  await assert.rejects(asApp({ email: ana }, (c) => G.invalidateGrant(db(c), ana, meta.version, 'Not A Code')), /code/)
})

test('AAD: an envelope copied into another owner’s row, or under another client id hash, fails to decrypt', { skip }, async () => {
  const ana = owner('ana')
  const bob = owner('bob')
  await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant(), RING1))
  await asApp({ email: bob }, (c) => G.saveGrant(db(c), bob, grant({ refreshToken: 'bobs-own-token' }), RING1))
  await q(`UPDATE schedule_grants b SET enc_refresh = a.enc_refresh, key_id = a.key_id FROM schedule_grants a WHERE a.owner_email = $1 AND b.owner_email = $2`, [ana, bob])
  await assert.rejects(asApp({ email: bob }, (c) => G.readGrantSecret(db(c), bob, RING1)), /token decrypt failed/)
  assert.equal((await asApp({ email: ana }, (c) => G.readGrantSecret(db(c), ana, RING1)))?.refreshToken, REFRESH, 'the source row still opens')
  await q(`UPDATE schedule_grants SET client_id_hash = $2 WHERE owner_email = $1`, [ana, 'd'.repeat(64)])
  await assert.rejects(asApp({ email: ana }, (c) => G.readGrantSecret(db(c), ana, RING1)), /token decrypt failed/)
})

test('deleteGrant removes the owner’s row and says so once', { skip }, async () => {
  const ana = owner('ana')
  await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant(), RING1))
  assert.equal(await asApp({ email: ana }, (c) => G.deleteGrant(db(c), ana)), true)
  assert.equal(await asApp({ email: ana }, (c) => G.deleteGrant(db(c), ana)), false)
  assert.equal(await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana)), null)
})

test('no secret in the logs: console and stdio capture around saves, reads, rotations and failures', { skip }, async () => {
  const ana = owner('ana')
  const bob = owner('bob')
  const seen: string[] = []
  const orig: Record<string, unknown> = {}
  for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    orig[m] = console[m]
    console[m] = (...a: unknown[]) => void seen.push(a.map(String).join(' '))
  }
  const ow = process.stdout.write
  const ew = process.stderr.write
  process.stdout.write = ((s: unknown) => (seen.push(String(s)), true)) as typeof process.stdout.write
  process.stderr.write = ((s: unknown) => (seen.push(String(s)), true)) as typeof process.stderr.write
  try {
    await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant(), RING1))
    const r = await asApp({ email: ana }, (c) => G.readGrantSecret(db(c), ana, RING1, { forUpdate: true }))
    await asApp({ email: ana }, (c) => G.rotateRefreshToken(db(c), ana, HASH, r!.meta.version, 'rotated-' + REFRESH, RING1))
    await asApp({ email: bob }, (c) => G.saveGrant(db(c), ana, grant(), RING1)).catch((e) => seen.push(String(e)))
    await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant({ refreshToken: '' }), RING1)).catch((e) => seen.push(String(e)))
  } finally {
    process.stdout.write = ow
    process.stderr.write = ew
    for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) (console as unknown as Record<string, unknown>)[m] = orig[m]
  }
  const all = seen.join('\n')
  for (const secret of [REFRESH, 'rotated-' + REFRESH, b64(KEY0), b64(KEY1)]) assert.equal(all.includes(secret), false)
})

test('the module never logs: no console, logger or process.stdout call in scheduleGrants.ts or tokenKeys.ts', () => {
  for (const f of ['scheduleGrants.ts', path.join('..', 'tokenKeys.ts')]) {
    const src = fs.readFileSync(path.join(HERE, f), 'utf8').replace(/\/\/.*$/gm, '')
    assert.doesNotMatch(src, /console\.|logger|process\.(stdout|stderr)|\.log\(/, f)
  }
})

test('the down migration round-trips: 0055 down drops schedule_grants, up restores it with its policy; each file runs twice', { skip }, async () => {
  const { migrateDown, migrateUp } = await import('./migrate.ts')
  const { applyAppGrants } = await import('./grants.ts')
  const exists = async () => (await q(`SELECT relname FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace AND relname = 'schedule_grants'`)).length
  const seqExists = async () => (await q(`SELECT 1 FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace AND relname = 'schedule_grant_version' AND relkind = 'S'`)).length
  const policies = async () => (await q(`SELECT count(*)::int AS n FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE c.relname = 'schedule_grants'`))[0].n
  assert.deepEqual([await exists(), await seqExists()], [1, 1])
  assert.equal(await policies(), 2)
  const down = await migrateDown(raw, { log: quiet, to: 54 })
  assert.deepEqual(down.reverted, revertedAbove(54), 'every migration above 0054 (0061, 0060, 0059, 0058, 0057 and 0056 sit above 0055 and go first')
  assert.deepEqual([await exists(), await seqExists()], [0, 0], 'the down file drops the sequence with the table: nothing is left behind')
  assert.equal((await q(`SELECT 1 FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace AND relname = 'schedules'`)).length, 1, '0054’s tables are untouched')
  await migrateUp(raw, { log: quiet })
  await applyAppGrants(raw, { role: APP_ROLE, log: quiet })
  assert.equal(await exists(), 1)
  assert.equal(await policies(), 2)
  const up = fs.readFileSync(path.join(HERE, '..', 'migrations', '0055_schedule_grants.up.sql'), 'utf8')
  const dn = fs.readFileSync(path.join(HERE, '..', 'migrations', '0055_schedule_grants.down.sql'), 'utf8')
  await raw.query(up)
  await raw.query(up)
  await raw.query(dn)
  await raw.query(dn)
  await raw.query(up)
  assert.equal(await exists(), 1)
  assert.equal(await seqExists(), 1, 'the sequence is back (each file ran twice with no error)')
  assert.equal(await policies(), 1, '0055 alone: the owner policy (0056’s definer-only read goes with the table and comes back with 0056)')
  await applyAppGrants(raw, { role: APP_ROLE, log: quiet })
})

// ---- T1 row of design §15.19.6 (live T0, D-6', O-3 a): session_expires_at NOT NULL, refresh_started_at, version from a sequence ----------------------------------------

test('0055 shape: session_expires_at is NOT NULL, refresh_started_at is a nullable timestamptz, version is a bigint that defaults to the schedule_grant_version sequence', { skip }, async () => {
  const cols = Object.fromEntries((await q(`SELECT column_name, is_nullable, data_type, column_default FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name = 'schedule_grants'`)).map((r) => [r.column_name, r]))
  assert.equal(cols.session_expires_at.is_nullable, 'NO')
  assert.equal(cols.refresh_started_at.is_nullable, 'YES')
  assert.equal(cols.refresh_started_at.data_type, 'timestamp with time zone')
  assert.equal(cols.version.data_type, 'bigint')
  assert.match(String(cols.version.column_default), /nextval\('(ai_prism\.)?schedule_grant_version'/)
  assert.equal((await q(`SELECT relkind FROM pg_class WHERE relnamespace = 'ai_prism'::regnamespace AND relname = 'schedule_grant_version'`))[0]?.relkind, 'S')
})

test('a grant without a session end is refused by the database and by saveGrant (the platform requires an absolute lifetime: D-6 prime)', { skip }, async () => {
  const ana = owner('ana')
  await assert.rejects(asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant({ sessionExpiresAt: undefined }), RING1)), /session/i)
  await assert.rejects(asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant({ sessionExpiresAt: 'not a date' }), RING1)), /session|date|time/i)
  await denied(asApp({ email: ana }, (c) => c.query(`INSERT INTO schedule_grants (owner_email, client_id_hash, key_id, enc_refresh, scopes, subject_hash, state, granted_at) VALUES ($1, $2, 'k0', $3, '{sql}', $2, 'active', now())`, [ana, HASH, Buffer.concat([Buffer.from([1]), randomBytes(40)])])))
  assert.equal((await q(`SELECT count(*)::int AS n FROM schedule_grants WHERE owner_email = $1`, [ana]))[0].n, 0)
})

test('the session end is stored as given and a rotation never moves it', { skip }, async () => {
  const ana = owner('ana')
  await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant({ sessionExpiresAt: '2027-12-16T10:00:00Z' }), RING1))
  const r = (await asApp({ email: ana }, (c) => G.readGrantSecret(db(c), ana, RING1)))!
  assert.equal(r.meta.sessionExpiresAt, '2027-12-16T10:00:00.000Z')
  await asApp({ email: ana }, (c) => G.rotateRefreshToken(db(c), ana, HASH, r.meta.version, 'rotated', RING1))
  assert.equal((await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana)))!.sessionExpiresAt, '2027-12-16T10:00:00.000Z')
  await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant({ sessionExpiresAt: '2028-12-16T10:00:00Z' }), RING1)) // the renew
  assert.equal((await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana)))!.sessionExpiresAt, '2028-12-16T10:00:00.000Z', 'a renew writes the new end')
})

test('ABA on version is impossible: delete then re-authorize never gives the old version back, so the old family’s compare-and-set loses', { skip }, async () => {
  const ana = owner('ana')
  const first = await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant(), RING1))
  assert.equal(await asApp({ email: ana }, (c) => G.deleteGrant(db(c), ana)), true) // "Desativar"
  const second = await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant({ refreshToken: 'new-family' }), RING1)) // re-authorize within one mint
  assert.ok(second.version > first.version, `${second.version} > ${first.version}: the sequence never repeats, even after the row is gone`)
  // the old mint, still holding the first version, now tries to persist or to invalidate
  assert.equal(await asApp({ email: ana }, (c) => G.rotateRefreshToken(db(c), ana, HASH, first.version, 'old-family-rotated', RING1)), null)
  assert.equal(await asApp({ email: ana }, (c) => G.invalidateGrant(db(c), ana, first.version, 'grant_revoked')), false)
  const now = (await asApp({ email: ana }, (c) => G.readGrantSecret(db(c), ana, RING1)))!
  assert.equal(now.refreshToken, 'new-family')
  assert.equal(now.meta.state, 'active')
})

test('versions are unique across owners and across every kind of write (save, rotate, invalidate, expire): a number is used once', { skip }, async () => {
  const owners = [owner('a'), owner('b'), owner('c')]
  const seen: number[] = []
  for (const o of owners) {
    const s = await asApp({ email: o }, (c) => G.saveGrant(db(c), o, grant(), RING1))
    seen.push(s.version)
    const r = await asApp({ email: o }, (c) => G.rotateRefreshToken(db(c), o, HASH, s.version, 'x', RING1))
    seen.push(r!)
    assert.equal(await asApp({ email: o }, (c) => G.invalidateGrant(db(c), o, r!, 'grant_revoked')), true)
    seen.push((await asApp({ email: o }, (c) => G.getGrantMeta(db(c), o)))!.version)
  }
  assert.equal(new Set(seen).size, seen.length, seen.join(','))
  const ana = owner('ana')
  const s2 = await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant(), RING1))
  assert.equal(await asApp({ email: ana }, (c) => G.expireGrantOfKey(db(c), ana, 'k1')), true)
  const after = (await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana)))!
  assert.ok(after.version > s2.version, 'expiring a grant takes a new version too')
  assert.equal(after.code, 'grant_expired')
})

test('concurrent saves for different owners take distinct versions', { skip }, async () => {
  const owners = Array.from({ length: 6 }, (_, i) => owner(`p${i}`))
  const out = await Promise.all(owners.map((o) => asApp({ email: o }, (c) => G.saveGrant(db(c), o, grant(), RING1))))
  assert.equal(new Set(out.map((x) => x.version)).size, owners.length)
})

test('refresh_started_at is the in-flight marker (design 15.19.3 hole 1): every write of the row clears it, and the metadata carries it', { skip }, async () => {
  const ana = owner('ana')
  const set = () => q(`UPDATE schedule_grants SET refresh_started_at = now() WHERE owner_email = $1`, [ana])
  await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant(), RING1))
  assert.equal((await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana)))!.refreshStartedAt, null)
  await set()
  assert.equal(typeof (await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana)))!.refreshStartedAt, 'string')
  const m = (await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana)))!
  await asApp({ email: ana }, (c) => G.rotateRefreshToken(db(c), ana, HASH, m.version, 'rotated', RING1))
  assert.equal((await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana)))!.refreshStartedAt, null, 'the persist of the rotated token clears the marker')
  await set()
  const m2 = (await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana)))!
  await asApp({ email: ana }, (c) => G.invalidateGrant(db(c), ana, m2.version, 'grant_revoked'))
  assert.equal((await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana)))!.refreshStartedAt, null)
  await set()
  await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant(), RING1))
  assert.equal((await asApp({ email: ana }, (c) => G.getGrantMeta(db(c), ana)))!.refreshStartedAt, null, 'a re-authorization starts clean')
})

test('RLS is unchanged by 0055 and the sequence: no new policy, other users and admins read nothing, and the app role may only use the sequence through the table', { skip }, async () => {
  const ana = owner('ana')
  await asApp({ email: ana }, (c) => G.saveGrant(db(c), ana, grant(), RING1))
  const names = (await q(`SELECT polname FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE c.relname = 'schedule_grants' ORDER BY 1`)).map((r) => r.polname)
  assert.ok(names.includes('aisg_owner'), 'the owner policy')
  assert.ok(names.every((n) => ['aisg_owner', 'aisg_definer_sched'].includes(n)), `no policy was added for the sequence or the new columns: ${names}`)
  assert.equal(await count({ email: owner('bob') }), 0)
  assert.equal(await count({ email: owner('adm'), admin: true }), 0)
})
