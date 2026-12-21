// v2-scope versioning-v7: the owner-run backfill of artifact versions (`node scripts/migrate.mjs backfill-artifact-versions [--apply|--undo]`),
// proven against a real Postgres on a scratch database. Design: .kilobrain/v2-scope/design-versioning.md §3.4 B, §5 item 3, §12 deltas (c) and (d).
//
//   1  a dry run is the default: it reports counts and writes nothing
//   2  apply: a 3-row chain becomes v1..v3 on the newest row (source backfill), the older rows are linked (superseded_by), never merged or deleted
//   3  apply is idempotent: a second run does 0 writes and changes nothing
//   4  a message whose artifact tool calls and artifact blocks differ in count is skipped (reported), its rows stay unlinked
//   5  a lazily versioned leaf (newest row already has versions) is only marked: the older row is linked, nothing is renumbered or copied
//   6  a legacy-sealed row (delta d: version_no 1, head_dirty, v1 `legacy`) counts as versioned and is never renumbered
//   7  a chain whose head holds a live lease is skipped and reported; the lease and the rows are untouched and the command never sets a lease opt-out
//   8  every remaining version_no = 0 row gets v1 = head
//   9  undo clears superseded_by, deletes the backfill versions and restores the pre-apply state; a second undo does 0 writes
//  10  undo keeps a head that already has a version of its own (made after the apply) or whose backfill version a share lists
//  11  it refuses without owner rights, changing nothing
//  12  it logs and reports counts only: no artifact content, no title
//  13  an edge to an artifact of another chat, or to a missing row, is dropped (reported); there is no title heuristic
//
//   PGPORT=<port> node --test server/db/backfillArtifactVersions.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

import { migrateUp } from './migrate.ts'
import { applyAppGrants, prepareOwnerHandoff } from './grants.ts'
import { BACKFILL_TABLES, backfillArtifactVersions } from './backfillArtifactVersions.ts'
import type { Hooks } from './backfillArtifactVersions.ts'
import { requirePgPort } from '../../tests/helpers/requirePgPort.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

const env = process.env
env.PGHOST ||= '127.0.0.1'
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
let seq = 0

function opts(database: string, user: string = SUPERUSER) {
  return { host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 }
}

async function skipReason(): Promise<string | null> {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string; message?: string }).code || (e as Error).message})`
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
  const name = `av7_${kind}_${stamp}_${++seq}`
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
after(async () => {
  if (SKIP) return
  for (const db of createdDbs) {
    await admin(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid()`).catch(() => {})
    await admin(`DROP DATABASE IF EXISTS ${db}`).catch(() => {})
  }
  for (const r of createdRoles.reverse()) await admin(`DROP ROLE IF EXISTS ${r}`).catch(() => {})
})

const quiet = { log() {}, warn() {}, info() {}, error() {}, debug() {} }
interface Deployment { dep: string; sp: string; owner: string; db: string }

// A deployment the way the deploy runs it; the deployer may act as the owner role (what `migrate.mjs` runs as).
async function deployment(): Promise<Deployment> {
  const dep = await role('dep', 'CREATEROLE')
  const sp = await role('sp')
  const owner = `av7_owner_${stamp}_${++seq}`
  createdRoles.push(owner)
  const db = `av7_db_${stamp}_${++seq}`
  await admin(`CREATE DATABASE ${db} OWNER ${dep}`)
  createdDbs.push(db)
  await admin(`CREATE EXTENSION IF NOT EXISTS vector`, db)
  await as(db, dep, (c) => prepareOwnerHandoff(c, { role: sp, owner }))
  await as(db, sp, (c) => migrateUp(c, { log: quiet, ownerRole: owner }))
  await as(db, dep, (c) => applyAppGrants(c, { role: sp, owner } as any)) // any: JS option bag
  await admin(`GRANT ${owner} TO ${dep} WITH ADMIN OPTION, SET TRUE`, db)
  return { dep, sp, owner, db }
}
// each test gets its own deployment: the backfill is database-wide, so tests must not see each other's rows
const fresh = () => deployment()

const sup = (d: Deployment, sql: string, params: unknown[] = []) => as(d.db, SUPERUSER, (c) => c.query(sql, params))
// seeding legacy rows needs the head triggers off (an INSERT is forced to version_no = 1 otherwise): replica role, superuser only
const seed = (d: Deployment, sql: string, params: unknown[] = []) =>
  as(d.db, SUPERUSER, async (c) => {
    await c.query(`SET session_replication_role = replica`)
    return c.query(sql, params)
  })
const backfill = (d: Deployment, mode: 'dry-run' | 'apply' | 'undo', log: { log: (...a: unknown[]) => void } = quiet, hooks?: Hooks) =>
  as(d.db, d.dep, (c) => backfillArtifactVersions(c, { mode, owner: d.owner, log, hooks }))

async function asApp<T>(d: Deployment, email: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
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

let mail = 0
const user = () => `av7-${++mail}-${stamp}@test.invalid`
const mkChat = async (d: Deployment, email: string) => Number((await seed(d, `INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'chat', 'm') RETURNING id`, [email])).rows[0].id)
// a LEGACY deck (version_no 0, no version row), the content marked by `tag`
const legacyDeck = async (d: Deployment, email: string, sid: number, title: string, tag: string) =>
  Number((await seed(d, `INSERT INTO chat_decks (session_id, user_email, title, slides, meta) VALUES ($1, $2, $3, $4::jsonb, '{"format":"html"}') RETURNING id`, [sid, email, title, JSON.stringify([{ html: tag }])])).rows[0].id)
// a message whose tool trace holds `calls` ([tool, args]) and whose blocks carry the stamped `ids` ('deck:12')
async function mkMessage(d: Deployment, sid: number, calls: Array<[string, Record<string, unknown>]>, ids: string[]) {
  const blocks = ids.map((s) => {
    const [kind, id] = s.split(':')
    return kind === 'deck' ? { type: 'deck-html', deckId: id, title: 'x', slides: ['<section>x</section>'] } : { type: kind, [`${kind}Id`]: id }
  })
  const m = await seed(d, `INSERT INTO chat_messages (session_id, role, content, blocks) VALUES ($1, 'assistant', 'answer', $2::jsonb) RETURNING id`, [sid, JSON.stringify(blocks)])
  const mid = Number(m.rows[0].id)
  let n = 0
  for (const [tool, args] of calls) {
    await seed(d, `INSERT INTO chat_tool_calls (message_id, seq, tool_name, arguments, status) VALUES ($1, $2, $3, $4::jsonb, 'ok')`, [mid, n++, tool, JSON.stringify(args)])
  }
  return mid
}

// the observable state of every artifact row and version, for before/after comparisons
async function snapshot(d: Deployment) {
  const heads = (await sup(d, `SELECT id, version_no, head_dirty, superseded_by, version_phase, title, slides, tweak_claim, tweak_claim_until FROM chat_decks ORDER BY id`)).rows
  const versions = (await sup(d, `SELECT artifact_kind, artifact_id, version_no, title, source, sealed_at IS NOT NULL AS sealed FROM artifact_versions ORDER BY artifact_kind, artifact_id, version_no`)).rows
  return JSON.stringify({ heads, versions })
}
const versionsOf = async (d: Deployment, id: number) => (await sup(d, `SELECT * FROM artifact_versions WHERE artifact_kind = 'deck' AND artifact_id = $1 ORDER BY version_no`, [id])).rows
const headOf = async (d: Deployment, id: number) => (await sup(d, `SELECT * FROM chat_decks WHERE id = $1`, [id])).rows[0]

async function waitFor(condition: () => Promise<boolean>, what: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for ${what}`)
}

function pauseAfterQuery(client: pg.Client, target: string) {
  let resume!: () => void
  let reached!: () => void
  const gate = new Promise<void>((resolve) => (resume = resolve))
  const paused = new Promise<void>((resolve) => (reached = resolve))
  const wrapped = {
    query: async (sql: string, params?: unknown[]) => {
      const result = await client.query(sql, params as any)
      if (sql === target) {
        reached()
        await gate
      }
      return result
    },
  }
  return { client: wrapped as any, paused, resume }
}

// After `target`, the command's own connection asks for an advisory lock another session holds: it WAITS on a lock (observable in pg_stat_activity),
// so a cancel or a terminate lands while the head triggers are off, with no sleeping.
const ADVISORY_KEY = 7_000_001
function blockAfterQuery(client: pg.Client, target: string) {
  let reached!: () => void
  const paused = new Promise<void>((resolve) => (reached = resolve))
  const wrapped = {
    query: async (sql: string, params?: unknown[]) => {
      const result = await client.query(sql, params as any)
      if (sql === target) {
        reached()
        await client.query(`SELECT pg_advisory_lock(${ADVISORY_KEY})`)
      }
      return result
    },
  }
  return { client: wrapped as any, paused }
}
async function holdAdvisory(d: Deployment) {
  const holder = new pg.Client(opts(d.db, SUPERUSER))
  await holder.connect()
  await holder.query(`SELECT pg_advisory_lock(${ADVISORY_KEY})`)
  return holder
}

// A: create_deck -> A, update_deck(A) -> B, update_deck(B) -> C (the newest). All three rows legacy.
async function threeRowChain(d: Deployment, email = user()) {
  const sid = await mkChat(d, email)
  const a = await legacyDeck(d, email, sid, 'TITLE-A-secret', 'content-A-secret')
  const b = await legacyDeck(d, email, sid, 'TITLE-B-secret', 'content-B-secret')
  const c = await legacyDeck(d, email, sid, 'TITLE-C-secret', 'content-C-secret')
  await mkMessage(d, sid, [['create_deck', { title: 'TITLE-A-secret', slides: [{ headline: 'h' }] }]], [`deck:${a}`])
  await mkMessage(d, sid, [['update_deck', { deck_id: String(a), title: 'TITLE-B-secret' }]], [`deck:${b}`])
  await mkMessage(d, sid, [['update_deck', { deck_id: String(b), title: 'TITLE-C-secret' }]], [`deck:${c}`])
  return { email, sid, a, b, c }
}

test('1 a dry run is the default: it reports counts and writes nothing', { skip: SKIP }, async () => {
  const d = await fresh()
  const { c } = await threeRowChain(d)
  const before = await snapshot(d)
  const r = await backfill(d, 'dry-run')
  assert.equal(r.mode, 'dry-run')
  assert.equal(r.chains, 1)
  assert.equal(r.olderRowsToLink, 2)
  assert.equal(r.versionsToWrite, 3)
  assert.equal(r.headsToSeal, 1)
  assert.equal(r.writes, 0)
  assert.equal(await snapshot(d), before, 'nothing changed')
  assert.equal((await headOf(d, c)).version_no, 0)
})

test('2 apply: a 3-row chain becomes v1..v3 on the newest row, the older rows are linked, never merged or deleted', { skip: SKIP }, async () => {
  const d = await fresh()
  const { a, b, c } = await threeRowChain(d)
  const r = await backfill(d, 'apply')
  assert.equal(r.mode, 'apply')
  assert.equal(r.chains, 1)
  assert.equal(r.versionsToWrite, 3)
  assert.ok(Number(r.writes) > 0)
  const vs = await versionsOf(d, c)
  assert.deepEqual(vs.map((v) => [v.version_no, v.source, v.sealed_at !== null]), [[1, 'backfill', true], [2, 'backfill', true], [3, 'backfill', true]])
  assert.deepEqual(vs.map((v) => v.content.slides[0].html), ['content-A-secret', 'content-B-secret', 'content-C-secret'])
  assert.deepEqual(vs.map((v) => v.title), ['TITLE-A-secret', 'TITLE-B-secret', 'TITLE-C-secret'])
  assert.deepEqual(vs.map((v) => v.base_version_no), [null, 1, 2])
  const hc = await headOf(d, c)
  assert.equal(hc.version_no, 3)
  assert.equal(hc.head_dirty, false)
  for (const old of [a, b]) {
    const h = await headOf(d, old)
    assert.equal(Number(h.superseded_by), c, 'linked to the newest row')
    assert.equal(h.version_no, 0, 'an older row keeps its own content and number')
  }
  assert.equal((await headOf(d, a)).slides[0].html, 'content-A-secret', 'not merged')
  assert.equal((await versionsOf(d, a)).length, 0)
})

test('3 apply is idempotent: a second run does 0 writes and changes nothing', { skip: SKIP }, async () => {
  const d = await fresh()
  await threeRowChain(d)
  await backfill(d, 'apply')
  const before = await snapshot(d)
  const r = await backfill(d, 'apply')
  assert.equal(r.writes, 0)
  assert.equal(r.chains, 0)
  assert.equal(r.versionsToWrite, 0)
  assert.equal(r.headsToSeal, 0)
  assert.equal(await snapshot(d), before)
})

test('4 a message whose tool calls and artifact blocks differ in count is skipped and reported; its rows stay unlinked', { skip: SKIP }, async () => {
  const d = await fresh()
  const email = user()
  const sid = await mkChat(d, email)
  const a = await legacyDeck(d, email, sid, 'T-a', 'a')
  const b = await legacyDeck(d, email, sid, 'T-b', 'b')
  // two update calls for one stamped block: no way to know which produced it
  await mkMessage(d, sid, [['update_deck', { deck_id: String(a) }], ['update_deck', { deck_id: String(b) }]], [`deck:${b}`])
  const r = await backfill(d, 'apply')
  assert.equal(r.skippedMessages, 1)
  assert.equal(r.chains, 0)
  assert.equal((await headOf(d, a)).superseded_by, null)
  assert.equal((await headOf(d, b)).superseded_by, null)
  // both are plain legacy rows: v1 = head
  assert.equal((await headOf(d, a)).version_no, 1)
  assert.equal((await headOf(d, b)).version_no, 1)
})

test('5 a lazily versioned leaf is only marked: the older row is linked, nothing is renumbered or copied', { skip: SKIP }, async () => {
  const d = await fresh()
  const email = user()
  const sid = await mkChat(d, email)
  const x = await legacyDeck(d, email, sid, 'X', 'x')
  // Y is created through the app after the upgrade: the trigger gives it version 1 and its v1 row
  const y = await asApp(d, email, async (c) =>
    Number((await c.query(`INSERT INTO chat_decks (session_id, user_email, title, slides, meta) VALUES ($1, $2, 'Y', '[{"html":"y"}]'::jsonb, '{}'::jsonb) RETURNING id`, [sid, email])).rows[0].id)
  )
  await mkMessage(d, sid, [['update_deck', { deck_id: String(x) }]], [`deck:${y}`])
  const yBefore = await versionsOf(d, y)
  assert.equal(yBefore.length, 1)
  const r = await backfill(d, 'apply')
  assert.equal(r.chains, 1)
  assert.equal(r.linkOnlyChains, 1)
  assert.equal(Number((await headOf(d, x)).superseded_by), y)
  assert.equal((await headOf(d, y)).version_no, 1, 'never renumbered')
  assert.deepEqual((await versionsOf(d, y)).map((v) => [v.version_no, v.source]), [[1, 'chat_create']], 'nothing copied onto it')
  assert.equal((await versionsOf(d, x)).length, 0)
})

test('6 a legacy-sealed row (delta d) counts as versioned and is never renumbered', { skip: SKIP }, async () => {
  const d = await fresh()
  const email = user()
  const sid = await mkChat(d, email)
  const x = await legacyDeck(d, email, sid, 'X', 'x')
  const y = await legacyDeck(d, email, sid, 'Y', 'y')
  // Y's first edit without a bump: the head trigger seals the old content as v1 `legacy` and the head becomes version 1, dirty
  await asApp(d, email, (c) => c.query(`UPDATE chat_decks SET slides = '[{"html":"y2"}]'::jsonb WHERE id = $1`, [y]))
  const h = await headOf(d, y)
  assert.equal(h.version_no, 1)
  assert.equal(h.head_dirty, true)
  await mkMessage(d, sid, [['update_deck', { deck_id: String(x) }]], [`deck:${y}`])
  const r = await backfill(d, 'apply')
  assert.equal(r.linkOnlyChains, 1)
  const after = await headOf(d, y)
  assert.equal(after.version_no, 1)
  assert.equal(after.head_dirty, true, 'the draft flag is untouched')
  assert.deepEqual((await versionsOf(d, y)).map((v) => [v.version_no, v.source]), [[1, 'legacy']])
  assert.equal(Number((await headOf(d, x)).superseded_by), y)
  // and a standalone legacy-sealed row is not "remaining version_no = 0" work
  assert.equal((await backfill(d, 'apply')).writes, 0)
})

test('7 a chain whose head holds a live lease is skipped and reported; the command never sets a lease opt-out', { skip: SKIP }, async () => {
  const d = await fresh()
  const { a, b, c } = await threeRowChain(d)
  await seed(d, `UPDATE chat_decks SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '300 seconds', version_phase = 'generating' WHERE id = $1`, [c])
  const before = await snapshot(d)
  const r = await backfill(d, 'apply')
  assert.equal(r.skippedLeasedChains, 1)
  assert.equal(r.chains, 0)
  assert.equal(await snapshot(d), before, 'rows, versions and the lease are untouched')
  for (const id of [a, b, c]) assert.equal((await headOf(d, id)).version_no, 0)
  // once the lease lapses the next run does the work
  await seed(d, `UPDATE chat_decks SET tweak_claim_until = now() - interval '1 second' WHERE id = $1`, [c])
  const r2 = await backfill(d, 'apply')
  assert.equal(r2.chains, 1)
  assert.equal((await headOf(d, c)).version_no, 3)
  // that the command never sets a lease opt-out is enforced for the whole of server/ by versioning-v2's scan (server/domains/artifacts/artifactLease.test.ts)
})

test('8 every remaining version_no = 0 row gets v1 = head', { skip: SKIP }, async () => {
  const d = await fresh()
  const email = user()
  const sid = await mkChat(d, email)
  const lone = await legacyDeck(d, email, sid, 'Lone', 'lone')
  const sheet = Number((await seed(d, `INSERT INTO chat_spreadsheets (session_id, user_email, title, spec) VALUES ($1, $2, 'S', '{"sheets":[]}'::jsonb) RETURNING id`, [sid, email])).rows[0].id)
  const doc = Number((await seed(d, `INSERT INTO chat_documents (session_id, user_email, title, markdown) VALUES ($1, $2, 'D', '# hi') RETURNING id`, [sid, email])).rows[0].id)
  const r = await backfill(d, 'apply')
  assert.equal(r.headsToSeal, 3)
  assert.deepEqual((await versionsOf(d, lone)).map((v) => [v.version_no, v.source, v.created_by]), [[1, 'backfill', email]])
  assert.equal((await headOf(d, lone)).version_no, 1)
  const sv = (await sup(d, `SELECT version_no, content FROM artifact_versions WHERE artifact_kind = 'spreadsheet' AND artifact_id = $1`, [sheet])).rows
  assert.deepEqual(sv.map((v) => [v.version_no, v.content]), [[1, { spec: { sheets: [] } }]])
  const dv = (await sup(d, `SELECT version_no, content FROM artifact_versions WHERE artifact_kind = 'document' AND artifact_id = $1`, [doc])).rows
  assert.deepEqual(dv.map((v) => [v.version_no, v.content]), [[1, { markdown: '# hi' }]])
  assert.equal((await sup(d, `SELECT version_no FROM chat_spreadsheets WHERE id = $1`, [sheet])).rows[0].version_no, 1)
})

test('9 undo clears superseded_by, deletes the backfill versions and restores the pre-apply state; a second undo does 0 writes', { skip: SKIP }, async () => {
  const d = await fresh()
  await threeRowChain(d)
  const email = user()
  const sid = await mkChat(d, email)
  await legacyDeck(d, email, sid, 'Lone', 'lone')
  const before = await snapshot(d)
  await backfill(d, 'apply')
  assert.notEqual(await snapshot(d), before)
  const r = await backfill(d, 'undo')
  assert.equal(r.mode, 'undo')
  assert.ok(Number(r.writes) > 0)
  assert.equal(await snapshot(d), before, 'the pre-apply state, exactly')
  assert.equal((await backfill(d, 'undo')).writes, 0)
  // and the apply can run again after an undo
  assert.equal((await backfill(d, 'apply')).chains, 1)
})

test('10 undo keeps a head that has a version of its own, or whose backfill version a share lists', { skip: SKIP }, async () => {
  const d = await fresh()
  const { a, c, email, sid } = await threeRowChain(d)
  await backfill(d, 'apply')
  // a later edit through the app: v4 (studio_save) on top of the backfilled v1..v3
  await asApp(d, email, (c2) => c2.query(`UPDATE chat_decks SET slides = '[{"html":"edited"}]'::jsonb, version_no = version_no + 1 WHERE id = $1`, [c]))
  const lone = await legacyDeck(d, email, sid, 'Lone', 'lone')
  await backfill(d, 'apply')
  const r = await backfill(d, 'undo')
  assert.equal(r.keptHeads, 1, 'the chain head with a version of its own is kept')
  assert.equal((await versionsOf(d, c)).length, 4, 'no hole in its numbering')
  assert.equal(Number((await headOf(d, a)).superseded_by), c, 'its chain stays linked')
  assert.equal((await headOf(d, lone)).version_no, 0, 'the untouched lone row is restored')
  assert.equal((await versionsOf(d, lone)).length, 0)
})

test('11 it refuses without owner rights, changing nothing', { skip: SKIP }, async () => {
  const d = await fresh()
  await threeRowChain(d)
  const before = await snapshot(d)
  // the app role is not a member of the owner role (the hand-off is closed)
  await assert.rejects(
    as(d.db, d.sp, (c) => backfillArtifactVersions(c, { mode: 'apply', owner: d.owner, log: quiet })),
    /does not own/
  )
  assert.equal(await snapshot(d), before)
})

test('12 it logs and reports counts only: no artifact content, no title', { skip: SKIP }, async () => {
  const d = await fresh()
  await threeRowChain(d)
  const lines: string[] = []
  const log = { log: (...a: unknown[]) => void lines.push(a.map(String).join(' ')), warn: (...a: unknown[]) => void lines.push(a.map(String).join(' ')) }
  const seen: unknown[] = []
  for (const mode of ['dry-run', 'apply', 'undo'] as const) seen.push(await backfill(d, mode, log))
  const all = JSON.stringify(seen) + lines.join('\n')
  assert.ok(!/secret/.test(all), 'no title or content in the report or the log')
  for (const r of seen) for (const v of Object.values(r as Record<string, unknown>)) assert.ok(typeof v === 'number' || typeof v === 'string')
})

test('13 an edge to another chat or a missing row is dropped and reported; there is no title heuristic', { skip: SKIP }, async () => {
  const d = await fresh()
  const email = user()
  const s1 = await mkChat(d, email)
  const s2 = await mkChat(d, email)
  const a = await legacyDeck(d, email, s1, 'Same title', 'a')
  const b = await legacyDeck(d, email, s2, 'Same title', 'b')
  const c = await legacyDeck(d, email, s2, 'Same title', 'c')
  await mkMessage(d, s2, [['update_deck', { deck_id: String(a) }]], [`deck:${b}`]) // a is in another chat
  await mkMessage(d, s2, [['update_deck', { deck_id: '999999999' }]], [`deck:${c}`]) // no such row
  const r = await backfill(d, 'apply')
  assert.equal(r.chains, 0)
  assert.equal(r.droppedEdges, 2)
  for (const id of [a, b, c]) assert.equal((await headOf(d, id)).superseded_by, null, 'identical titles link nothing')
})

test('14 undo keeps a head whose backfill version a share lists (a share must not lose a version)', { skip: SKIP }, async () => {
  const d = await fresh()
  const { a, c, email, sid } = await threeRowChain(d)
  await backfill(d, 'apply')
  const share = await sup(
    d,
    `INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at, snapshot)
     VALUES (substr(md5(random()::text), 1, 22), 'snapshot', 'artifact', $1, 'deck', $2, 'share', $3, now() + interval '1 day', '{"v":2}'::jsonb) RETURNING id`,
    [sid, c, email]
  )
  const v1 = (await sup(d, `SELECT id FROM artifact_versions WHERE artifact_kind = 'deck' AND artifact_id = $1 AND version_no = 1`, [c])).rows[0].id
  await sup(d, `INSERT INTO share_versions (share_id, version_id) VALUES ($1, $2)`, [share.rows[0].id, v1])
  const r = await backfill(d, 'undo')
  assert.equal(r.keptHeads, 1)
  assert.equal((await versionsOf(d, c)).length, 3)
  assert.equal(Number((await headOf(d, a)).superseded_by), c)
  assert.equal((await sup(d, `SELECT count(*)::int AS n FROM share_versions`)).rows[0].n, 1)
})

test('18 an error after trigger disable rolls the trigger states and FORCE RLS back', { skip: SKIP }, async () => {
  const d = await fresh()
  await threeRowChain(d)
  const before = await snapshot(d)
  await sup(d, `ALTER TABLE ai_prism.chat_decks ADD CONSTRAINT av7_force_error CHECK (version_no = 0)`)
  try {
    await assert.rejects(backfill(d, 'apply'), /av7_force_error/)
  } finally {
    await sup(d, `ALTER TABLE ai_prism.chat_decks DROP CONSTRAINT av7_force_error`)
  }
  const triggerStates = await sup(
    d,
    `SELECT tgname, tgenabled FROM pg_trigger
      WHERE tgname = ANY ($1::text[]) AND NOT tgisinternal`,
    [['aipv_head_before', 'aipv_head_after']]
  )
  assert.equal(triggerStates.rows.length, 6)
  assert.ok(triggerStates.rows.every((t) => t.tgenabled === 'O'), 'all six head triggers are enabled')
  const forceStates = await sup(
    d,
    `SELECT relname, relforcerowsecurity FROM pg_class
      WHERE relnamespace = to_regnamespace('ai_prism') AND relname = ANY ($1::text[])`,
    [BACKFILL_TABLES]
  )
  assert.equal(forceStates.rows.length, BACKFILL_TABLES.length)
  assert.ok(forceStates.rows.every((t) => t.relforcerowsecurity), 'all tables retain FORCE ROW LEVEL SECURITY')
  assert.equal(await snapshot(d), before, 'the failed write and earlier version inserts were rolled back')
})

test('19 dry run holds table locks until rollback, blocking an app read', { skip: SKIP }, async () => {
  const d = await fresh()
  const { email } = await threeRowChain(d)
  const command = new pg.Client(opts(d.db, d.dep))
  await command.connect()
  const pause = pauseAfterQuery(command, 'ALTER TABLE ai_prism.chat_tool_calls NO FORCE ROW LEVEL SECURITY')
  const run = backfillArtifactVersions(pause.client, { mode: 'dry-run', owner: d.owner, log: quiet })
  let app: pg.Client | undefined
  let blockedRead: Promise<unknown> | undefined
  try {
    await pause.paused
    app = new pg.Client(opts(d.db, d.sp))
    await app.connect()
    await app.query(`SELECT set_config('app.user_email', $1, false)`, [email])
    const pid = Number((await app.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid)
    blockedRead = app.query(`SELECT count(*) FROM ai_prism.chat_decks`)
    await waitFor(async () => {
      const activity = await sup(d, `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [pid])
      return activity.rows[0]?.wait_event_type === 'Lock'
    }, 'the app read to wait on the dry-run table lock')
    pause.resume()
    const report = await run
    await blockedRead
    assert.equal(report.writes, 0)
    assert.equal(report.chains, 1)
  } finally {
    pause.resume()
    await run.catch(() => {})
    await blockedRead?.catch(() => {})
    await app?.end().catch(() => {})
    await command.end().catch(() => {})
  }
})

test('20 an app write waits while head triggers are disabled inside apply', { skip: SKIP }, async () => {
  const d = await fresh()
  const { email } = await threeRowChain(d)
  const command = new pg.Client(opts(d.db, d.dep))
  await command.connect()
  const pause = pauseAfterQuery(command, 'ALTER TABLE ai_prism.chat_documents DISABLE TRIGGER aipv_head_after')
  const run = backfillArtifactVersions(pause.client, { mode: 'apply', owner: d.owner, log: quiet })
  let app: pg.Client | undefined
  let blockedWrite: Promise<unknown> | undefined
  try {
    await pause.paused
    const triggers = await command.query(
      `SELECT count(*)::int AS n FROM pg_trigger
        WHERE tgname IN ('aipv_head_before', 'aipv_head_after') AND tgenabled <> 'O' AND NOT tgisinternal`
    )
    assert.equal(triggers.rows[0].n, 6)
    app = new pg.Client(opts(d.db, d.sp))
    await app.connect()
    await app.query(`SELECT set_config('app.user_email', $1, false)`, [email])
    const pid = Number((await app.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid)
    blockedWrite = app.query(`UPDATE ai_prism.chat_decks SET title = title WHERE false`)
    await waitFor(async () => {
      const activity = await sup(d, `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [pid])
      return activity.rows[0]?.wait_event_type === 'Lock'
    }, 'the app write to wait while the head triggers are disabled')
    pause.resume()
    const report = await run
    const writeResult = (await blockedWrite) as { rowCount?: number }
    assert.ok(Number(report.writes) > 0)
    assert.equal(writeResult.rowCount, 0)
  } finally {
    pause.resume()
    await run.catch(() => {})
    await blockedWrite?.catch(() => {})
    await app?.end().catch(() => {})
    await command.end().catch(() => {})
  }
})

test('21 statement cancellation after trigger disable rolls the transaction and trigger states back', { skip: SKIP }, async () => {
  const d = await fresh()
  await threeRowChain(d)
  const before = await snapshot(d)
  const command = new pg.Client(opts(d.db, d.dep))
  await command.connect()
  const pid = Number((await command.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid)
  const holder = await holdAdvisory(d)
  const pause = blockAfterQuery(command, 'ALTER TABLE ai_prism.chat_documents DISABLE TRIGGER aipv_head_after')
  const run = backfillArtifactVersions(pause.client, { mode: 'apply', owner: d.owner, log: quiet })
  const outcome = run.then(
    () => new Error('expected the cancelled backfill to reject'),
    (error) => error as Error
  )
  try {
    await pause.paused
    await waitFor(async () => {
      const activity = await sup(d, `SELECT wait_event FROM pg_stat_activity WHERE pid = $1`, [pid])
      return activity.rows[0]?.wait_event === 'advisory'
    }, 'the command to reach its cancellable statement with head triggers disabled')
    await sup(d, `SELECT pg_cancel_backend($1)`, [pid])
    assert.match((await outcome).message, /canceling statement due to user request/)
    const triggerStates = await sup(
      d,
      `SELECT tgenabled FROM pg_trigger WHERE tgname = ANY ($1::text[]) AND NOT tgisinternal`,
      [['aipv_head_before', 'aipv_head_after']]
    )
    assert.equal(triggerStates.rows.length, 6)
    assert.ok(triggerStates.rows.every((t) => t.tgenabled === 'O'))
    assert.equal(await snapshot(d), before)
  } finally {
    await sup(d, `SELECT pg_cancel_backend($1)`, [pid]).catch(() => {})
    await outcome
    await command.end().catch(() => {})
    await holder.end().catch(() => {})
  }
})

test('22 a terminated command backend rolls back disabled triggers and uncommitted writes', { skip: SKIP }, async () => {
  const d = await fresh()
  await threeRowChain(d)
  const before = await snapshot(d)
  const command = new pg.Client(opts(d.db, d.dep))
  await command.connect()
  command.on('error', () => {})
  const pid = Number((await command.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid)
  const holder = await holdAdvisory(d)
  const pause = blockAfterQuery(command, 'ALTER TABLE ai_prism.chat_documents DISABLE TRIGGER aipv_head_after')
  const run = backfillArtifactVersions(pause.client, { mode: 'apply', owner: d.owner, log: quiet })
  const outcome = run.then(
    () => new Error('expected the terminated backfill to reject'),
    (error) => error as Error
  )
  try {
    await pause.paused
    await waitFor(async () => {
      const activity = await sup(d, `SELECT wait_event FROM pg_stat_activity WHERE pid = $1`, [pid])
      return activity.rows[0]?.wait_event === 'advisory'
    }, 'the command backend to reach its cancellable statement')
    await sup(d, `SELECT pg_terminate_backend($1)`, [pid])
    assert.match((await outcome).message, /Connection terminated unexpectedly|terminating connection/)
    await waitFor(async () => {
      const activity = await sup(d, `SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1`, [pid])
      return activity.rows[0]?.n === 0
    }, 'the terminated command transaction to exit')
    const triggerStates = await sup(
      d,
      `SELECT tgenabled FROM pg_trigger WHERE tgname = ANY ($1::text[]) AND NOT tgisinternal`,
      [['aipv_head_before', 'aipv_head_after']]
    )
    assert.equal(triggerStates.rows.length, 6)
    assert.ok(triggerStates.rows.every((t) => t.tgenabled === 'O'))
    assert.equal(await snapshot(d), before)
  } finally {
    await sup(d, `SELECT pg_terminate_backend($1)`, [pid]).catch(() => {})
    await outcome
    await command.end().catch(() => {})
    await holder.end().catch(() => {})
  }
})

test('23 a tool call with SQL NULL message blocks is counted as skipped', { skip: SKIP }, async () => {
  const d = await fresh()
  const email = user()
  const sid = await mkChat(d, email)
  const a = await legacyDeck(d, email, sid, 'A', 'a')
  const b = await legacyDeck(d, email, sid, 'B', 'b')
  const message = await seed(
    d,
    `INSERT INTO chat_messages (session_id, role, content, blocks) VALUES ($1, 'assistant', 'answer', NULL) RETURNING id`,
    [sid]
  )
  await seed(
    d,
    `INSERT INTO chat_tool_calls (message_id, seq, tool_name, arguments, status) VALUES ($1, 0, 'update_deck', $2::jsonb, 'ok')`,
    [message.rows[0].id, JSON.stringify({ deck_id: String(a) })]
  )
  const report = await backfill(d, 'apply')
  assert.equal(report.skippedMessages, 1)
  assert.equal((await headOf(d, a)).superseded_by, null)
  assert.equal((await headOf(d, b)).superseded_by, null)
})

// ---- architect ruling (versioning-v7-arch.md): C1-C7 and the lock report ------------------------------

const sixTriggers = async (d: Deployment) =>
  (await sup(d, `SELECT tgenabled FROM pg_trigger WHERE tgname = ANY ($1::text[]) AND NOT tgisinternal`, [['aipv_head_before', 'aipv_head_after']])).rows
const allForced = async (d: Deployment) =>
  (await sup(d, `SELECT relforcerowsecurity FROM pg_class WHERE relnamespace = to_regnamespace('ai_prism') AND relname = ANY ($1::text[])`, [BACKFILL_TABLES])).rows

test('24 (C4) undo keeps a head autosaved after the apply: its only copy of the pre-autosave content is never deleted', { skip: SKIP }, async () => {
  const d = await fresh()
  const { c, email } = await threeRowChain(d)
  await backfill(d, 'apply')
  await asApp(d, email, (c2) => c2.query(`UPDATE chat_decks SET slides = '[{"html":"autosaved"}]'::jsonb WHERE id = $1`, [c]))
  assert.equal((await headOf(d, c)).head_dirty, true)
  const r = await backfill(d, 'undo')
  assert.equal(r.keptHeads, 1)
  assert.equal((await versionsOf(d, c)).length, 3, 'v3 holds the content the autosave replaced')
  assert.equal((await headOf(d, c)).head_dirty, true)
  assert.equal((await headOf(d, c)).version_no, 3)
})

test('25 (C7) undo skips a leased head and its chain, and reports it', { skip: SKIP }, async () => {
  const d = await fresh()
  const { a, c } = await threeRowChain(d)
  await backfill(d, 'apply')
  await seed(d, `UPDATE chat_decks SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '300 seconds', version_phase = 'generating' WHERE id = $1`, [c])
  const before = await snapshot(d)
  const r = await backfill(d, 'undo')
  assert.equal(r.skippedLeasedChains, 1)
  assert.equal(r.writes, 0)
  assert.equal(await snapshot(d), before, 'the head, its versions, its links and its lease are untouched')
  assert.equal(Number((await headOf(d, a)).superseded_by), c)
})

test('26 (C5) apply skips a chain whose older copy was edited since the upgrade, and reports skippedActiveChains', { skip: SKIP }, async () => {
  const d = await fresh()
  const email = user()
  const sid = await mkChat(d, email)
  // A is versioned (created through the app after the upgrade): the user works on it
  const a = await asApp(d, email, async (c) =>
    Number((await c.query(`INSERT INTO chat_decks (session_id, user_email, title, slides, meta) VALUES ($1, $2, 'A', '[{"html":"a"}]'::jsonb, '{}'::jsonb) RETURNING id`, [sid, email])).rows[0].id)
  )
  const b = await legacyDeck(d, email, sid, 'B', 'b')
  await mkMessage(d, sid, [['update_deck', { deck_id: String(a) }]], [`deck:${b}`])
  const before = await snapshot(d)
  const r = await backfill(d, 'apply')
  assert.equal(r.skippedActiveChains, 1)
  assert.equal(r.chains, 0)
  assert.equal((await headOf(d, a)).superseded_by, null, 'the copy in use stays in the lists')
  assert.equal((await headOf(d, b)).version_no, 0, 'the whole chain is left alone')
  assert.equal(await snapshot(d), before)
  assert.equal((await backfill(d, 'apply')).skippedActiveChains, 1, 'still reported on the next run')
})

test('27 (C6) base_version_no follows the lineage: A->B and A->C both are based on v1', { skip: SKIP }, async () => {
  const d = await fresh()
  const email = user()
  const sid = await mkChat(d, email)
  const a = await legacyDeck(d, email, sid, 'A', 'a')
  const b = await legacyDeck(d, email, sid, 'B', 'b')
  const c = await legacyDeck(d, email, sid, 'C', 'c')
  await mkMessage(d, sid, [['update_deck', { deck_id: String(a) }]], [`deck:${b}`])
  await mkMessage(d, sid, [['update_deck', { deck_id: String(a) }]], [`deck:${c}`])
  await backfill(d, 'apply')
  assert.deepEqual((await versionsOf(d, c)).map((v) => [v.version_no, v.base_version_no]), [[1, null], [2, 1], [3, 1]])
})

test('28 (C2) a fault between DISABLE and ENABLE: after the rollback all 6 triggers are enabled, FORCE is on, nothing changed', { skip: SKIP }, async () => {
  const d = await fresh()
  await threeRowChain(d)
  const before = await snapshot(d)
  const boom = { afterWrites: async () => { throw new Error('injected fault') } }
  await assert.rejects(backfill(d, 'apply', quiet, boom), /injected fault/)
  const t = await sixTriggers(d)
  assert.equal(t.length, 6)
  assert.ok(t.every((x) => x.tgenabled === 'O'))
  assert.ok((await allForced(d)).every((x) => x.relforcerowsecurity))
  assert.equal(await snapshot(d), before)
})

test('29 (C1) the check before COMMIT rejects a gap in the version numbers and rolls everything back', { skip: SKIP }, async () => {
  const d = await fresh()
  await threeRowChain(d)
  const before = await snapshot(d)
  const corrupt = { afterWrites: async (c: any) => void (await c.query(`DELETE FROM artifact_versions WHERE artifact_kind = 'deck' AND version_no = 2`)) }
  await assert.rejects(backfill(d, 'apply', quiet, corrupt), /consistency check/)
  assert.equal(await snapshot(d), before)
  assert.ok((await sixTriggers(d)).every((x) => x.tgenabled === 'O'))
})

test('30 (C1) the check rejects a latest version whose hash differs from the row', { skip: SKIP }, async () => {
  const d = await fresh()
  await threeRowChain(d)
  const before = await snapshot(d)
  const corrupt = { afterWrites: async (c: any) => void (await c.query(`UPDATE chat_decks SET title = 'drifted' WHERE version_no = 3`)) }
  await assert.rejects(backfill(d, 'apply', quiet, corrupt), /consistency check/)
  assert.equal(await snapshot(d), before)
})

test('31 (C3) a lease that appears after the plan is never written over: the run fails whole and writes nothing', { skip: SKIP }, async () => {
  const d = await fresh()
  const { c } = await threeRowChain(d)
  const before = await snapshot(d)
  const lease = { afterPlan: async (cl: any) => void (await cl.query(`UPDATE chat_decks SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '300 seconds' WHERE id = ${c}`)) }
  await assert.rejects(backfill(d, 'apply', quiet, lease), /consistency check/)
  assert.equal(await snapshot(d), before)
})

test('32 every mode reports lockHeldMs, and every report value is a number (or the mode)', { skip: SKIP }, async () => {
  const d = await fresh()
  await threeRowChain(d)
  for (const mode of ['dry-run', 'apply', 'undo'] as const) {
    const r = (await backfill(d, mode)) as unknown as Record<string, unknown>
    assert.equal(typeof r.lockHeldMs, 'number', mode)
    assert.ok((r.lockHeldMs as number) >= 0)
    for (const [k, v] of Object.entries(r)) if (k !== 'mode') assert.equal(typeof v, 'number', `${mode}.${k}`)
    assert.equal(typeof r.skippedActiveChains, 'number')
  }
})

// ---- the lineage rules, with no database --------------------------------------------------

import { components, messageEdges } from './backfillArtifactVersions.ts'
const call = (tool: string, argsKey: string, srcId?: unknown, title?: unknown) => ({ tool, argsKey, srcId: srcId ?? null, title: title ?? null })

test('15 lineage: the same call twice is one artifact, and a later update of the same source replaces the earlier one in place', () => {
  assert.deepEqual(messageEdges([call('update_deck', 'k1', '5'), call('update_deck', 'k1', '5')], [{ type: 'deck-html', id: '9' }]), [{ kind: 'deck', from: '5', to: '9' }])
  assert.deepEqual(messageEdges([call('update_deck', 'k1', '5'), call('update_deck', 'k2', 5)], [{ type: 'deck-html', id: '9' }]), [{ kind: 'deck', from: '5', to: '9' }])
  assert.deepEqual(messageEdges([call('create_document', 'k1', null, ' Memo  A '), call('create_document', 'k2', null, 'memo a')], [{ type: 'document', id: '3' }]), [])
})

test('16 lineage: a count, kind or id mismatch gives null (the message is skipped); a create gives no edge', () => {
  assert.equal(messageEdges([call('update_deck', 'k1', '5')], []), null)
  assert.equal(messageEdges([call('update_deck', 'k1', '5')], [{ type: 'spreadsheet', id: '9' }]), null)
  assert.equal(messageEdges([call('update_deck', 'k1', '5')], [{ type: 'deck-html', id: null }]), null)
  assert.equal(messageEdges([call('update_deck', 'k1', 'not-an-id')], [{ type: 'deck-html', id: '9' }]), null)
  assert.deepEqual(messageEdges([call('create_deck', 'k1', null, 'T'), call('update_spreadsheet', 'k2', '7')], [{ type: 'deck-html', id: '4' }, { type: 'spreadsheet', id: '8' }]), [{ kind: 'spreadsheet', from: '7', to: '8' }])
})

test('17 lineage: components join branches, sort by numeric id and ignore lone rows', () => {
  assert.deepEqual(components([['2', '10'], ['10', '30'], ['2', '11'], ['100', '101']]).sort(), [['100', '101'], ['2', '10', '11', '30']])
})

test('34 (C1) apply resets a stale non-idle phase on every head it versions (no live lease), counts it, and commits idle', { skip: SKIP }, async () => {
  const d = await fresh()
  const { c } = await threeRowChain(d)
  const email = user()
  const sid = await mkChat(d, email)
  const lone = await legacyDeck(d, email, sid, 'Lone', 'lone')
  // a lapsed lease left the chain head in `reviewing`; the lone row has a phase and no claim at all
  await seed(d, `UPDATE chat_decks SET version_phase = 'reviewing', tweak_claim = gen_random_uuid(), tweak_claim_until = now() - interval '1 minute' WHERE id = $1`, [c])
  await seed(d, `UPDATE chat_decks SET version_phase = 'generating' WHERE id = $1`, [lone])
  const dry = await backfill(d, 'dry-run')
  assert.equal(dry.stalePhasesReset, 2, 'the dry run reports it')
  assert.equal((await headOf(d, c)).version_phase, 'reviewing', 'and writes nothing')
  const r = await backfill(d, 'apply')
  assert.equal(r.stalePhasesReset, 2)
  for (const id of [c, lone]) assert.equal((await headOf(d, id)).version_phase, 'idle')
  assert.equal((await headOf(d, c)).version_no, 3)
  const again = await backfill(d, 'apply')
  assert.equal(again.stalePhasesReset, 0)
  assert.equal(again.writes, 0)
})

test('35 (C1) a head under a live lease keeps its phase: the run skips it and resets nothing', { skip: SKIP }, async () => {
  const d = await fresh()
  const { c } = await threeRowChain(d)
  await seed(d, `UPDATE chat_decks SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '300 seconds', version_phase = 'reviewing' WHERE id = $1`, [c])
  const r = await backfill(d, 'apply')
  assert.equal(r.stalePhasesReset, 0)
  assert.equal(r.skippedLeasedChains, 1)
  assert.equal((await headOf(d, c)).version_phase, 'reviewing')
})

test('36 (C1) undo resets a stale phase only on the heads it restores, and counts it', { skip: SKIP }, async () => {
  const d = await fresh()
  const { c } = await threeRowChain(d)
  const email = user()
  const sid = await mkChat(d, email)
  const lone = await legacyDeck(d, email, sid, 'Lone', 'lone')
  await backfill(d, 'apply')
  await seed(d, `UPDATE chat_decks SET version_phase = 'generating' WHERE id = ANY ($1::bigint[])`, [[c, lone]])
  const r = await backfill(d, 'undo')
  assert.equal(r.stalePhasesReset, 2)
  for (const id of [c, lone]) {
    const h = await headOf(d, id)
    assert.equal(h.version_phase, 'idle')
    assert.equal(h.version_no, 0)
  }
})

test('37 (C1) undo keeps a kept head exactly as it is: its stale phase is not normalized', { skip: SKIP }, async () => {
  const d = await fresh()
  const { c, email } = await threeRowChain(d)
  await backfill(d, 'apply')
  await asApp(d, email, (c2) => c2.query(`UPDATE chat_decks SET slides = '[{"html":"autosaved"}]'::jsonb WHERE id = $1`, [c]))
  await seed(d, `UPDATE chat_decks SET version_phase = 'generating' WHERE id = $1`, [c])
  const r = await backfill(d, 'undo')
  assert.equal(r.keptHeads, 1)
  assert.equal(r.stalePhasesReset, 0)
  assert.equal((await headOf(d, c)).version_phase, 'generating', 'a head undo does not touch is not normalized')
})


test('33 (C1) a touched head never commits with a non-idle phase', { skip: SKIP }, async () => {
  const d = await fresh()
  const { c } = await threeRowChain(d)
  const before = await snapshot(d)
  const corrupt = {
    afterWrites: async (client: any) =>
      void (await client.query(`UPDATE chat_decks SET version_phase = 'generating' WHERE id = $1`, [c])),
  }
  let failure: unknown
  try {
    await backfill(d, 'apply', quiet, corrupt)
  } catch (error) {
    failure = error
  }
  assert.notEqual((await headOf(d, c)).version_phase, 'generating', 'a non-idle phase must not be committed')
  if (failure) assert.equal(await snapshot(d), before, 'a rejected run rolls back all version writes')
})
