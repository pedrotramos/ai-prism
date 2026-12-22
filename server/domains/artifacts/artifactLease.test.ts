// v2-scope versioning-v1: server/domains/artifacts/artifactLease.ts (the lease module item 15 (the visual review) and V2 (the write paths) build on.
//
//   claimArtifact       one conditional UPDATE: a deck, a spreadsheet or a document of the caller, at `baseRevision`, with no live lease.
//                       A held lease is answered { busy, phase, until } (the phase the UI shows), a missing / stale / not-yours one null.
//   setArtifactPhase    generating <-> reviewing, renews the lease, false once the lease is lost
//   renewArtifactLease  false once another holder took over
//   releaseArtifact     idempotent, holder-only, puts the phase back to idle
//   withLeaseWrite      the transaction-local settings the head trigger reads (holder claim, version source, DB gate on)
//   claimDeckTweak / releaseDeckTweak (server/db.ts) delegate here and keep their contract ({ claim, revision } | null)
// and the read helpers of server/db/artifactVersions.ts (state, version list, one version; a legacy head reads as a synthetic v1).
//
// Scratch database migrated as the owner, db.ts connected as the app role (scripts/ci/pg-roles.sql). No Postgres with pgvector → skipped.
//
//   node --test server/domains/artifacts/artifactLease.test.ts
import test, { after, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..', '..', '..')

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
env.LOCAL_PGVECTOR = '1'
env.PG_POOL_IDLE_TIMEOUT_MS = '1000'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const A = `lease-a-${stamp}@test.invalid`
const B = `lease-b-${stamp}@test.invalid`
const opts = (database: string, user = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason() {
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
const quiet = { log() {}, warn() {}, info() {}, error() {}, debug() {} }

let DB = ''
let raw: pg.Client
if (!SKIP) {
  DB = `lease_db_${stamp}`
  const s = new pg.Client(opts(ADMIN_DB))
  await s.connect()
  await s.query(`CREATE DATABASE ${DB}`)
  await s.end()
  const c = new pg.Client(opts(DB))
  await c.connect()
  const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
  if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
  const { migrateUp } = await import('../../db/migrate.ts')
  const { applyAppGrants } = await import('../../db/grants.ts')
  await migrateUp(c, { log: quiet })
  await applyAppGrants(c, { role: APP_ROLE, log: quiet } as any) // any: the JS option bag is typed only from its destructure defaults
  await c.end()
  raw = new pg.Client(opts(DB))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  env.PGDATABASE = DB
  env.PGUSER = APP_ROLE
}
const lease = await import('./artifactLease.ts')
const dbmod = { ...(await import('../../db/decks.ts')), ...(await import('../../db/spreadsheets.ts')) }
const { withTx } = await import('../../db/pool.ts')

after(async () => {
  await raw?.end().catch(() => {})
  if (SKIP) return
  const s = new pg.Client(opts(ADMIN_DB))
  await s.connect()
  await s.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB}' AND pid <> pg_backend_pid()`).catch(() => {})
  await s.query(`DROP DATABASE IF EXISTS ${DB}`).catch(() => {})
  await s.end()
})

const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows
const TABLE = { deck: 'chat_decks', spreadsheet: 'chat_spreadsheets', document: 'chat_documents' } as const
type Kind = keyof typeof TABLE
async function seed(kind: Kind, owner = A): Promise<string> {
  const sid = (await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [owner]))[0].id
  const sql = {
    deck: `INSERT INTO chat_decks (session_id, user_email, title, slides) VALUES ($1, $2, 'T', '[{"n":1}]'::jsonb) RETURNING id`,
    spreadsheet: `INSERT INTO chat_spreadsheets (session_id, user_email, title, spec) VALUES ($1, $2, 'T', '{}'::jsonb) RETURNING id`,
    document: `INSERT INTO chat_documents (session_id, user_email, title, markdown) VALUES ($1, $2, 'T', 'x') RETURNING id`,
  }[kind]
  return String((await q(sql, [sid, owner]))[0].id)
}
const row = async (kind: Kind, id: string) => (await q(`SELECT tweak_claim, tweak_claim_until, version_phase, revision FROM ${TABLE[kind]} WHERE id = $1`, [id]))[0]

for (const kind of ['deck', 'spreadsheet', 'document'] as Kind[]) {
  test(`claimArtifact (${kind}): takes the lease in the generating phase; a second claim is busy with the phase; a stranger and a stale base get null`, { skip: SKIP }, async () => {
    const id = await seed(kind)
    const first = await lease.claimArtifact(A, 'tok', kind, id, { phase: 'generating' })
    assert.ok(first && 'lease' in first, JSON.stringify(first))
    assert.equal(first.lease.kind, kind)
    assert.equal(first.lease.id, id)
    assert.equal(first.lease.revision, 1)
    assert.match(first.lease.claim, /^[0-9a-f-]{36}$/)
    const r = await row(kind, id)
    assert.equal(r.tweak_claim, first.lease.claim)
    assert.equal(r.version_phase, 'generating')
    assert.ok(new Date(r.tweak_claim_until).getTime() > Date.now() + 100_000, 'a 120 s lease')
    assert.equal(r.revision, 1, 'a lease is not an edit')

    const second = await lease.claimArtifact(A, 'tok', kind, id, { phase: 'generating' })
    assert.ok(second && 'busy' in second, JSON.stringify(second))
    assert.equal(second.phase, 'generating')
    assert.ok(second.until instanceof Date || typeof second.until === 'string')
    assert.equal((await row(kind, id)).tweak_claim, first.lease.claim, 'the holder keeps it')

    assert.equal(await lease.claimArtifact(B, 'tok', kind, id, { phase: 'generating' }), null, 'a stranger')
    const id2 = await seed(kind)
    assert.equal(await lease.claimArtifact(A, 'tok', kind, id2, { phase: 'generating', baseRevision: 7 }), null, 'a stale base revision')
    assert.equal((await row(kind, id2)).tweak_claim, null)
    await lease.releaseArtifact(first.lease)
  })
}

test('setArtifactPhase moves generating <-> reviewing and renews; renewArtifactLease; both say false once the lease is lost', { skip: SKIP }, async () => {
  const id = await seed('deck')
  const got = await lease.claimArtifact(A, 'tok', 'deck', id, { phase: 'generating' })
  assert.ok(got && 'lease' in got)
  const l = got.lease
  await q(`UPDATE chat_decks SET tweak_claim_until = now() + interval '5 seconds' WHERE id = $1`, [id])
  assert.equal(await lease.setArtifactPhase(l, 'reviewing'), true)
  let r = await row('deck', id)
  assert.equal(r.version_phase, 'reviewing')
  assert.ok(new Date(r.tweak_claim_until).getTime() > Date.now() + 100_000, 'a phase change renews the lease')
  assert.equal(await lease.setArtifactPhase(l, 'generating'), true)
  assert.equal((await row('deck', id)).version_phase, 'generating')
  await q(`UPDATE chat_decks SET tweak_claim_until = now() + interval '5 seconds' WHERE id = $1`, [id])
  assert.equal(await lease.renewArtifactLease(l), true)
  assert.ok(new Date((await row('deck', id)).tweak_claim_until).getTime() > Date.now() + 100_000)
  // another holder took over (the first one's lease lapsed): the old lease is lost, and cannot touch the successor
  await q(`UPDATE chat_decks SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '120 seconds' WHERE id = $1`, [id])
  const successor = (await row('deck', id)).tweak_claim
  assert.equal(await lease.renewArtifactLease(l), false)
  assert.equal(await lease.setArtifactPhase(l, 'reviewing'), false)
  await lease.releaseArtifact(l)
  const after = await row('deck', id)
  assert.equal(after.tweak_claim, successor, 'a lost lease cannot release the successor\'s')
  assert.equal(after.version_phase, 'generating', 'nor change its phase')
})

test('releaseArtifact is idempotent, holder-only, and puts the phase back to idle', { skip: SKIP }, async () => {
  const id = await seed('spreadsheet')
  const got = await lease.claimArtifact(A, 'tok', 'spreadsheet', id, { phase: 'generating' })
  assert.ok(got && 'lease' in got)
  await lease.setArtifactPhase(got.lease, 'reviewing')
  await lease.releaseArtifact(got.lease)
  let r = await row('spreadsheet', id)
  assert.equal(r.tweak_claim, null)
  assert.equal(r.tweak_claim_until, null)
  assert.equal(r.version_phase, 'idle')
  await lease.releaseArtifact(got.lease) // twice: nothing happens
  const again = await lease.claimArtifact(A, 'tok', 'spreadsheet', id, { phase: 'generating' })
  assert.ok(again && 'lease' in again, 'free again')
  await lease.releaseArtifact(got.lease) // the OLD lease again: it must not free the new holder
  r = await row('spreadsheet', id)
  assert.equal(r.tweak_claim, again.lease.claim)
  await lease.releaseArtifact(again.lease)
})

test('withLeaseWrite: the holder\'s write goes through, a manual write under the lease is refused by the database (55006), a lapsed lease blocks nobody', { skip: SKIP }, async () => {
  const id = await seed('document')
  const got = await lease.claimArtifact(A, 'tok', 'document', id, { phase: 'generating' })
  assert.ok(got && 'lease' in got)
  const write = (c: any, md: string) => c.query(`UPDATE chat_documents SET markdown = $2 WHERE id = $1`, [id, md])
  await assert.rejects(
    withTx(A, 'tok', async (c: any) => {
      await lease.withLeaseWrite(c, null, 'studio_save')
      await write(c, 'manual')
    }),
    (e: any) => e.code === '55006'
  )
  await withTx(A, 'tok', async (c: any) => {
    await lease.withLeaseWrite(c, got.lease, 'chat_edit')
    await write(c, 'by the holder')
  })
  assert.equal((await q(`SELECT markdown FROM chat_documents WHERE id = $1`, [id]))[0].markdown, 'by the holder')
  await q(`UPDATE chat_documents SET tweak_claim_until = now() - interval '1 second' WHERE id = $1`, [id])
  await withTx(A, 'tok', async (c: any) => {
    await lease.withLeaseWrite(c, null, 'studio_save')
    await write(c, 'after the lapse')
  })
  assert.equal((await q(`SELECT markdown FROM chat_documents WHERE id = $1`, [id]))[0].markdown, 'after the lapse')
})

test('claimDeckTweak / releaseDeckTweak delegate to artifactLease and keep their contract', { skip: SKIP }, async () => {
  const src = fs.readFileSync(path.join(HERE, '..', '..', 'db', '_internal.ts'), 'utf8') + fs.readFileSync(path.join(HERE, '..', '..', 'db', 'decks.ts'), 'utf8')
  assert.match(src, /from '\.\.\/domains\/artifacts\/artifactLease\.ts'/, 'the db modules import the lease module')
  const body = (name: string) => src.slice(src.indexOf(`function ${name}`), src.indexOf(`function ${name}`) + 700)
  assert.match(body('claimDeckTweak'), /claimArtifact\(/, 'claimDeckTweak calls claimArtifact')
  assert.match(body('releaseDeckTweak'), /releaseArtifact\(/, 'releaseDeckTweak calls releaseArtifact')
  const id = await seed('deck')
  const got = await dbmod.claimDeckTweak(A, 'tok', id, 1)
  assert.ok(got)
  assert.deepEqual(Object.keys(got).sort(), ['claim', 'revision'])
  assert.equal(got.revision, 1)
  assert.equal((await row('deck', id)).version_phase, 'generating')
  assert.equal(await dbmod.claimDeckTweak(A, 'tok', id, 1), null, 'busy reads as null, as before (the route re-reads to tell)')
  assert.equal(await dbmod.claimDeckTweak(B, 'tok', id, 1), null)
  await dbmod.releaseDeckTweak(B, 'tok', id, got.claim) // a stranger cannot release
  assert.equal((await row('deck', id)).tweak_claim, got.claim)
  await dbmod.releaseDeckTweak(A, 'tok', id, crypto.randomUUID()) // another token cannot either
  assert.equal((await row('deck', id)).tweak_claim, got.claim)
  await dbmod.releaseDeckTweak(A, 'tok', id, got.claim)
  const r = await row('deck', id)
  assert.equal(r.tweak_claim, null)
  assert.equal(r.version_phase, 'idle')
  // spreadsheet and document claims ride the same module
  const sid = await seed('spreadsheet')
  const sc = await dbmod.claimSpreadsheetTweak(A, 'tok', sid, null)
  assert.ok(sc)
  assert.equal((await row('spreadsheet', sid)).version_phase, 'generating')
  await dbmod.releaseSpreadsheetTweak(A, 'tok', sid, sc.claim)
  assert.equal((await row('spreadsheet', sid)).version_phase, 'idle')
})

test('read helpers: state, the sealed version list (newest first, paged), one version; an open version and a stranger read as nothing; a legacy head is a synthetic v1', { skip: SKIP }, async () => {
  const { getArtifactState, listArtifactVersionMetas, getArtifactVersion } = await import('../../db/artifactVersions.ts')
  const id = await seed('deck')
  for (let n = 2; n <= 4; n++) await q(`UPDATE chat_decks SET slides = $2::jsonb, version_no = $3 WHERE id = $1`, [id, JSON.stringify([{ n }]), n])
  const read = (email: string, fn: (c: any) => Promise<any>): Promise<any> => withTx(email, 'tok', fn) // any: each helper returns its own shape
  const state = await read(A, (c) => getArtifactState(c, A, 'deck', id))
  assert.deepEqual(state, { phase: 'idle', phaseUntil: null, versionNo: 4, revision: 1, draft: false })
  const page1 = await read(A, (c) => listArtifactVersionMetas(c, A, 'deck', id, { limit: 2 }))
  assert.deepEqual(page1!.items.map((v: any) => v.versionNo), [4, 3])
  assert.equal(page1!.nextCursor, '3')
  assert.ok(!('content' in page1!.items[0]!), 'the list carries no content')
  const page2 = await read(A, (c) => listArtifactVersionMetas(c, A, 'deck', id, { limit: 2, cursor: page1!.nextCursor }))
  assert.deepEqual(page2!.items.map((v: any) => v.versionNo), [2, 1])
  assert.equal(page2!.nextCursor, null)
  const v3 = await read(A, (c) => getArtifactVersion(c, A, 'deck', id, 3))
  assert.deepEqual(v3!.content, { slides: [{ n: 3 }], meta: {} })
  assert.equal(v3!.sealed, true)
  // another user: the same nothing as for a missing id
  for (const fn of [(c: any) => getArtifactState(c, B, 'deck', id), (c: any) => listArtifactVersionMetas(c, B, 'deck', id), (c: any) => getArtifactVersion(c, B, 'deck', id, 1)]) assert.equal(await read(B, fn), null)
  assert.equal(await read(A, (c) => getArtifactVersion(c, A, 'deck', id, 99)), null)
  // an open version is not readable, and the state shows the phase while the lease holds
  const got = await lease.claimArtifact(A, 'tok', 'deck', id, { phase: 'generating' })
  assert.ok(got && 'lease' in got)
  await withTx(A, 'tok', async (c: any) => {
    await lease.withLeaseWrite(c, got.lease, 'chat_edit')
    await c.query(`UPDATE chat_decks SET slides = '[{"n":5}]'::jsonb, version_no = 5 WHERE id = $1`, [id])
  })
  assert.equal(await read(A, (c) => getArtifactVersion(c, A, 'deck', id, 5)), null, 'v5 is open')
  assert.deepEqual((await read(A, (c) => listArtifactVersionMetas(c, A, 'deck', id)))!.items.map((v: any) => v.versionNo), [4, 3, 2, 1], 'the open version is not listed')
  const during = await read(A, (c) => getArtifactState(c, A, 'deck', id))
  assert.equal(during!.phase, 'generating')
  assert.ok(during!.phaseUntil)
  await lease.releaseArtifact(got.lease)
  assert.equal((await read(A, (c) => getArtifactVersion(c, A, 'deck', id, 5)))!.review, 'none', 'sealed by the release')
  // legacy: a row that predates the migration has no version row and version_no 0 (inserted with the triggers off, as the old code did)
  const sid = (await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 't', 'm') RETURNING id`, [A]))[0].id
  await raw.query('BEGIN')
  await raw.query(`SET LOCAL session_replication_role = replica`)
  const legacy = String((await raw.query(`INSERT INTO chat_decks (session_id, user_email, title, slides, version_no) VALUES ($1, $2, 'Old', '[{"n":0}]'::jsonb, 0) RETURNING id`, [sid, A])).rows[0].id)
  await raw.query('COMMIT')
  const lp = await read(A, (c) => listArtifactVersionMetas(c, A, 'deck', legacy))
  assert.deepEqual(lp!.items.map((v: any) => [v.versionNo, v.source, v.sealed]), [[1, 'legacy', true]])
  assert.equal((await read(A, (c) => getArtifactState(c, A, 'deck', legacy)))!.versionNo, 1)
  const l1 = await read(A, (c) => getArtifactVersion(c, A, 'deck', legacy, 1))
  assert.deepEqual(l1!.content, { slides: [{ n: 0 }], meta: {} })
  assert.equal(await read(A, (c) => getArtifactVersion(c, A, 'deck', legacy, 2)), null)
  assert.equal((await q(`SELECT count(*)::int AS n FROM artifact_versions WHERE artifact_id = $1 AND artifact_kind = 'deck'`, [legacy]))[0].n, 0, 'reading seals nothing')
})

test('renewing a live lease preserves its open version', { skip: SKIP }, async () => {
  const id = await seed('deck')
  const got = await lease.claimArtifact(A, 'tok', 'deck', id, { phase: 'generating' })
  assert.ok(got && 'lease' in got)
  await withTx(A, 'tok', async (c: any) => {
    await lease.withLeaseWrite(c, got.lease, 'chat_edit')
    await c.query(`UPDATE chat_decks SET slides = '[{"n":2}]'::jsonb, version_no = version_no + 1 WHERE id = $1`, [id])
  })
  assert.equal((await q(`SELECT sealed_at FROM artifact_versions WHERE artifact_kind = 'deck' AND artifact_id = $1 AND version_no = 2`, [id]))[0].sealed_at, null)
  assert.equal(await lease.renewArtifactLease(got.lease), true)
  assert.equal(await lease.setArtifactPhase(got.lease, 'reviewing'), true)
  const open = (await q(`SELECT sealed_at, review FROM artifact_versions WHERE artifact_kind = 'deck' AND artifact_id = $1 AND version_no = 2`, [id]))[0]
  assert.equal(open.sealed_at, null, 'a holder renewal or phase change must not seal its in-progress version')
  assert.equal(open.review, 'none')
  await lease.releaseArtifact(got.lease)
})

test('an expired lease cannot be renewed or moved back to a live phase', { skip: SKIP }, async () => {
  const id1 = await seed('deck')
  const id2 = await seed('deck')
  const first = await lease.claimArtifact(A, 'tok', 'deck', id1, { phase: 'generating' })
  const second = await lease.claimArtifact(A, 'tok', 'deck', id2, { phase: 'generating' })
  assert.ok(first && 'lease' in first)
  assert.ok(second && 'lease' in second)
  await q(`UPDATE chat_decks SET tweak_claim_until = now() - interval '1 second' WHERE id = ANY($1::bigint[])`, [[id1, id2]])
  const renewed = await lease.renewArtifactLease(first.lease)
  const phased = await lease.setArtifactPhase(second.lease, 'reviewing')
  assert.deepEqual({ renewed, phased }, { renewed: false, phased: false }, 'expired leases are already lost')
  const r = await q(`SELECT tweak_claim_until < now() AS lapsed, version_phase FROM chat_decks WHERE id = ANY($1::bigint[]) ORDER BY id`, [[id1, id2]])
  assert.deepEqual(r.map((x: any) => x.lapsed), [true, true], 'nothing was revived')
  assert.equal(r[1].version_phase, 'generating', 'the phase did not move')
  await lease.releaseArtifact(first.lease)
  await lease.releaseArtifact(second.lease)
})

test('the gate is strict: with no settings a write under a foreign lease raises 55006, the holder passes, and the V1 `legacy` opt-out no longer exists (0038)', { skip: SKIP }, async () => {
  const id = await seed('spreadsheet')
  const got = await lease.claimArtifact(A, 'tok', 'spreadsheet', id, { phase: 'generating' })
  assert.ok(got && 'lease' in got)
  const write = (c: any) => c.query(`UPDATE chat_spreadsheets SET spec = '{"x":1}'::jsonb WHERE id = $1`, [id])
  await assert.rejects(withTx(A, 'tok', write), (e: any) => e.code === '55006', 'default: refused')
  // the old opt-out setting is no longer read: it changes nothing
  await assert.rejects(
    withTx(A, 'tok', async (c: any) => {
      await c.query(`SELECT set_config('app.' || 'lease' || '_gate', 'legacy', true)`)
      await write(c)
    }),
    (e: any) => e.code === '55006',
    'the legacy opt-out is gone'
  )
  assert.equal(typeof (lease as any)['mark' + 'LegacyWrite'], 'undefined', 'the V1 opt-out helper is removed')
  // a claim-fenced write is the holder's: it passes with no opt-out, through the real db.ts statement
  const saved = await dbmod.updateSpreadsheet(A, 'tok', id, 'T', { x: 2 }, null, got.lease.claim)
  assert.ok(saved)
  assert.deepEqual((await q(`SELECT spec FROM chat_spreadsheets WHERE id = $1`, [id]))[0].spec, { x: 2 })
  // an unclaimed manual save no longer overwrites under a lease: it matches no row and the lease survives
  const claim2 = await lease.claimArtifact(A, 'tok', 'spreadsheet', id, { phase: 'generating' })
  assert.ok(claim2 && 'lease' in claim2)
  assert.equal(await dbmod.updateSpreadsheet(A, 'tok', id, 'T', { x: 3 }, null, null), null, 'a manual save under a lease is refused')
  assert.deepEqual((await q(`SELECT spec FROM chat_spreadsheets WHERE id = $1`, [id]))[0].spec, { x: 2 }, 'nothing was overwritten')
  assert.equal((await row('spreadsheet', id)).tweak_claim, claim2.lease.claim, 'and the refused save did not steal the lease')
  const busy = await lease.readArtifactBusy(A, 'tok', 'spreadsheet', id)
  assert.equal(busy?.phase, 'generating')
  assert.ok(busy!.retryAfterMs > 100_000 && busy!.retryAfterMs <= 120_000, `retryAfterMs from tweak_claim_until: ${busy?.retryAfterMs}`)
  assert.equal(await lease.readArtifactBusy(B, 'tok', 'spreadsheet', id), null, 'a stranger learns nothing')
  await lease.releaseArtifact(claim2.lease)
  assert.equal(await lease.readArtifactBusy(A, 'tok', 'spreadsheet', id), null, 'released: not busy')
})

test('the V1 opt-out is gone from server/: no non-migration source file, test included, names the setting or its helper (versioning-v2)', () => {
  const needle = new RegExp(['lease', '_gate'].join('') + '|' + ['mark', 'LegacyWrite'].join('') + '|' + ['LEGACY', '_WRITE_SQL'].join(''))
  const offenders: string[] = []
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.') || e.name === 'migrations') continue // migrations are history: 0036 and 0038.down keep the word
      const f = path.join(dir, e.name)
      if (e.isDirectory()) walk(f)
      else if (/\.(ts|js|mjs|mts|sql)$/.test(e.name) && needle.test(fs.readFileSync(f, 'utf8'))) offenders.push(path.relative(REPO, f))
    }
  }
  walk(HERE)
  assert.deepEqual(offenders, [])
})

test('keepLease renews the lease on its interval and stops (a stopped keeper never renews again)', { skip: SKIP }, async () => {
  // Deterministic: the interval is a mocked clock (tick() fires exactly one renewal) and every renewal is counted and awaited, so no
  // wall-clock sleep races a slow CI box (the old 400 ms sleep missed the first DB round trip under load, and a renewal still in
  // flight at stop() could land after the test reset the claim).
  const id = await seed('deck')
  const got = await lease.claimArtifact(A, 'tok', 'deck', id, { phase: 'generating', seconds: 3 })
  assert.ok(got && 'lease' in got)
  const until = async () => new Date((await row('deck', id)).tweak_claim_until).getTime()
  const t0 = await until()
  let started = 0
  const inflight = new Set<Promise<boolean>>()
  const renew = (l: Parameters<typeof lease.renewArtifactLease>[0]) => {
    started++
    const p = lease.renewArtifactLease(l, 120)
    inflight.add(p)
    p.finally(() => inflight.delete(p)).catch(() => {})
    return p
  }
  const settle = async () => { while (inflight.size) await Promise.allSettled([...inflight]) }
  mock.timers.enable({ apis: ['setInterval'] })
  try {
    const stop = lease.keepLease(got.lease, { everyMs: 50, seconds: 120, renew })
    assert.equal(started, 0, 'nothing renews before the first tick')
    mock.timers.tick(50)
    assert.equal(started, 1, 'one tick, one renewal')
    await settle()
    assert.ok((await until()) > t0 + 60_000, 'renewed to a fresh 120 s')
    stop()
    await q(`UPDATE chat_decks SET tweak_claim_until = now() + interval '5 seconds' WHERE id = $1`, [id])
    const t1 = await until()
    mock.timers.tick(50 * 10)
    await settle()
    assert.equal(started, 1, 'stopped: ten more ticks started no renewal')
    assert.equal(await until(), t1, 'stopped: no more renewals')
  } finally {
    mock.timers.reset()
  }
  await lease.releaseArtifact(got.lease)
})

test('R8: keepLease stops ONLY when a renewal answers a definitive false (lost); a renewal that throws is retried on the next tick', async () => {
  const held = { email: A, token: 'tok', kind: 'deck', id: '1', claim: 'c', revision: 1 } as never
  const outcomes: Array<'throw' | boolean> = ['throw', 'throw', true, false, true]
  let calls = 0
  const errors: unknown[] = []
  const renew = async () => {
    const o = outcomes[calls++]
    if (o === 'throw') throw new Error('terminating connection due to administrator command')
    return o as boolean
  }
  mock.timers.enable({ apis: ['setInterval'] })
  let stop: () => void
  try {
    stop = lease.keepLease(held, { everyMs: 30, renew, onError: (e: unknown) => errors.push(e) })
    // one tick at a time, its (instant, in-memory) renewal flushed before the next: a count, not a wall-clock wait
    for (let i = 0; i < 8; i++) {
      mock.timers.tick(30)
      await new Promise((r) => setImmediate(r))
    }
    stop()
  } finally {
    mock.timers.reset()
  }
  assert.equal(calls, 4, 'two throws and a success were retried; the false stopped it for good (the fifth outcome was never asked)')
  assert.equal(errors.length, 2, 'every thrown renewal is reported, none is swallowed in silence')
})

test('keepLease: a renewal already in flight when stop() is called lands AFTER stop(); drained() resolves only once it has, and no tick starts after stop', async () => {
  const held = { email: A, token: 'tok', kind: 'deck', id: '1', claim: 'c', revision: 1 } as never
  let started = 0
  let finished = 0
  let open!: () => void
  const gate = new Promise<void>((r) => (open = r))
  const renew = async () => {
    started++
    await gate // the renewal's transaction, held open by the test: no timing involved
    finished++
    return true
  }
  mock.timers.enable({ apis: ['setInterval'] })
  let stop: ReturnType<typeof lease.keepLease>
  try {
    stop = lease.keepLease(held, { everyMs: 30, renew })
    mock.timers.tick(30)
    await new Promise((r) => setImmediate(r))
    assert.equal(started, 1, 'the renewal is in flight')
    stop()
    let drained = false
    const d = stop.drained().then(() => (drained = true))
    mock.timers.tick(300) // no tick may start another renewal after stop
    await new Promise((r) => setImmediate(r))
    assert.equal(started, 1, 'a stopped keeper starts no renewal')
    assert.equal(drained, false, 'drained() waits for the renewal that was already running')
    open()
    await d
    assert.equal(finished, 1)
    assert.equal(drained, true)
    // stopped with nothing in flight: already drained
    const idle = lease.keepLease(held, { everyMs: 30, renew: async () => true })
    idle()
    await idle.drained()
  } finally {
    mock.timers.reset()
  }
})

test('R8: the renewal interval is at most a third of the lease (a missed tick or two cannot lapse it)', async () => {
  const shared = await import('../../../shared/artifactVersions.ts')
  assert.ok(lease.LEASE_RENEW_MS * 3 <= shared.ARTIFACT_LEASE_SECONDS * 1000)
})
