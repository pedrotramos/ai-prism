// v2-scope versioning-v1: migration 0036 (ai_prism.artifact_versions + share_versions, the head triggers that write the versions, and their
// RLS) proven against a real Postgres, as the app role bound by row-level security. Design: .kilobrain/v2-scope/design-versioning.md §4.2-4.5, §7.
//
//   1  a direct INSERT into artifact_versions is denied (only the head trigger writes)
//   2  a sealed version cannot be UPDATEd (policy for the app role, guard trigger for everyone else)
//   3  a version cannot be DELETEd directly
//   4  a head INSERT writes v1, sealed
//   5  a version bump writes vN+1, sealed, from the transaction's source
//   6  an autosave (content change, no bump) sets head_dirty and writes no row
//   7  the lease holder amends the OPEN version; it stays open
//   8  a content write under a live lease that is not the writer's raises 55006
//   9  the phase going back to idle seals the open version (review outcome from the transaction)
//   10 a legacy head (version_no 0) is sealed as v1 `legacy` and the new content becomes v2
//   11 deleting the chat deletes its versions
//   12 deleting the head deletes its versions and the share_versions that pointed at them
//   13 a project member reads the versions of a project artifact; an ex-member does not
//   14 a share_versions row cannot be added outside the share's own transaction
//   15 a share_versions row must name a sealed version of the SAME artifact
//   16 the share read policy is an InitPlan id set, not a per-row function call
//
// Same harness as server/agents.rls.test.ts: a scratch database per deployment, the SP as a plain role bound by RLS.
// No local Postgres with pgvector -> skipped.
//
//   node --test server/db/artifactVersions.rls.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

import { migrateUp } from './migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './grants.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const MIGRATIONS = path.join(HERE, '..', 'migrations')

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
const ADMIN_DB = env.PGDATABASE || 'ai_prism'
const SUPERUSER = env.PGUSER
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const createdDbs: string[] = []
const createdRoles: string[] = []
const tmpDirs: string[] = []
let seq = 0

function opts(database: string, user: string = SUPERUSER) {
  return { host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 }
}

async function skipReason(): Promise<string | null> {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') {
    return `PGHOST=${env.PGHOST} is not local (set ISOLATION_TEST_ANY_HOST=1 to use another test server)`
  }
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
  const name = `av1_${kind}_${stamp}_${++seq}`
  await admin(`CREATE ROLE ${name} LOGIN PASSWORD '${env.PGPASSWORD}' ${extra}`)
  createdRoles.push(name)
  return name
}

async function scratchDb(owner: string) {
  const name = `av1_db_${stamp}_${++seq}`
  await admin(`CREATE DATABASE ${name} OWNER ${owner}`)
  createdDbs.push(name)
  await admin(`CREATE EXTENSION IF NOT EXISTS vector`, name)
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
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
})

interface Deployment { dep: string; sp: string; owner: string; db: string }

// A deployment the way the deploy runs it: the deployer prepares the owner hand-off, the SP migrates, the deployer grants the SP its DML.
async function deployment(): Promise<Deployment> {
  const dep = await role('dep', 'CREATEROLE')
  const sp = await role('sp')
  const owner = `av1_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = await scratchDb(dep)
  await as(db, dep, (c) => prepareOwnerHandoff(c, { role: sp, owner }))
  await as(db, sp, (c) => migrateUp(c, { log: quiet, ownerRole: owner }))
  await as(db, dep, (c) => applyAppGrants(c, { role: sp, owner } as any)) // any: JS option bag
  return { dep, sp, owner, db }
}

let sharedDeployment: Promise<Deployment> | null = null
const shared = () => (sharedDeployment ??= deployment())

type Settings = Record<string, string>

// One transaction as the SP with the app identity set the way withTx sets it, plus extra transaction-local settings (the lease and version
// settings server/artifactLease.ts withLeaseWrite sets in production).
async function asApp<T>(d: Deployment, email: string, fn: (c: pg.Client) => Promise<T>, settings: Settings = {}): Promise<T> {
  return as(d.db, d.sp, async (c) => {
    await c.query('BEGIN')
    try {
      await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true)`, [email])
      for (const [k, v] of Object.entries(settings)) await c.query(`SELECT set_config($1, $2, true)`, [k, v])
      const r = await fn(c)
      await c.query('COMMIT')
      return r
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {})
      throw e
    }
  })
}

// The outcome of fn as { code, message } (or null when it succeeded).
async function refused(d: Deployment, email: string, fn: (c: pg.Client) => Promise<unknown>, settings: Settings = {}) {
  try {
    await asApp(d, email, fn, settings)
    return null
  } catch (e) {
    return { code: (e as { code?: string }).code, message: (e as Error).message }
  }
}

const sup = (d: Deployment, sql: string, params: unknown[] = []) => as(d.db, SUPERUSER, (c) => c.query(sql, params))

const RUN = `${stamp}`
let mail = 0
const user = (n: string) => `av1-${n}-${RUN}-${++mail}@test.invalid`
const uuid = () => crypto.randomUUID()

async function mkChat(d: Deployment, email: string): Promise<number> {
  return asApp(d, email, async (c) => Number((await c.query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'chat', 'm') RETURNING id`, [email])).rows[0].id))
}
async function mkDeck(d: Deployment, email: string, sid: number, title = 'Deck', slides: unknown = [{ n: 1 }]): Promise<number> {
  return asApp(d, email, async (c) =>
    Number((await c.query(`INSERT INTO chat_decks (session_id, user_email, title, slides, meta) VALUES ($1, $2, $3, $4::jsonb, '{"format":"html"}') RETURNING id`, [sid, email, title, JSON.stringify(slides)])).rows[0].id)
  )
}
const versions = async (d: Deployment, kind: string, id: number) =>
  (await sup(d, `SELECT * FROM artifact_versions WHERE artifact_kind = $1 AND artifact_id = $2 ORDER BY version_no`, [kind, id])).rows
const head = async (d: Deployment, id: number) => (await sup(d, `SELECT * FROM chat_decks WHERE id = $1`, [id])).rows[0]

// A deck at v1 whose AI edit holds the lease with `claim`, and has persisted an open v2 (the item-15 shape).
async function openV2(d: Deployment, email: string, claim: string) {
  const sid = await mkChat(d, email)
  const id = await mkDeck(d, email, sid)
  await asApp(d, email, (c) =>
    c.query(`UPDATE chat_decks SET tweak_claim = $1::uuid, tweak_claim_until = now() + interval '120 seconds', version_phase = 'generating' WHERE id = $2`, [claim, id])
  )
  await asApp(
    d,
    email,
    (c) => c.query(`UPDATE chat_decks SET slides = '[{"n":2}]'::jsonb, version_no = version_no + 1 WHERE id = $1`, [id]),
    { 'app.artifact_claim': claim, 'app.version_source': 'chat_edit' }
  )
  return { sid, id }
}

// ---- tests -------------------------------------------------------------------------

test('1 a direct INSERT into artifact_versions is denied, for the app role and for the owner role', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const sid = await mkChat(d, a)
  const id = await mkDeck(d, a, sid)
  const ins = `INSERT INTO artifact_versions (artifact_kind, artifact_id, session_id, version_no, title, content, content_bytes, content_sha256, source, created_by, sealed_at)
               VALUES ('deck', $1, $2, 99, 'forged', '{}'::jsonb, 2, 'x', 'studio_save', $3, now())`
  const viaApp = await refused(d, a, (c) => c.query(ins, [id, sid, a]))
  assert.ok(viaApp, 'the app role cannot insert')
  assert.match(viaApp.message, /row-level security|permission denied/)
  // the owner role (the table owner), as a deployer who switched to it: FORCE row level security still binds it, and it is not inside a trigger
  const viaOwner = await as(d.db, d.dep, async (c) => {
    await c.query(`SET ROLE ${d.owner}`)
    await c.query(`SELECT set_config('app.user_email', $1, false)`, [a])
    return c.query(ins, [id, sid, a]).then(() => null, (e: Error) => e.message)
  })
  assert.ok(viaOwner, 'the owner role cannot insert either')
  assert.match(viaOwner, /row-level security/)
  assert.equal((await versions(d, 'deck', id)).length, 1, 'only the trigger-written v1 exists')
})

test('2 a sealed version cannot be UPDATEd: the app role matches no row, and the guard trigger raises for everybody else', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const id = await mkDeck(d, a, await mkChat(d, a))
  const n = await asApp(d, a, async (c) => (await c.query(`UPDATE artifact_versions SET title = 'rewritten', content = '{"slides":[]}'::jsonb WHERE artifact_kind = 'deck' AND artifact_id = $1`, [id])).rowCount)
  assert.equal(n, 0, 'no UPDATE policy admits a sealed row')
  // even a superuser (RLS bypassed) is stopped by the guard
  await assert.rejects(sup(d, `UPDATE artifact_versions SET title = 'rewritten' WHERE artifact_kind = 'deck' AND artifact_id = $1`, [id]), /sealed/i)
  assert.equal((await versions(d, 'deck', id))[0].title, 'Deck')
})

test('3 a version cannot be DELETEd directly', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const id = await mkDeck(d, a, await mkChat(d, a))
  const n = await asApp(d, a, async (c) => (await c.query(`DELETE FROM artifact_versions WHERE artifact_kind = 'deck' AND artifact_id = $1`, [id])).rowCount)
  assert.equal(n, 0, 'no DELETE policy admits the app role outside a trigger')
  assert.equal((await versions(d, 'deck', id)).length, 1)
})

test('4 a head INSERT writes v1, sealed, with the content and the author', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const id = await mkDeck(d, a, await mkChat(d, a), 'First', [{ n: 1 }, { n: 2 }])
  const [v1, ...rest] = await versions(d, 'deck', id)
  assert.equal(rest.length, 0)
  assert.equal(v1.version_no, 1)
  assert.equal(v1.source, 'chat_create')
  assert.equal(v1.title, 'First')
  assert.deepEqual(v1.content, { slides: [{ n: 1 }, { n: 2 }], meta: { format: 'html' } })
  assert.equal(v1.created_by, a)
  assert.ok(v1.sealed_at, 'sealed at creation')
  assert.equal(v1.review, 'none')
  assert.equal(v1.base_version_no, null)
  assert.ok(v1.content_bytes > 0 && /^[0-9a-f]{64}$/.test(v1.content_sha256))
  const h = await head(d, id)
  assert.equal(h.version_no, 1)
  assert.equal(h.head_dirty, false)
  assert.equal(h.version_phase, 'idle')
  assert.equal(h.superseded_by, null)
})

test('5 a version bump writes vN+1, sealed, with the source of the transaction and the base it was built on', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const id = await mkDeck(d, a, await mkChat(d, a))
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET slides = '[{"n":9}]'::jsonb, title = 'Second', version_no = version_no + 1 WHERE id = $1`, [id]), { 'app.version_source': 'studio_ai' })
  const vs = await versions(d, 'deck', id)
  assert.deepEqual(vs.map((v) => v.version_no), [1, 2])
  assert.equal(vs[1].source, 'studio_ai')
  assert.equal(vs[1].title, 'Second')
  assert.deepEqual(vs[1].content.slides, [{ n: 9 }])
  assert.equal(vs[1].base_version_no, 1)
  assert.ok(vs[1].sealed_at)
  assert.deepEqual(vs[0].content.slides, [{ n: 1 }], 'v1 is untouched')
  assert.equal((await head(d, id)).head_dirty, false)
  // an unknown source never reaches the CHECK as a user value: it falls back to studio_save
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET slides = '[{"n":10}]'::jsonb, version_no = version_no + 1 WHERE id = $1`, [id]), { 'app.version_source': 'forged' })
  assert.equal((await versions(d, 'deck', id))[2].source, 'studio_save')
})

test('6 an autosave (content change, no bump) sets head_dirty and writes no version', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const id = await mkDeck(d, a, await mkChat(d, a))
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET slides = '[{"n":3}]'::jsonb WHERE id = $1`, [id]))
  const h = await head(d, id)
  assert.equal(h.head_dirty, true)
  assert.equal(h.version_no, 1)
  assert.equal((await versions(d, 'deck', id)).length, 1)
  // a write that changes no content (a revision bump, a lease claim) does not dirty a clean head
  const id2 = await mkDeck(d, a, await mkChat(d, a))
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET revision = revision + 1 WHERE id = $1`, [id2]))
  assert.equal((await head(d, id2)).head_dirty, false)
  // a version may only stay or go up by one
  const skip = await refused(d, a, (c) => c.query(`UPDATE chat_decks SET version_no = version_no + 2 WHERE id = $1`, [id2]))
  assert.ok(skip)
  assert.equal((await head(d, id2)).version_no, 1)
})

test('7 the lease holder amends the open version: same row, still open', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const claim = uuid()
  const { id } = await openV2(d, a, claim)
  let vs = await versions(d, 'deck', id)
  assert.deepEqual(vs.map((v) => v.version_no), [1, 2])
  assert.equal(vs[1].sealed_at, null, 'v2 is open while the lease holds')
  assert.equal(vs[1].source, 'chat_edit')
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET slides = '[{"n":2,"fixed":true}]'::jsonb, version_phase = 'reviewing' WHERE id = $1`, [id]), {
    'app.artifact_claim': claim,
  })
  vs = await versions(d, 'deck', id)
  assert.equal(vs.length, 2, 'amended in place, no third row')
  assert.deepEqual(vs[1].content.slides, [{ n: 2, fixed: true }])
  assert.equal(vs[1].sealed_at, null, 'still open')
  const h = await head(d, id)
  assert.equal(h.head_dirty, false, 'amending an open version is not an unsaved draft')
  assert.equal(h.version_no, 2)
})

test('8 a content write under a live lease that is not the writer\'s raises 55006 (object_in_use), with no settings at all; only the holder and the V1-only legacy opt-out pass', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const claim = uuid()
  const sid = await mkChat(d, a)
  const id = await mkDeck(d, a, sid)
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET tweak_claim = $1::uuid, tweak_claim_until = now() + interval '120 seconds', version_phase = 'generating' WHERE id = $2`, [claim, id]))
  const write = (c: pg.Client) => c.query(`UPDATE chat_decks SET slides = '[{"n":7}]'::jsonb WHERE id = $1`, [id])
  const bare = await refused(d, a, write) // the gate is ON by default: a path that forgot every helper is refused
  assert.equal(bare?.code, '55006', 'no settings at all')
  assert.equal(bare?.message, 'the artifact is being edited', 'the message carries no content')
  const noClaim = await refused(d, a, write, { 'app.artifact_claim': '' })
  assert.equal(noClaim?.code, '55006', 'a manual save under the lease')
  const wrong = await refused(d, a, write, { 'app.artifact_claim': uuid() })
  assert.equal(wrong?.code, '55006', 'another holder\'s token')
  assert.deepEqual((await head(d, id)).slides, [{ n: 1 }], 'nothing was written')
  assert.equal(await refused(d, a, write, { 'app.artifact_claim': claim }), null, 'the holder writes')
  // 'legacy' is the V1-only opt-out of today\'s manual save and autosave statements (markLegacyWrite); versioning-v2 removes it
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET slides = '[{"n":1}]'::jsonb WHERE id = $1`, [id]))
    .then(() => assert.fail('control: still refused'), (e) => assert.equal(e.code, '55006'))
  assert.equal(await refused(d, a, write, { 'app.lease_gate': 'legacy' }), null, 'the legacy opt-out passes')
  assert.equal((await refused(d, a, (c) => c.query(`UPDATE chat_decks SET slides = '[{"n":8}]'::jsonb WHERE id = $1`, [id]), { 'app.lease_gate': 'on' }))?.code, '55006', "'on' is not an opt-out: only 'legacy' is")
  // a lapsed lease blocks nobody
  await sup(d, `UPDATE chat_decks SET tweak_claim_until = now() - interval '1 second' WHERE id = $1`, [id])
  assert.equal(await refused(d, a, write), null, 'lease lapsed')
})

test('9 the phase going back to idle seals the open version, with the review outcome of the transaction', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const claim = uuid()
  const { id } = await openV2(d, a, claim)
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET tweak_claim = NULL, tweak_claim_until = NULL, version_phase = 'idle' WHERE id = $1`, [id]), {
    'app.artifact_claim': claim,
    'app.version_review': 'fixed',
  })
  const vs = await versions(d, 'deck', id)
  assert.equal(vs.length, 2)
  assert.ok(vs[1].sealed_at, 'sealed')
  assert.equal(vs[1].review, 'fixed')
  assert.equal((await head(d, id)).version_phase, 'idle')
  // sealed is final: a later content write is a new version or a dirty head, never an amendment
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET slides = '[{"n":5}]'::jsonb WHERE id = $1`, [id]))
  assert.deepEqual((await versions(d, 'deck', id))[1].content.slides, [{ n: 2 }])
  assert.equal((await head(d, id)).head_dirty, true)
})

test('10 a legacy head (version_no 0) is sealed as v1 `legacy` and the new content becomes v2', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const legacy = async (title: string) => {
    const sid = await mkChat(d, a)
    // a row that predates the migration: no trigger ran, so no version and version_no 0
    return as(d.db, SUPERUSER, async (cl) => {
      await cl.query('BEGIN')
      await cl.query(`SET LOCAL session_replication_role = replica`)
      const r = await cl.query(`INSERT INTO chat_decks (session_id, user_email, title, slides, meta, version_no) VALUES ($1, $2, $3, '[{"n":1}]'::jsonb, '{}'::jsonb, 0) RETURNING id`, [sid, a, title])
      await cl.query('COMMIT')
      return Number(r.rows[0].id)
    })
  }
  const id = await legacy('Old')
  assert.equal((await versions(d, 'deck', id)).length, 0, 'a legacy row has no version row')
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET slides = '[{"n":2}]'::jsonb, version_no = 2 WHERE id = $1`, [id]), { 'app.version_source': 'chat_edit' })
  const vs = await versions(d, 'deck', id)
  assert.deepEqual(vs.map((v) => [v.version_no, v.source]), [[1, 'legacy'], [2, 'chat_edit']])
  assert.deepEqual(vs[0].content.slides, [{ n: 1 }], 'v1 is the content as it was before the edit')
  assert.deepEqual(vs[1].content.slides, [{ n: 2 }])
  // a legacy head sealed with no content change: v1 only
  const id2 = await legacy('Old2')
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET version_no = 1 WHERE id = $1`, [id2]))
  const vs2 = await versions(d, 'deck', id2)
  assert.deepEqual(vs2.map((v) => [v.version_no, v.source]), [[1, 'legacy']])
  // a legacy head autosaved with no bump keeps its past: v1 legacy is the old content, the head is a dirty draft on top of it
  const id3 = await legacy('Old3')
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET slides = '[{"n":3}]'::jsonb WHERE id = $1`, [id3]))
  const vs3 = await versions(d, 'deck', id3)
  assert.deepEqual(vs3.map((v) => [v.version_no, v.source]), [[1, 'legacy']])
  assert.deepEqual(vs3[0].content.slides, [{ n: 1 }])
  const h3 = await head(d, id3)
  assert.equal(h3.version_no, 1)
  assert.equal(h3.head_dirty, true)
})

test('11 deleting the chat deletes its versions', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const sid = await mkChat(d, a)
  const id = await mkDeck(d, a, sid)
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET slides = '[{"n":2}]'::jsonb, version_no = 2 WHERE id = $1`, [id]))
  assert.equal((await versions(d, 'deck', id)).length, 2)
  await asApp(d, a, (c) => c.query(`DELETE FROM chat_sessions WHERE id = $1`, [sid]))
  assert.equal((await sup(d, `SELECT count(*)::int AS n FROM artifact_versions WHERE session_id = $1`, [sid])).rows[0].n, 0)
  assert.equal((await sup(d, `SELECT count(*)::int AS n FROM chat_decks WHERE id = $1`, [id])).rows[0].n, 0)
})

// A snapshot share of one deck that lists `versionIds`, made the way POST /api/shares will: the share and its share_versions in ONE transaction.
async function shareVersions(d: Deployment, email: string, sid: number, deckId: number, versionIds: number[]) {
  return asApp(d, email, async (c) => {
    const s = await c.query(
      `INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at, snapshot)
       VALUES ($1, 'snapshot', 'artifact', $2, 'deck', $3, 'Deck', $4, now() + interval '7 days', '{"v":2,"versions":"ref"}'::jsonb) RETURNING id`,
      [crypto.randomUUID().replace(/-/g, '').slice(0, 22), sid, deckId, email]
    )
    const shareId = Number(s.rows[0].id)
    for (const v of versionIds) await c.query(`INSERT INTO share_versions (share_id, version_id) VALUES ($1, $2)`, [shareId, v])
    return shareId
  })
}

test('12 deleting the head deletes its versions and the share_versions that pointed at them', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const sid = await mkChat(d, a)
  const id = await mkDeck(d, a, sid)
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET slides = '[{"n":2}]'::jsonb, version_no = 2 WHERE id = $1`, [id]))
  const ids = (await versions(d, 'deck', id)).map((v) => Number(v.id))
  const shareId = await shareVersions(d, a, sid, id, ids)
  assert.equal((await sup(d, `SELECT count(*)::int AS n FROM share_versions WHERE share_id = $1`, [shareId])).rows[0].n, 2)
  await asApp(d, a, (c) => c.query(`DELETE FROM chat_decks WHERE id = $1`, [id]))
  assert.equal((await versions(d, 'deck', id)).length, 0, 'versions deleted with the head')
  assert.equal((await sup(d, `SELECT count(*)::int AS n FROM share_versions WHERE share_id = $1`, [shareId])).rows[0].n, 0, 'share_versions deleted with them')
})

test('13 a project member reads the versions of a project artifact; an ex-member and a stranger do not', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const member = user('member')
  const stranger = user('stranger')
  const pid = Number((await sup(d, `INSERT INTO projects (name, created_by) VALUES ('P', $1) RETURNING id`, [a])).rows[0].id)
  await sup(d, `INSERT INTO project_members (project_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, 'owner', $2), ($1, 'user', $3, 'view', $2) ON CONFLICT DO NOTHING`, [pid, a, member])
  const sid = Number((await sup(d, `INSERT INTO chat_sessions (user_email, title, model, project_id) VALUES ($1, 'pc', 'm', $2) RETURNING id`, [a, pid])).rows[0].id)
  const id = await mkDeck(d, a, sid)
  const read = (email: string) => asApp(d, email, async (c) => (await c.query(`SELECT version_no FROM artifact_versions WHERE artifact_kind = 'deck' AND artifact_id = $1`, [id])).rows.map((r) => r.version_no))
  assert.deepEqual(await read(a), [1], 'the author')
  assert.deepEqual(await read(member), [1], 'a project member')
  assert.deepEqual(await read(stranger), [], 'a stranger')
  await sup(d, `DELETE FROM project_members WHERE project_id = $1 AND principal = $2`, [pid, member])
  assert.deepEqual(await read(member), [], 'an ex-member')
})

test('14 a share_versions row cannot be added outside the share\'s own transaction (a share\'s version set is immutable)', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const sid = await mkChat(d, a)
  const id = await mkDeck(d, a, sid)
  await asApp(d, a, (c) => c.query(`UPDATE chat_decks SET slides = '[{"n":2}]'::jsonb, version_no = 2 WHERE id = $1`, [id]))
  const [v1, v2] = (await versions(d, 'deck', id)).map((v) => Number(v.id))
  const shareId = await shareVersions(d, a, sid, id, [v1!]) // the positive control: inside the share's transaction it is admitted
  assert.deepEqual((await sup(d, `SELECT version_id FROM share_versions WHERE share_id = $1`, [shareId])).rows.map((r) => Number(r.version_id)), [v1])
  const later = await refused(d, a, (c) => c.query(`INSERT INTO share_versions (share_id, version_id) VALUES ($1, $2)`, [shareId, v2]))
  assert.ok(later, 'a later transaction cannot widen the share')
  assert.match(later.message, /row-level security/)
  assert.equal((await sup(d, `SELECT count(*)::int AS n FROM share_versions WHERE share_id = $1`, [shareId])).rows[0].n, 1)
  // and nobody removes one: there is no DELETE policy
  const n = await asApp(d, a, async (c) => (await c.query(`DELETE FROM share_versions WHERE share_id = $1`, [shareId])).rowCount)
  assert.equal(n, 0)
})

test('15 a share_versions row must name a SEALED version of the SAME artifact, one the sharer may read', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  const b = user('b')
  const sid = await mkChat(d, a)
  const id = await mkDeck(d, a, sid)
  const otherId = await mkDeck(d, a, sid, 'Other')
  const [mine] = (await versions(d, 'deck', id)).map((v) => Number(v.id))
  const [other] = (await versions(d, 'deck', otherId)).map((v) => Number(v.id))
  const crossArtifact = await refused(d, a, async (c) => {
    const s = await c.query(
      `INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at, snapshot)
       VALUES ($1, 'snapshot', 'artifact', $2, 'deck', $3, 'Deck', $4, now() + interval '7 days', '{"v":2,"versions":"ref"}'::jsonb) RETURNING id`,
      [crypto.randomUUID().replace(/-/g, '').slice(0, 22), sid, id, a]
    )
    await c.query(`INSERT INTO share_versions (share_id, version_id) VALUES ($1, $2)`, [s.rows[0].id, other])
  })
  assert.ok(crossArtifact, 'a version of another artifact is refused')
  assert.match(crossArtifact.message, /row-level security/)
  // an open version is refused
  const claim = uuid()
  const open = await openV2(d, a, claim)
  const openVersion = Number((await versions(d, 'deck', open.id)).find((v) => v.sealed_at === null)!.id)
  const unsealed = await refused(d, a, async (c) => {
    const s = await c.query(
      `INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at, snapshot)
       VALUES ($1, 'snapshot', 'artifact', $2, 'deck', $3, 'Deck', $4, now() + interval '7 days', '{"v":2,"versions":"ref"}'::jsonb) RETURNING id`,
      [crypto.randomUUID().replace(/-/g, '').slice(0, 22), open.sid, open.id, a]
    )
    await c.query(`INSERT INTO share_versions (share_id, version_id) VALUES ($1, $2)`, [s.rows[0].id, openVersion])
  })
  assert.ok(unsealed, 'an open version cannot be shared')
  // the control: the right version of the right artifact, sealed, goes through
  const ok = await shareVersions(d, a, sid, id, [mine!])
  assert.ok(ok > 0)
  // somebody else's share is not mine to fill: a stranger cannot attach a version to the sharer's share, even in a transaction of his own
  const bShare = await refused(d, b, async (c) => {
    await c.query(`INSERT INTO share_versions (share_id, version_id) VALUES ($1, $2)`, [ok, mine])
  })
  assert.ok(bShare, 'a stranger cannot attach versions to anyone\'s share')
})

test('16 the share read policy is an InitPlan id set, not a per-row function call', { skip: SKIP }, async () => {
  const d = await shared()
  const a = user('a')
  await mkDeck(d, a, await mkChat(d, a))
  const pol = (await sup(d, `SELECT pg_get_expr(polqual, polrelid) AS q FROM pg_policy WHERE polrelid = 'ai_prism.artifact_versions'::regclass AND polname = 'aipv_share_read'`)).rows[0]
  assert.match(pol.q, /\( SELECT (ai_prism\.)?aip_my_shared_version_ids\(\)/, 'the policy wraps the id set in a scalar subquery')
  const plan = await asApp(d, a, async (c) => (await c.query(`EXPLAIN (VERBOSE, COSTS OFF) SELECT id FROM artifact_versions WHERE artifact_kind = 'deck'`)).rows.map((r) => r['QUERY PLAN']).join('\n'))
  assert.match(plan, /InitPlan/, plan)
  assert.equal((plan.match(/aip_my_shared_version_ids/g) || []).length, 1, 'the function is evaluated once per statement\n' + plan)
})
