// The Artifacts tab (ui-polish-r3 SH3, design P3) AT THE DATABASE: GET /api/artifacts and DELETE /api/artifacts/:kind/:id run their
// real SQL (server/db/artifacts.ts) as the app role (ai_prism_app: not the owner, no BYPASSRLS), inside a transaction carrying the
// identity exactly as server/db/pool.ts withTx sets it. What is proven:
//   - scope `mine` is what the caller created in his personal chats; scope `projects` is every artifact of the project chats he is a
//     member of (another member's marked readOnly); nothing of another user, of a project he left or never joined, or of a temporary chat;
//   - the ids of another user's artifacts (an IDOR probe, every kind) list nothing and delete nothing: 404-shaped `not_found`, the row stays;
//   - a project member who can READ an artifact but is not its author and chat owner gets `not_owner`, and nothing is deleted;
//   - the delete writes ONE `artifact.delete` audit row, in the same transaction (migration 0026), and the audit policy refuses a forged
//     row (someone else's artifact, another action, a malformed target, no identity, an oversized body);
//   - the keyset cursor walks every row once across ties on updated_at, at microsecond precision, and one list is ONE statement per kind;
//   - the list never selects a payload column (slides, spec, markdown);
//   - migration 0026 down removes the policy and up restores it (round trip).
//
//   node --test server/isolation.artifacts.test.js     (a local Postgres with pgvector; skipped without one)
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { createHash } from 'node:crypto'
import { actorHash } from './audit.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')
const MIGRATIONS = path.join(HERE, 'migrations')

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_PGVECTOR = '1'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const who = (n) => `sh3-${n}-${stamp}@test.invalid`
const ALICE = who('alice') // owns the personal chats and the project chat
const BOB = who('bob') // member (view) of the project; authors an artifact in Alice's project chat
const CARL = who('carl') // outsider
const LEAVER = who('leaver') // was a member, left
const DAVE = who('dave') // owns a second project nobody else belongs to

const opts = (database, user = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${e.code || e.message})`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const quiet = { log() {}, warn() {}, info() {}, error() {} }

const createdDbs = []
async function superuser(sql, params = [], database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}
async function scratch() {
  const name = `sh3_db_${stamp}_${createdDbs.length + 1}`
  await superuser(`CREATE DATABASE ${name}`)
  createdDbs.push(name)
  const c = new pg.Client(opts(name))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    const { migrateUp } = await import('./db/migrate.ts')
    const { applyAppGrants } = await import('./db/grants.ts')
    await migrateUp(c, { log: quiet })
    await applyAppGrants(c, { role: APP_ROLE, log: quiet })
  } finally {
    await c.end().catch(() => {})
  }
  return name
}

let DB
let raw
let app
const fx = {}
const { parseArtifactsQuery } = await import('./domains/artifacts/artifactsList.ts')
const { listArtifactsTx, deleteArtifactTx } = await import('./db/artifacts.ts')

before(async () => {
  if (SKIP) return
  DB = await scratch()
  raw = new pg.Client(opts(DB))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  app = new pg.Client(opts(DB, APP_ROLE))
  await app.connect()
  await app.query(`SET search_path TO ai_prism, public`)
  await seed()
})
after(async () => {
  await app?.end().catch(() => {})
  await raw?.end().catch(() => {})
  if (SKIP) return
  for (const name of createdDbs) {
    await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]).catch(() => {})
    await superuser(`DROP DATABASE IF EXISTS ${name}`).catch(() => {})
  }
})

const q = async (sql, params = []) => (await raw.query(sql, params)).rows
const session = async (email, title, { project = null, ephemeral = false } = {}) =>
  String((await q(`INSERT INTO chat_sessions (user_email, title, model, project_id, ephemeral) VALUES ($1, $2, 'm', $3, $4) RETURNING id`, [email, title, project, ephemeral]))[0].id)
const deck = async (email, s, title, at) => String((await q(`INSERT INTO chat_decks (session_id, user_email, title, updated_at, created_at) VALUES ($1, $2, $3, $4, $4) RETURNING id`, [s, email, title, at]))[0].id)
const sheet = async (email, s, title, at) => String((await q(`INSERT INTO chat_spreadsheets (session_id, user_email, title, updated_at, created_at) VALUES ($1, $2, $3, $4, $4) RETURNING id`, [s, email, title, at]))[0].id)
const doc = async (email, s, title, at) => String((await q(`INSERT INTO chat_documents (session_id, user_email, title, updated_at, created_at) VALUES ($1, $2, $3, $4, $4) RETURNING id`, [s, email, title, at]))[0].id)
const image = async (email, s, prompt, at) => String((await q(`INSERT INTO chat_images (session_id, user_email, prompt, volume_path, created_at) VALUES ($1, $2, $3, '/Volumes/c/s/v/' || $3 || '.png', $4) RETURNING id`, [s, email, prompt, at]))[0].id)

async function seed() {
  fx.p = String((await q(`INSERT INTO projects (name, created_by) VALUES ('P', $1) RETURNING id`, [ALICE]))[0].id)
  await q(`INSERT INTO project_members (project_id, kind, principal, role) VALUES ($1, 'user', $2, 'view'), ($1, 'user', $3, 'view')`, [fx.p, BOB, LEAVER])
  fx.aPersonal = await session(ALICE, 'alice personal')
  fx.aProject = await session(ALICE, 'alice project chat', { project: fx.p })
  fx.aTemp = await session(ALICE, 'alice temp', { ephemeral: true })
  fx.bPersonal = await session(BOB, 'bob personal')
  fx.cPersonal = await session(CARL, 'carl personal')
  fx.lProject = await session(LEAVER, 'leaver project chat', { project: fx.p })
  const t = (m) => `2026-11-${String(m).padStart(2, '0')}T12:00:00Z`
  fx.a = { deck: await deck(ALICE, fx.aPersonal, 'A deck', t(10)), sheet: await sheet(ALICE, fx.aPersonal, 'A sheet', t(11)), doc: await doc(ALICE, fx.aPersonal, 'A doc', t(12)), image: await image(ALICE, fx.aPersonal, 'a cat', t(13)) }
  fx.aProjDeck = await deck(ALICE, fx.aProject, 'A project deck', t(14))
  fx.bProjDeck = await deck(BOB, fx.aProject, 'B deck in the project chat', t(15))
  fx.aTempDeck = await deck(ALICE, fx.aTemp, 'A temporary deck', t(16))
  fx.b = { deck: await deck(BOB, fx.bPersonal, 'B personal deck', t(17)), image: await image(BOB, fx.bPersonal, 'b dog', t(18)) }
  fx.c = { deck: await deck(CARL, fx.cPersonal, 'C deck', t(19)), sheet: await sheet(CARL, fx.cPersonal, 'C sheet', t(20)), doc: await doc(CARL, fx.cPersonal, 'C doc', t(21)), image: await image(CARL, fx.cPersonal, 'c bird', t(22)) }
  fx.lDeck = await deck(LEAVER, fx.lProject, 'L deck', t(23))
  await q(`DELETE FROM project_members WHERE project_id = $1 AND principal = $2`, [fx.p, LEAVER])
  // F6: a second project that only DAVE belongs to (the target of a forged projectId)
  fx.p2 = String((await q(`INSERT INTO projects (name, created_by) VALUES ('P2', $1) RETURNING id`, [DAVE]))[0].id)
  fx.dProject = await session(DAVE, 'dave project chat', { project: fx.p2 })
  fx.dDeck = await deck(DAVE, fx.dProject, 'D secret deck', t(24))
}

/** fn(app) inside a transaction carrying this identity (rolled back). */
async function asIdentity(email, fn, { admin = false } = {}) {
  await app.query('BEGIN')
  try {
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true), set_config('app.user_groups', '[]', true)`, [email ?? '', admin ? 'on' : 'off'])
    return await fn(app)
  } finally {
    await app.query('ROLLBACK')
  }
}
const parse = (query) => {
  const r = parseArtifactsQuery(query)
  assert.equal(r.ok, true)
  return r
}
const list = (email, query = {}) => asIdentity(email, (c) => listArtifactsTx(c, email, parse(query)))
const titles = (page) => page.items.map((i) => i.title)

test('mine: only what the caller created in his personal chats, newest first, with the exact item shape', { skip: SKIP }, async () => {
  const page = await list(ALICE)
  assert.deepEqual(titles(page), ['a cat', 'A doc', 'A sheet', 'A deck'])
  assert.equal(page.nextCursor, null)
  const item = page.items.find((i) => i.kind === 'deck')
  assert.deepEqual(Object.keys(item).sort(), ['id', 'kind', 'owner', 'projectId', 'readOnly', 'sessionId', 'share', 'title', 'updatedAt', 'updatedBy'])
  assert.equal(item.id, fx.a.deck)
  assert.equal(item.sessionId, fx.aPersonal)
  assert.equal(item.projectId, null)
  assert.equal(item.share, null)
  assert.equal(item.readOnly, false)
  assert.equal(item.owner, ALICE)
  assert.match(item.updatedAt, /^2026-11-10T12:00:00(\.\d+)?Z$/)
  // an image has no title column: its prompt is the title
  assert.equal(page.items[0].kind, 'image')
  assert.equal(page.items[0].title, 'a cat')
})

test('mine never includes a project chat artifact, a temporary chat artifact, or anything of another user', { skip: SKIP }, async () => {
  const mine = await list(ALICE)
  const ids = mine.items.map((i) => `${i.kind}:${i.id}`)
  for (const foreign of [`deck:${fx.aProjDeck}`, `deck:${fx.bProjDeck}`, `deck:${fx.aTempDeck}`, `deck:${fx.b.deck}`, `deck:${fx.c.deck}`, `deck:${fx.lDeck}`]) assert.ok(!ids.includes(foreign), foreign)
  const carl = await list(CARL)
  assert.deepEqual(titles(carl), ['c bird', 'C doc', 'C sheet', 'C deck'])
})

test('projects: every artifact of the project chats the caller is a member of; another member\'s is readOnly', { skip: SKIP }, async () => {
  const bob = await list(BOB, { scope: 'projects' })
  // L deck: the chat of a member who has since left stays with the project, so the members still read it
  assert.deepEqual(titles(bob), ['L deck', 'B deck in the project chat', 'A project deck'])
  const byTitle = Object.fromEntries(bob.items.map((i) => [i.title, i]))
  assert.equal(byTitle['A project deck'].readOnly, true)
  assert.equal(byTitle['A project deck'].owner, ALICE)
  assert.equal(byTitle['A project deck'].projectId, fx.p)
  // the owner is the creator of the source chat (D83): Bob's own deck in Alice's chat is Alice's to delete, so it is readOnly for him
  assert.equal(byTitle['B deck in the project chat'].readOnly, true)
  assert.equal(byTitle['B deck in the project chat'].owner, ALICE)
  const alice = await list(ALICE, { scope: 'projects' })
  assert.deepEqual(titles(alice), ['L deck', 'B deck in the project chat', 'A project deck'])
  assert.deepEqual(alice.items.map((i) => i.readOnly), [true, false, false], 'L deck is the leaver\'s chat; the other two are Alice\'s chat')
})

test('F6 projectId: a member sees exactly that project\'s artifacts (the membership scope still applies, ANDed)', { skip: SKIP }, async () => {
  assert.deepEqual(titles(await list(BOB, { scope: 'projects', projectId: fx.p })), ['L deck', 'B deck in the project chat', 'A project deck'])
  assert.deepEqual(titles(await list(ALICE, { scope: 'projects', projectId: fx.p, kind: 'deck', limit: '2' })), ['L deck', 'B deck in the project chat'])
  assert.deepEqual(titles(await list(DAVE, { scope: 'projects', projectId: fx.p2 })), ['D secret deck'])
  // two members of different projects: the unfiltered scope keeps each to their own
  assert.deepEqual(titles(await list(DAVE, { scope: 'projects' })), ['D secret deck'])
})

test('F6 projectId: a non-member, a member who LEFT and a forged id of another project get an empty page, never an error', { skip: SKIP }, async () => {
  assert.deepEqual((await list(CARL, { scope: 'projects', projectId: fx.p })).items, [], 'outsider')
  assert.deepEqual((await list(LEAVER, { scope: 'projects', projectId: fx.p })).items, [], 'left the project')
  assert.deepEqual((await list(BOB, { scope: 'projects', projectId: fx.p2 })).items, [], 'forged: a real project Bob is not in')
  assert.deepEqual((await list(BOB, { scope: 'projects', projectId: '999999999999' })).items, [], 'forged: a project that does not exist, the same empty answer')
  const real = await list(CARL, { scope: 'projects', projectId: fx.p2 })
  const none = await list(CARL, { scope: 'projects', projectId: '999999999999' })
  assert.deepEqual(real, none, 'existing and missing projects are indistinguishable')
  assert.deepEqual((await asIdentity('', (c) => listArtifactsTx(c, '', parse({ scope: 'projects', projectId: fx.p })))).items, [], 'no identity')
})

test('F6 projectId: pages with the keyset cursor inside one project', { skip: SKIP }, async () => {
  const first = await list(ALICE, { scope: 'projects', projectId: fx.p, limit: '2' })
  assert.deepEqual(titles(first), ['L deck', 'B deck in the project chat'])
  assert.ok(first.nextCursor)
  const second = await list(ALICE, { scope: 'projects', projectId: fx.p, limit: '2', cursor: first.nextCursor })
  assert.deepEqual(titles(second), ['A project deck'])
  assert.equal(second.nextCursor, null)
})

test('contract: project artifact owner and readOnly follow the source chat creator, not the author', { skip: SKIP }, async () => {
  const aliceItem = (await list(ALICE, { scope: 'projects' })).items.find((i) => i.id === fx.bProjDeck)
  assert.ok(aliceItem)
  assert.deepEqual([aliceItem.owner, aliceItem.readOnly], [ALICE, false])
  const bobItem = (await list(BOB, { scope: 'projects' })).items.find((i) => i.id === fx.bProjDeck)
  assert.ok(bobItem)
  assert.deepEqual([bobItem.owner, bobItem.readOnly], [ALICE, true])
})

test('projects: an outsider and a member who LEFT see nothing (including what he created there)', { skip: SKIP }, async () => {
  assert.deepEqual((await list(CARL, { scope: 'projects' })).items, [])
  assert.deepEqual((await list(LEAVER, { scope: 'projects' })).items, [])
  assert.deepEqual(titles(await list(LEAVER)), [])
})

test('no identity lists nothing, whatever the scope', { skip: SKIP }, async () => {
  for (const scope of ['mine', 'projects']) assert.deepEqual((await asIdentity('', (c) => listArtifactsTx(c, '', parse({ scope })))).items, [], scope)
})

test('kind filter and title search (a LIKE wildcard in the search is literal)', { skip: SKIP }, async () => {
  assert.deepEqual(titles(await list(ALICE, { kind: 'document' })), ['A doc'])
  assert.deepEqual(titles(await list(ALICE, { kind: 'image' })), ['a cat'])
  assert.deepEqual(titles(await list(ALICE, { q: 'sheet' })), ['A sheet'])
  assert.deepEqual(titles(await list(ALICE, { q: 'DECK' })), ['A deck'])
  assert.deepEqual(titles(await list(ALICE, { q: '%' })), [])
  assert.deepEqual(titles(await list(ALICE, { q: '_' })), [])
})

test('keyset cursor: every row once, across ties on updated_at and at microsecond precision', { skip: SKIP }, async () => {
  const s = await session(ALICE, 'paging chat')
  const tie = '2026-12-01T00:00:00.123456Z'
  const made = []
  for (let i = 0; i < 3; i++) made.push(`deck:${await deck(ALICE, s, `tie deck ${i}`, tie)}`)
  for (let i = 0; i < 3; i++) made.push(`document:${await doc(ALICE, s, `tie doc ${i}`, tie)}`)
  made.push(`image:${await image(ALICE, s, 'tie image', tie)}`)
  made.push(`deck:${await deck(ALICE, s, 'micro 1', '2026-12-01T00:00:00.123455Z')}`)
  const seen = []
  let cursor
  let pages = 0
  do {
    const page = await list(ALICE, { limit: '3', ...(cursor ? { cursor } : {}) })
    seen.push(...page.items.map((i) => `${i.kind}:${i.id}`))
    cursor = page.nextCursor
    pages++
    assert.ok(pages < 10, 'the walk terminates')
  } while (cursor)
  assert.equal(new Set(seen).size, seen.length, 'no row twice')
  for (const m of made) assert.ok(seen.includes(m), `${m} reached`)
  assert.equal(seen.length, 4 + made.length, 'the fixture rows plus the new ones, nothing more')
  // the order is (updated_at, kind, id) DESC throughout
  const full = (await list(ALICE, { limit: '50' })).items
  assert.deepEqual(full.map((i) => `${i.kind}:${i.id}`), seen)
  // scope=all (V6): the same ties, walked with the dedup-then-keyset query: every row once and the same order at every page size
  const walkAll = async (limit) => {
    const out = []
    let c
    let n = 0
    do {
      const page = await asIdentity(ALICE, (cl) => listArtifactsTx(cl, ALICE, parse({ scope: 'all', limit: String(limit), ...(c ? { cursor: c } : {}) })))
      out.push(...page.items.map((i) => `${i.kind}:${i.id}`))
      c = page.nextCursor
      assert.ok(++n < 40, 'the walk terminates')
    } while (c)
    return out
  }
  const everything = await walkAll(50)
  assert.equal(new Set(everything).size, everything.length, 'scope=all: no row twice')
  for (const m of made) assert.ok(everything.includes(m), `scope=all reaches ${m}`)
  for (const size of [1, 3, 4]) assert.deepEqual(await walkAll(size), everything, `scope=all page size ${size}`)
})

test('one statement per kind: a list is 4 SELECTs on the artifact tables, whatever the page size', { skip: SKIP }, async () => {
  const seenSql = []
  const spy = { query: (sql, params) => (seenSql.push(String(sql)), app.query(sql, params)) }
  await asIdentity(ALICE, () => listArtifactsTx(spy, ALICE, parse({ limit: '50' })))
  const artifactSelects = seenSql.filter((s) => /chat_(decks|spreadsheets|documents|images)/.test(s))
  assert.equal(artifactSelects.length, 1, 'a single UNION ALL statement, not one query per row or per kind')
  assert.equal((artifactSelects[0].match(/UNION ALL/g) || []).length, 3)
  assert.doesNotMatch(artifactSelects[0], /\b(slides|spec|markdown|volume_path)\b/, 'no payload column is selected')
})

// ---- delete ----
const exists = async (table, id) => (await q(`SELECT 1 FROM ${table} WHERE id = $1`, [id])).length === 1
const TABLE = { deck: 'chat_decks', spreadsheet: 'chat_spreadsheets', document: 'chat_documents', image: 'chat_images' }
const del = (email, kind, id, opt) => asIdentity(email, (c) => deleteArtifactTx(c, email, kind, id), opt)

test('IDOR: the ids of another user\'s artifacts, every kind, delete nothing and answer not_found', { skip: SKIP }, async () => {
  for (const kind of ['deck', 'spreadsheet', 'document', 'image']) {
    const id = fx.c[kind === 'spreadsheet' ? 'sheet' : kind === 'document' ? 'doc' : kind]
    for (const who of [ALICE, BOB]) assert.deepEqual(await del(who, kind, id), { status: 'not_found' }, `${who} on ${kind}`)
    assert.ok(await exists(TABLE[kind], id), `${kind} ${id} still there`)
  }
  assert.deepEqual(await del(ALICE, 'deck', '999999999'), { status: 'not_found' })
  // an app admin gets no implicit access either
  assert.deepEqual(await del(ALICE, 'deck', fx.c.deck, { admin: true }), { status: 'not_found' })
  assert.deepEqual(await del('', 'deck', fx.a.deck), { status: 'not_found' }, 'no identity')
})

test('a project member can read the artifact but only the creator of its chat deletes it', { skip: SKIP }, async () => {
  assert.deepEqual(await del(BOB, 'deck', fx.aProjDeck), { status: 'not_owner' }, 'a member deleting the chat owner\'s deck')
  assert.deepEqual(await del(BOB, 'deck', fx.bProjDeck), { status: 'not_owner' }, 'the author, but the chat is Alice\'s: owner of the chat only')
  for (const id of [fx.aProjDeck, fx.bProjDeck]) assert.ok(await exists('chat_decks', id))
  assert.deepEqual(await del(LEAVER, 'deck', fx.lDeck), { status: 'not_found' }, 'a member who left reads nothing, so it does not exist for him')
})

test('contract: the source chat owner deletes a project artifact made by another member', { skip: SKIP }, async () => {
  await asIdentity(ALICE, async (c) => {
    assert.deepEqual(await deleteArtifactTx(c, ALICE, 'deck', fx.bProjDeck), { status: 'deleted' })
    assert.equal((await c.query(`SELECT 1 FROM chat_decks WHERE id = $1`, [fx.bProjDeck])).rows.length, 0)
  })
})

test('the owner deletes: the row goes, ONE artifact.delete audit row lands in the same transaction, an image returns its Volume path', { skip: SKIP }, async () => {
  await asIdentity(ALICE, async (c) => {
    assert.deepEqual(await deleteArtifactTx(c, ALICE, 'deck', fx.a.deck), { status: 'deleted' })
    assert.equal((await c.query(`SELECT 1 FROM chat_decks WHERE id = $1`, [fx.a.deck])).rows.length, 0)
    const img = await deleteArtifactTx(c, ALICE, 'image', fx.a.image)
    assert.equal(img.status, 'deleted')
    assert.match(img.imagePath, /^\/Volumes\/c\/s\/v\/a cat\.png$/)
    await c.query(`SELECT set_config('app.is_admin', 'on', true)`)
    const rows = (await c.query(`SELECT action, target, details FROM aip_admin_list_audit(200, NULL, 'artifact.delete', NULL) WHERE target IN ($1, $2) ORDER BY target`, [`artifact:deck:${fx.a.deck}`, `artifact:image:${fx.a.image}`])).rows
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((r) => r.target).sort(), [`artifact:deck:${fx.a.deck}`, `artifact:image:${fx.a.image}`].sort())
    for (const r of rows) assert.deepEqual(r.details, {}, 'counts and kinds only, never content')
    const actors = (await c.query(`SELECT actor_hash FROM aip_admin_list_audit(200, NULL, 'artifact.delete', NULL) WHERE target IN ($1, $2)`, [`artifact:deck:${fx.a.deck}`, `artifact:image:${fx.a.image}`])).rows
    for (const r of actors) assert.match(r.actor_hash, /^(h2:)?[0-9a-f]{12}$/, 'a hash of the caller, never the e-mail')
    const raw = JSON.stringify(rows)
    assert.ok(!raw.includes(ALICE) && !raw.includes('a cat'), 'no e-mail and no title in the audit row')
  })
  assert.ok(await exists('chat_decks', fx.a.deck), 'the test transaction was rolled back')
})

test('a delete that finds nothing writes no audit row', { skip: SKIP }, async () => {
  await asIdentity(ALICE, async (c) => {
    await deleteArtifactTx(c, ALICE, 'deck', fx.c.deck)
    await deleteArtifactTx(c, BOB, 'deck', fx.aProjDeck)
    await c.query(`SELECT set_config('app.is_admin', 'on', true)`)
    assert.equal((await c.query(`SELECT count(*)::int AS n FROM admin_audit WHERE action = 'artifact.delete' AND target IN ($1, $2)`, [`artifact:deck:${fx.c.deck}`, `artifact:deck:${fx.aProjDeck}`])).rows[0].n, 0)
  })
})

// ---- the audit policy itself (migration 0026) ----
const insertAudit = (email, action, target, details = '{}') =>
  asIdentity(email, async (c) => {
    await c.query('SAVEPOINT s')
    try {
      await c.query(`INSERT INTO admin_audit (actor_hash, action, target, details) VALUES ('h', $1, $2, $3::jsonb)`, [action, target, details])
      return 'ok'
    } catch (e) {
      await c.query('ROLLBACK TO s')
      return e.code
    }
  })

test('the app role can append NO artifact.delete row itself, whatever it names: the row is the database trigger\'s', { skip: SKIP }, async () => {
  for (const [who, target] of [[ALICE, `artifact:deck:${fx.a.deck}`], [ALICE, `artifact:image:${fx.a.image}`], [ALICE, `artifact:deck:${fx.aProjDeck}`], [ALICE, `artifact:deck:${fx.bProjDeck}`], [BOB, `artifact:deck:${fx.bProjDeck}`], [ALICE, `artifact:deck:${fx.c.deck}`], [ALICE, 'artifact:pdf:1'], [ALICE, `artifact:deck:${fx.a.deck}x`], [ALICE, 'artifact:deck:99999999999999999'], ['', `artifact:deck:${fx.a.deck}`]]) {
    assert.equal(await insertAudit(who, 'artifact.delete', target), '42501', `${who} -> ${target}`)
  }
  assert.equal(await insertAudit(ALICE, 'artifact.update', `artifact:deck:${fx.a.deck}`), '42501', 'another action')
  assert.equal(await insertAudit(ALICE, 'artifact.delete', `artifact:deck:${fx.a.deck}`, JSON.stringify({ pad: 'x'.repeat(3000) })), '42501', 'details over 2 KB')
})

test('forged audit inserts cannot name another user\'s artifacts of any kind or a former member\'s project artifact', { skip: SKIP }, async () => {
  const foreign = { deck: fx.c.deck, spreadsheet: fx.c.sheet, document: fx.c.doc, image: fx.c.image }
  for (const [kind, id] of Object.entries(foreign)) {
    assert.equal(await insertAudit(ALICE, 'artifact.delete', `artifact:${kind}:${id}`), '42501', `foreign ${kind}`)
  }
  assert.equal(await insertAudit(LEAVER, 'artifact.delete', `artifact:deck:${fx.lDeck}`), '42501', 'former member cannot audit their old project artifact')
})

test('audit policy rejects a fabricated delete record while the artifact still exists', { skip: SKIP }, async () => {
  assert.equal(await insertAudit(ALICE, 'artifact.delete', `artifact:deck:${fx.a.deck}`), '42501', 'no DELETE occurred')
  assert.ok(await exists('chat_decks', fx.a.deck), 'the artifact remains')
})

test('the audit rows stay append-only: a non-admin caller reads, updates and deletes none of them', { skip: SKIP }, async () => {
  await asIdentity(ALICE, async (c) => {
    await deleteArtifactTx(c, ALICE, 'deck', fx.a.deck) // writes one row through the trigger
    // a row is invisible (0 rows) or the statement is refused outright (42501): either way nothing is read or changed
    const touched = async (sql) => {
      await c.query('SAVEPOINT p')
      try {
        return (await c.query(sql)).rows.length
      } catch (e) {
        assert.equal(e.code, '42501', sql)
        return 0
      } finally {
        await c.query('ROLLBACK TO p')
      }
    }
    assert.equal(await touched(`SELECT 1 FROM admin_audit`), 0)
    assert.equal(await touched(`UPDATE admin_audit SET details = '{"x":1}' RETURNING 1`), 0)
    assert.equal(await touched(`DELETE FROM admin_audit RETURNING 1`), 0)
  })
})

test('the chat creator deletes an artifact another member made, and the audit row names the artifact (trigger, same transaction)', { skip: SKIP }, async () => {
  await asIdentity(ALICE, async (c) => {
    assert.deepEqual(await deleteArtifactTx(c, ALICE, 'deck', fx.bProjDeck), { status: 'deleted' })
    await c.query(`SELECT set_config('app.is_admin', 'on', true)`)
    const n = (await c.query(`SELECT count(*)::int AS n FROM aip_admin_list_audit(200, NULL, 'artifact.delete', NULL) WHERE target = $1`, [`artifact:deck:${fx.bProjDeck}`])).rows[0].n
    assert.equal(n, 1)
  })
})

test('a rolled-back delete leaves no audit row; a delete that did not name the actor (a chat cascade) writes none either', { skip: SKIP }, async () => {
  const before = Number((await q(`SELECT count(*) AS n FROM admin_audit WHERE action = 'artifact.delete'`))[0].n)
  await asIdentity(ALICE, (c) => deleteArtifactTx(c, ALICE, 'deck', fx.a.deck)) // rolled back by asIdentity
  assert.equal(Number((await q(`SELECT count(*) AS n FROM admin_audit WHERE action = 'artifact.delete'`))[0].n), before, 'rollback: no row')
  const s = await session(ALICE, 'cascade chat')
  const d = await deck(ALICE, s, 'cascade deck', '2026-11-01T00:00:00Z')
  await asIdentity(ALICE, async (c) => {
    await c.query(`DELETE FROM chat_sessions WHERE id = $1`, [s])
    assert.equal((await c.query(`SELECT 1 FROM chat_decks WHERE id = $1`, [d])).rows.length, 0, 'the deck went with its chat')
  })
  assert.equal(Number((await q(`SELECT count(*) AS n FROM admin_audit WHERE action = 'artifact.delete'`))[0].n), before, 'cascade: no artifact.delete row')
  await q(`DELETE FROM chat_sessions WHERE id = $1`, [s])
})

test('aips_session_owner_delete + aips_owner_delete_gate: ONLY the creator of the chat can DELETE the row, whoever authored it', { skip: SKIP }, async () => {
  const gone = (email, id) => asIdentity(email, async (c) => (await c.query(`DELETE FROM chat_decks WHERE id = $1 RETURNING id`, [id])).rowCount)
  assert.equal(await gone(ALICE, fx.bProjDeck), 1, 'creator, another member\'s deck')
  assert.equal(await gone(BOB, fx.aProjDeck), 0, 'a member on the creator\'s deck')
  assert.equal(await gone(BOB, fx.bProjDeck), 0, 'the AUTHOR of a deck in someone else\'s chat: the restrictive gate beats his aip_owner')
  assert.equal(await gone(CARL, fx.bProjDeck), 0, 'an outsider')
  assert.equal(await gone(LEAVER, fx.aProjDeck), 0, 'a member who left')
  assert.equal(await gone(ALICE, fx.a.deck), 1, 'the creator, her own deck in her personal chat')
  // the other three tables carry the same gate
  for (const [table, id] of [['chat_spreadsheets', fx.a.sheet], ['chat_documents', fx.a.doc], ['chat_images', fx.a.image]]) {
    assert.equal(await asIdentity(CARL, async (c) => (await c.query(`DELETE FROM ${table} WHERE id = $1 RETURNING id`, [id])).rowCount), 0, `${table}: another user`)
    assert.equal(await asIdentity(ALICE, async (c) => (await c.query(`DELETE FROM ${table} WHERE id = $1 RETURNING id`, [id])).rowCount), 1, `${table}: the creator`)
  }
  // the chat's own delete still removes its artifacts (a foreign-key cascade is not a policy check)
  const s = await session(BOB, 'cascade of a member chat')
  const d = await deck(BOB, s, 'x', '2026-11-01T00:00:00Z')
  await asIdentity(BOB, async (c) => {
    await c.query(`DELETE FROM chat_sessions WHERE id = $1`, [s])
    assert.equal((await c.query(`SELECT 1 FROM chat_decks WHERE id = $1`, [d])).rows.length, 0)
  })
})

test('the audit actor ALWAYS comes from app.user_email: any caller-set value (unsalted, keyed h2:, junk) is ignored; the marker only says "API delete"', { skip: SKIP }, async () => {
  const run = async (supplied) => {
    const s = await session(ALICE, 'actor probe')
    const d = await deck(ALICE, s, 'p', '2026-11-30T12:00:00Z')
    await app.query('BEGIN')
    try {
      await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.user_groups', '[]', true)`, [ALICE])
      if (supplied !== null) await app.query(`SELECT set_config('app.artifact_audit_actor', $1, true)`, [supplied])
      await app.query(`DELETE FROM chat_decks WHERE id = $1`, [d])
      await app.query('COMMIT')
    } catch (e) {
      await app.query('ROLLBACK').catch(() => {})
      throw e
    }
    return (await q(`SELECT actor_hash FROM admin_audit WHERE action = 'artifact.delete' AND target = $1`, [`artifact:deck:${d}`]))[0]?.actor_hash
  }
  const own = createHash('sha256').update(ALICE.toLowerCase()).digest('hex').slice(0, 12)
  const bobs = createHash('sha256').update(BOB.toLowerCase()).digest('hex').slice(0, 12)
  assert.equal(await run(bobs), own, 'another user\'s unsalted hash is overridden by the database')
  assert.equal(await run(own), own)
  assert.equal(await run('h2:0123456789ab'), own, 'a keyed-looking value is NOT taken (QA r3: it could be another user\'s replayed hash)')
  assert.equal(await run('not a hash'), own, 'junk is ignored')
  assert.equal(await run('H2:0123456789AB'), own, 'a malformed keyed value is ignored')
  assert.equal(await run(null), undefined, 'no actor named: a delete outside the route writes no row')
})

// ---- migration 0026 ----
test('migration 0026: down drops the policies, the trigger and its function and touches no data, up restores them (round trip)', { skip: SKIP }, async () => {
  const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.up\.sql$/.test(f)).map((f) => Number(f.slice(0, 4))).sort((a, b) => a - b)
  assert.ok(files.includes(26), '0026 exists')
  const below = Math.max(...files.filter((v) => v < 26))
  const { migrateDown, migrateUp } = await import('./db/migrate.ts')
  const name = await scratch()
  const c = new pg.Client(opts(name))
  await c.connect()
  try {
    const policy = async () => (await c.query(`SELECT 1 FROM pg_policy WHERE polname = 'aipa_artifact_audit_insert' AND polrelid = 'ai_prism.admin_audit'::regclass`)).rows.length
    assert.equal(await policy(), 1)
    const owner = async () => (await c.query(`SELECT count(*)::int AS n FROM pg_policy WHERE polname = 'aips_session_owner_delete'`)).rows[0].n
    const gate = async () => (await c.query(`SELECT count(*)::int AS n FROM pg_policy WHERE polname = 'aips_owner_delete_gate' AND NOT polpermissive`)).rows[0].n
    const triggers = async () => (await c.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'aipa_artifact_deleted' AND NOT tgisinternal`)).rows[0].n
    assert.deepEqual([await owner(), await gate(), await triggers()], [4, 4, 4])
    const { reverted } = await migrateDown(c, { to: below, log: quiet })
    assert.ok(reverted.includes(26) && reverted[0] === Math.max(...files), `reverts every migration above ${below}, newest first: ${reverted}`)
    assert.deepEqual([await policy(), await owner(), await gate(), await triggers()], [0, 0, 0, 0])
    assert.equal((await c.query(`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'aipa_artifact_deleted'`)).rows[0].n, 0)
    // 0020's own audit policy is not touched by 0026's down
    assert.equal((await c.query(`SELECT 1 FROM pg_policy WHERE polname = 'aipa_project_audit_insert'`)).rows.length, below >= 20 ? 1 : 0)
    await migrateUp(c, { log: quiet })
    assert.deepEqual([await policy(), await owner(), await gate(), await triggers()], [1, 4, 4, 4])
    await migrateUp(c, { log: quiet }) // idempotent
    assert.deepEqual([await policy(), await owner(), await gate(), await triggers()], [1, 4, 4, 4])
  } finally {
    await c.end().catch(() => {})
  }
})


test('QA RED: only the source chat creator can DELETE a member-authored project artifact via app-role SQL', { skip: SKIP }, async () => {
  const touched = await asIdentity(BOB, async (c) => (await c.query(`DELETE FROM chat_decks WHERE id = $1 RETURNING id`, [fx.bProjDeck])).rowCount)
  assert.equal(touched, 0, 'the artifact author is not the source chat owner')
  assert.ok(await exists('chat_decks', fx.bProjDeck), 'a non-owner cannot remove the row')
})

test('QA RED: app-role SQL cannot set artifact audit actor to another user', { skip: SKIP }, async () => {
  const s = await session(ALICE, 'audit actor probe')
  const d = await deck(ALICE, s, 'audit actor probe deck', '2026-11-30T12:00:00Z')
  await app.query('BEGIN')
  try {
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.user_groups', '[]', true)`, [ALICE])
    await app.query(`SELECT set_config('app.artifact_audit_actor', $1, true)`, [actorHash(BOB)])
    await app.query(`DELETE FROM chat_decks WHERE id = $1`, [d])
    await app.query('COMMIT')
  } catch (e) {
    await app.query('ROLLBACK').catch(() => {})
    throw e
  }
  const rows = await q(`SELECT actor_hash FROM admin_audit WHERE action = 'artifact.delete' AND target = $1`, [`artifact:deck:${d}`])
  assert.equal(rows[0]?.actor_hash, createHash('sha256').update(ALICE.toLowerCase()).digest('hex').slice(0, 12), 'audit actor must match the transaction identity')
})

test('QA RED: app-role SQL can copy another user h2 audit hash and misattribute a delete', { skip: SKIP }, async () => {
  // a keyed-looking hash of Bob's (the test process has no hash key; the shape is what the trigger once accepted)
  const bobHash = 'h2:' + createHash('sha256').update(BOB.toLowerCase()).digest('hex').slice(0, 12)
  const aliceHash = createHash('sha256').update(ALICE.toLowerCase()).digest('hex').slice(0, 12) // what the database derives from app.user_email
  assert.match(bobHash, /^h2:[0-9a-f]{12}$/)

  const deleteAs = async (email, id, auditActor) => {
    await app.query('BEGIN')
    try {
      await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.user_groups', '[]', true)`, [email])
      await app.query(`SELECT set_config('app.artifact_audit_actor', $1, true)`, [auditActor])
      await app.query(`DELETE FROM chat_decks WHERE id = $1`, [id])
      await app.query('COMMIT')
    } catch (e) {
      await app.query('ROLLBACK').catch(() => {})
      throw e
    }
  }

  // Seed a real Bob audit row. The app-role SQL caller can copy its h2 value by
  // setting the same GUC the admin-read policy trusts.
  await deleteAs(BOB, fx.b.deck, bobHash)
  const bobRow = (await q(`SELECT actor_hash FROM admin_audit WHERE action = 'artifact.delete' AND target = $1`, [`artifact:deck:${fx.b.deck}`]))[0]?.actor_hash
  assert.notEqual(bobRow, bobHash, 'a supplied h2 value is never stored')
  await app.query('BEGIN')
  let copied
  try {
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'on', true), set_config('app.user_groups', '[]', true)`, [ALICE])
    copied = (await app.query(`SELECT actor_hash FROM aip_admin_list_audit(200, NULL, 'artifact.delete', NULL) WHERE target = $1`, [`artifact:deck:${fx.b.deck}`])).rows[0]?.actor_hash
    await app.query('COMMIT')
  } catch (e) {
    await app.query('ROLLBACK').catch(() => {})
    throw e
  }
  assert.equal(copied, createHash('sha256').update(BOB.toLowerCase()).digest('hex').slice(0, 12), 'Bob\'s row carries the hash derived from HIS app.user_email, not the h2 value he supplied')

  await deleteAs(ALICE, fx.a.deck, copied)
  const observed = (await q(`SELECT actor_hash FROM admin_audit WHERE action = 'artifact.delete' AND target = $1`, [`artifact:deck:${fx.a.deck}`]))[0]?.actor_hash
  assert.equal(observed, aliceHash, 'the trigger must bind the keyed actor to app.user_email')
})

test('QA audit: app-role SQL cannot directly insert a delete event or execute its trigger function', { skip: SKIP }, async () => {
  const directInsert = await asIdentity(ALICE, async (c) => {
    try {
      await c.query(`INSERT INTO admin_audit (actor_hash, action, target, details) VALUES ($1, 'artifact.delete', $2, '{}'::jsonb)`, [actorHash(ALICE), `artifact:deck:${fx.a.deck}`])
      return 'accepted'
    } catch (e) {
      return e.code
    }
  })
  assert.equal(directInsert, '42501', 'an app SQL caller cannot insert a fabricated row')
  const functionCall = await asIdentity(ALICE, async (c) => {
    try {
      await c.query(`SELECT ai_prism.aipa_artifact_deleted()`)
      return 'accepted'
    } catch (e) {
      return e.code
    }
  })
  assert.equal(functionCall, '42501', 'an app SQL caller cannot invoke the trigger function')
})

// ---- SH5 (0027_shares) composed with 0026: a COMMITTED delete (QA sh5-r1, adapted to the final audit design of #215) ----------------
// The deletes above roll back (asIdentity); this one commits, as the app role, with the marker the DELETE route sets. It proves the two
// AFTER DELETE triggers compose (0026's artifact.delete audit written by the database, 0027's cleanup of the shares that point at the
// artifact) and that 0027 left 0026's gates alone: another member's deck in the creator's project chat.
test('SH5 integration: a COMMITTED delete by the chat owner of another member\'s artifact writes ONE trigger audit row (actor from app.user_email) and removes its shares', { skip: SKIP }, async () => {
  const s = await session(ALICE, 'sh5 composition chat', { project: fx.p })
  const d = await deck(BOB, s, 'bob deck with shares', '2026-11-29T12:00:00Z')
  const sibling = await deck(BOB, s, 'bob sibling deck', '2026-11-29T12:01:00Z')
  // a LIVE share of a project chat cannot be made any more (D88, and the lock trigger of 0030 refuses it): this fixture writes the legacy row
  // with triggers off (session_replication_role = replica, this transaction only) to prove the cleanup still removes shares of both modes
  const mkShare = async (mode, artifactId, token) => {
    await q('BEGIN')
    try {
      if (mode === 'live') await q(`SET LOCAL session_replication_role = replica`)
      return String((await q(`INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at, snapshot)
                     VALUES ($1, $2, 'artifact', $3, 'deck', $4, 't', $5, now() + interval '7 days', $6::jsonb) RETURNING id`, [token, mode, s, artifactId, ALICE, mode === 'snapshot' ? '{"v":1}' : null]))[0].id)
    } finally {
      await q('COMMIT')
    }
  }
  const snap = await mkShare('snapshot', d, 'S5composeSnapshot0001'.slice(0, 22).padEnd(22, 'x'))
  const live = await mkShare('live', d, 'S5composeLive0000002'.slice(0, 22).padEnd(22, 'y'))
  const keep = await mkShare('snapshot', sibling, 'S5composeKeep0000003'.slice(0, 22).padEnd(22, 'z'))
  const before = Number((await q(`SELECT count(*) AS n FROM admin_audit WHERE action = 'artifact.delete'`))[0].n)
  // not the chat owner: nothing is deleted, nothing audited, the shares stay (committed attempt)
  await app.query('BEGIN')
  await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.user_groups', '[]', true), set_config('app.artifact_audit_actor', 'api', true)`, [BOB])
  assert.equal((await app.query(`DELETE FROM chat_decks WHERE id = $1`, [d])).rowCount, 0, 'the author, but the chat is Alice\'s')
  await app.query('COMMIT')
  assert.ok(await exists('chat_decks', d))
  assert.equal(Number((await q(`SELECT count(*) AS n FROM shares WHERE id = ANY($1)`, [[snap, live]]))[0].n), 2)
  // the chat owner, committed
  await app.query('BEGIN')
  await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.user_groups', '[]', true), set_config('app.artifact_audit_actor', 'api', true)`, [ALICE])
  assert.equal((await app.query(`DELETE FROM chat_decks WHERE id = $1`, [d])).rowCount, 1, 'the owner of the chat deletes another member\'s deck')
  await app.query('COMMIT')
  assert.equal(await exists('chat_decks', d), false)
  const audit = await q(`SELECT actor_hash, details FROM admin_audit WHERE action = 'artifact.delete' AND target = $1`, [`artifact:deck:${d}`])
  assert.equal(audit.length, 1, 'ONE row, written by 0026\'s trigger')
  assert.equal(audit[0].actor_hash, createHash('sha256').update(ALICE.toLowerCase()).digest('hex').slice(0, 12), 'the actor is derived from app.user_email')
  assert.deepEqual(audit[0].details, {})
  assert.equal(Number((await q(`SELECT count(*) AS n FROM admin_audit WHERE action = 'artifact.delete'`))[0].n), before + 1)
  assert.deepEqual((await q(`SELECT id::text FROM shares WHERE id = ANY($1) ORDER BY id`, [[snap, live, keep]])).map((r) => r.id), [keep], '0027 removed both shares of the deleted deck and only those')
  await q(`DELETE FROM chat_sessions WHERE id = $1`, [s])
})
