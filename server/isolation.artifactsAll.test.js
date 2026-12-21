// "Todos os acessíveis" (versioning-v6, design-versioning.md §4.6, §7, §12 delta m) AT THE DATABASE: GET /api/artifacts?scope=all runs its real SQL
// (server/db/artifacts.ts) as the app role (ai_prism_app: not the owner, no BYPASSRLS), inside a transaction carrying the identity exactly as withTx sets it.
// What is proven:
//   - ONE item per artifact, whatever the number of routes that reach it; the highest access wins (owner > project > edit/manage > chat live > all_versions >
//     versions > legacy_snapshot);
//   - superseded rows are hidden only from a caller who can reach the head that replaced them (delta m); temporary chats and everyone else's rows never list;
//   - a `versions` recipient sees the shared version numbers and never the head;
//   - revoked, expired and removed-recipient shares list nothing;
//   - the keyset walks every artifact once at every page size, with the same order as the one-page list;
//   - COST: a user with 5,000 artifacts lists the first page in <= 20 statements and no per-row function call (the work is counted, not the time);
//   - `supersededBy` on /state: the owner reads it, a caller who cannot reach the successor does not.
//
//   node --test server/isolation.artifactsAll.test.js     (a local Postgres with pgvector; skipped without one)
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')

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
const who = (n) => `v6-${n}-${stamp}@test.invalid`
const ALICE = who('alice') // the caller
const BOB = who('bob') // shares things with Alice; member of Alice's project
const CARL = who('carl') // an outsider
const DAVE = who('dave') // owns 5,000 artifacts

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
  const name = `v6_db_${stamp}_${createdDbs.length + 1}`
  await superuser(`CREATE DATABASE ${name}`)
  createdDbs.push(name)
  // function statistics for the cost test (a new connection to this database picks it up)
  await superuser(`ALTER DATABASE ${name} SET track_functions = 'all'`)
  // JIT off: the list is one 20 KB statement of ~170 policy initplans whose estimated cost passes jit_above_cost, so on a Postgres built with
  // LLVM (the CI image pgvector/pgvector:pg17; Homebrew's is not) every page paid JIT compilation. Evidence, same code: jit on, runs 48236726646
  // and 48238802436: page cost 6.6-7.4 s, keyset walk (100 pages) past the 180 s timeout, the backend ACTIVE with no wait event and no lock; jit off,
  // run 48237823936: page cost 0.37 s, walk 8.5 s. The test measures function calls, not codegen. (pg_jit_available() reads false once jit is off,
  // so the log line below records the setting too.)
  await superuser(`ALTER DATABASE ${name} SET jit = off`)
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
const { listArtifactsTx, ACCESS_RANK } = await import('./db/artifacts.ts')
const { getArtifactState } = await import('./db/artifactVersions.ts')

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
const TABLE = { deck: 'chat_decks', spreadsheet: 'chat_spreadsheets', document: 'chat_documents' }
const session = async (email, title, { project = null, ephemeral = false } = {}) =>
  String((await q(`INSERT INTO chat_sessions (user_email, title, model, project_id, ephemeral) VALUES ($1, $2, 'm', $3, $4) RETURNING id`, [email, title, project, ephemeral]))[0].id)
const BODY = {
  deck: (m) => ['slides', JSON.stringify([`<section>${m}</section>`]), '::jsonb'],
  spreadsheet: (m) => ['spec', JSON.stringify({ sheets: [{ name: m, rows: [] }] }), '::jsonb'],
  document: (m) => ['markdown', `# ${m}`, ''],
}
/** An artifact made as v1 and edited up to version `n` (so v1..vn exist as sealed rows). `at` pins updated_at (a tie on purpose). */
async function artifact(kind, email, s, title, { n = 1, at = null } = {}) {
  const [col, val, cast] = BODY[kind](`${title}-v1`)
  const id = String((await q(`INSERT INTO ${TABLE[kind]} (session_id, user_email, title, ${col}) VALUES ($1, $2, $3, $4${cast}) RETURNING id`, [s, email, title, val]))[0].id)
  for (let k = 2; k <= n; k++) {
    const [c2, v2, cast2] = BODY[kind](`${title}-v${k}`)
    await q(`UPDATE ${TABLE[kind]} SET ${c2} = $2${cast2}, version_no = version_no + 1, revision = revision + 1 WHERE id = $1`, [id, v2])
  }
  if (at) await q(`UPDATE ${TABLE[kind]} SET updated_at = $2, created_at = $2 WHERE id = $1`, [id, at])
  return id
}
const image = async (email, s, prompt, at) => String((await q(`INSERT INTO chat_images (session_id, user_email, prompt, volume_path, created_at) VALUES ($1, $2, $3, '/Volumes/c/s/v/' || $3 || '.png', $4) RETURNING id`, [s, email, prompt, at]))[0].id)

let tokenSeq = 0
const token = () => `v6${stamp}${++tokenSeq}`.padEnd(22, 'x').slice(0, 22)
/** A share row plus its recipient. `kind` chat → `sessionId`; kind artifact → (artifactKind, artifactId). */
async function share({ kind, mode, sessionId, artifactKind = null, artifactId = null, by = BOB, to = ALICE, role = 'view', snapshot = null, expires = `now() + interval '30 days'`, revoked = false }) {
  const snap = mode === 'snapshot' ? JSON.stringify(snapshot ?? { v: 1, artifact: { kind: artifactKind, title: 't' } }) : null
  // the share's title is the artifact's at share time
  const title = artifactKind && TABLE[artifactKind] ? (await q(`SELECT title FROM ${TABLE[artifactKind]} WHERE id = $1`, [artifactId]))[0].title : 'shared chat'
  const r = await q(
    `INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at, snapshot, snapshot_bytes, revoked_at)
     VALUES ($1, $2, $3, $4, $5, $6, $10, lower($7::text), ${expires}, $8::jsonb, $9, ${revoked ? 'now()' : 'NULL'}) RETURNING id`,
    [token(), mode, kind, sessionId, artifactKind, artifactId, by, snap, snap ? snap.length : null, title]
  )
  const id = String(r[0].id)
  await q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, $3, lower($4::text))`, [id, to, role, by])
  return id
}
async function shareVersions(shareId, kind, artifactId, nos) {
  for (const n of nos) await q(`INSERT INTO share_versions (share_id, version_id) SELECT $1, id FROM artifact_versions WHERE artifact_kind = $2 AND artifact_id = $3 AND version_no = $4`, [shareId, kind, artifactId, n])
}

async function seed() {
  const t = (m) => `2026-11-${String(m).padStart(2, '0')}T12:00:00.000000Z`
  // the admin switch: live sharing is OFF until an administrator turns it on
  await q(`INSERT INTO app_settings (key, value, updated_by_hash) VALUES ('sharing', '{"live":"on"}'::jsonb, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`)
  fx.p = String((await q(`INSERT INTO projects (name, created_by) VALUES ('P', $1) RETURNING id`, [ALICE]))[0].id)
  await q(`INSERT INTO project_members (project_id, kind, principal, role) VALUES ($1, 'user', $2, 'view')`, [fx.p, BOB])
  fx.aPersonal = await session(ALICE, 'alice personal')
  fx.aProject = await session(ALICE, 'alice project chat', { project: fx.p })
  fx.aTemp = await session(ALICE, 'alice temp', { ephemeral: true })
  fx.bChat = await session(BOB, 'bob chat shared live (view)')
  fx.bOther = await session(BOB, 'bob chat not shared')
  fx.cChat = await session(CARL, 'carl chat')

  // Alice: owner items
  fx.a = {
    deck: await artifact('deck', ALICE, fx.aPersonal, 'A deck', { n: 3, at: t(10) }),
    sheet: await artifact('spreadsheet', ALICE, fx.aPersonal, 'A sheet', { at: t(11) }),
    doc: await artifact('document', ALICE, fx.aPersonal, 'A doc', { at: t(12) }),
    image: await image(ALICE, fx.aPersonal, 'a cat', t(13)),
    projDeck: await artifact('deck', BOB, fx.aProject, 'Project deck by Bob', { at: t(14) }),
    tempDeck: await artifact('deck', ALICE, fx.aTemp, 'A temporary deck', { at: t(16) }),
  }
  // superseded: a legacy copy and the head that replaced it (Alice reaches the head → hidden)
  fx.old = await artifact('deck', ALICE, fx.aPersonal, 'Old copy of A deck', { at: t(9) })
  await q(`UPDATE chat_decks SET superseded_by = $2 WHERE id = $1`, [fx.old, fx.a.deck])
  // a superseded row whose successor she CANNOT reach (Carl's) stays listed (delta m)
  fx.cSheet = await artifact('spreadsheet', CARL, fx.cChat, 'C sheet', { at: t(20) })
  fx.oldNoHead = await artifact('spreadsheet', ALICE, fx.aPersonal, 'Old sheet whose head is not hers', { at: t(8) })
  await q(`UPDATE chat_spreadsheets SET superseded_by = $2 WHERE id = $1`, [fx.oldNoHead, fx.cSheet])

  // Bob's things, reached by Alice in different ways
  fx.b = {
    both: await artifact('deck', BOB, fx.bChat, 'B deck (chat share AND artifact share)', { n: 2, at: t(17) }),
    chatOnly: await artifact('document', BOB, fx.bChat, 'B doc (chat share only)', { at: t(18) }),
    versions: await artifact('document', BOB, fx.bOther, 'B doc (versions share)', { n: 8, at: t(19) }),
    legacy: await artifact('spreadsheet', BOB, fx.bOther, 'B sheet (legacy snapshot share)', { at: t(21) }),
    liveView: await artifact('deck', BOB, fx.bOther, 'B deck (live view share)', { at: t(22) }),
    manage: await artifact('document', BOB, fx.bOther, 'B doc (live manage share)', { at: t(23) }),
    hidden: await artifact('deck', BOB, fx.bOther, 'B deck NOT shared', { at: t(24) }),
    revoked: await artifact('deck', BOB, fx.bOther, 'B deck, share revoked', { at: t(25) }),
    expired: await artifact('deck', BOB, fx.bOther, 'B deck, share expired', { at: t(26) }),
    image: await image(BOB, fx.bOther, 'b dog (live view share)', t(27)),
    // reached by a live view share AND a legacy snapshot made later: two routes whose dates differ (the head's edit, the snapshot's creation)
    dual: await artifact('deck', BOB, fx.bOther, 'B deck (live view + legacy snapshot)', { at: t(3) }),
  }
  fx.shares = {
    chat: await share({ kind: 'chat', mode: 'live', sessionId: fx.bChat }),
    both: await share({ kind: 'artifact', mode: 'live', sessionId: fx.bChat, artifactKind: 'deck', artifactId: fx.b.both, role: 'edit' }),
    versions: await share({ kind: 'artifact', mode: 'snapshot', sessionId: fx.bOther, artifactKind: 'document', artifactId: fx.b.versions, snapshot: { v: 2, versions: 'ref' } }),
    legacy: await share({ kind: 'artifact', mode: 'snapshot', sessionId: fx.bOther, artifactKind: 'spreadsheet', artifactId: fx.b.legacy }),
    liveView: await share({ kind: 'artifact', mode: 'live', sessionId: fx.bOther, artifactKind: 'deck', artifactId: fx.b.liveView, role: 'view' }),
    manage: await share({ kind: 'artifact', mode: 'live', sessionId: fx.bOther, artifactKind: 'document', artifactId: fx.b.manage, role: 'manage' }),
    image: await share({ kind: 'artifact', mode: 'live', sessionId: fx.bOther, artifactKind: 'image', artifactId: fx.b.image, role: 'view' }),
    dualLive: await share({ kind: 'artifact', mode: 'live', sessionId: fx.bOther, artifactKind: 'deck', artifactId: fx.b.dual, role: 'view' }),
    dualSnap: await share({ kind: 'artifact', mode: 'snapshot', sessionId: fx.bOther, artifactKind: 'deck', artifactId: fx.b.dual }),
    revoked: await share({ kind: 'artifact', mode: 'live', sessionId: fx.bOther, artifactKind: 'deck', artifactId: fx.b.revoked, revoked: true }),
    expired: await share({ kind: 'artifact', mode: 'live', sessionId: fx.bOther, artifactKind: 'deck', artifactId: fx.b.expired, expires: `now() - interval '1 day'` }),
  }
  await shareVersions(fx.shares.versions, 'document', fx.b.versions, [3, 7])
  // the versions-shared document is itself a legacy duplicate whose head Alice cannot reach: she keeps seeing it (delta m)
  fx.bNewer = await artifact('document', BOB, fx.bOther, 'B doc newer head (not shared)', { at: t(28) })
  await q(`UPDATE chat_documents SET superseded_by = $2 WHERE id = $1`, [fx.b.versions, fx.bNewer])
}

/** fn(app) inside a transaction carrying this identity (rolled back). */
async function asIdentity(email, fn) {
  await app.query('BEGIN')
  try {
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.user_groups', '[]', true)`, [email ?? ''])
    return await fn(app)
  } finally {
    await app.query('ROLLBACK')
  }
}
const parse = (query) => {
  const r = parseArtifactsQuery(query)
  assert.equal(r.ok, true, JSON.stringify(r))
  return r
}
const all = (email, query = {}) => asIdentity(email, (c) => listArtifactsTx(c, email, parse({ scope: 'all', ...query })))
const key = (i) => `${i.kind}:${i.id}`
const accessOf = (page) => Object.fromEntries(page.items.map((i) => [key(i), i.access]))
const walk = async (email, limit, query = {}) => {
  const seen = []
  let cursor
  let pages = 0
  do {
    const page = await all(email, { limit: String(limit), ...query, ...(cursor ? { cursor } : {}) })
    seen.push(...page.items.map(key))
    cursor = page.nextCursor
    assert.ok(++pages < 200, 'the walk terminates')
  } while (cursor)
  return seen
}

test('scope=all: ONE item per artifact, the highest access wins, and every route into an artifact is named', { skip: SKIP }, async () => {
  const page = await all(ALICE, { limit: '50' })
  assert.deepEqual(accessOf(page), {
    [`deck:${fx.a.deck}`]: 'owner',
    [`spreadsheet:${fx.a.sheet}`]: 'owner',
    [`document:${fx.a.doc}`]: 'owner',
    [`image:${fx.a.image}`]: 'owner',
    [`deck:${fx.a.projDeck}`]: 'project',
    [`spreadsheet:${fx.oldNoHead}`]: 'owner',
    // reached by the chat share (view) AND the artifact share (edit): one item, the edit
    [`deck:${fx.b.both}`]: 'edit',
    [`document:${fx.b.chatOnly}`]: 'chat_live_view',
    [`document:${fx.b.versions}`]: 'versions',
    [`spreadsheet:${fx.b.legacy}`]: 'legacy_snapshot',
    [`deck:${fx.b.liveView}`]: 'all_versions',
    [`document:${fx.b.manage}`]: 'manage',
    [`image:${fx.b.image}`]: 'all_versions',
    [`deck:${fx.b.dual}`]: 'all_versions',
  })
  assert.equal(new Set(page.items.map(key)).size, page.items.length, 'no artifact twice')
  assert.equal(page.nextCursor, null)
})

test('scope=all: the item shape carries access, version fields and the phase; an owned item opens its chat, a received one its share', { skip: SKIP }, async () => {
  const items = Object.fromEntries((await all(ALICE, { limit: '50' })).items.map((i) => [key(i), i]))
  const mine = items[`deck:${fx.a.deck}`]
  assert.equal(mine.title, 'A deck')
  assert.equal(mine.access, 'owner')
  assert.equal(mine.versionNo, 3)
  assert.equal(mine.versionCount, 3)
  assert.equal(mine.phase, 'idle')
  assert.equal(mine.sessionId, fx.aPersonal)
  assert.equal(mine.readOnly, false)
  assert.equal(mine.owner, ALICE)
  assert.equal(mine.share, null)
  const proj = items[`deck:${fx.a.projDeck}`]
  assert.equal(proj.projectId, fx.p)
  assert.equal(proj.access, 'project')
  const recv = items[`deck:${fx.b.both}`]
  assert.equal(recv.sessionId, null, 'a recipient has no chat of her own to open')
  assert.equal(recv.readOnly, true)
  assert.equal(recv.owner, BOB)
  assert.equal(recv.share.mode, 'live')
  assert.equal(recv.share.myRole, 'edit')
  assert.match(recv.share.token, /^v6/)
  const legacy = items[`spreadsheet:${fx.b.legacy}`]
  assert.equal(legacy.share.mode, 'snapshot')
  assert.equal(legacy.share.myRole, 'view')
  assert.equal(items[`document:${fx.b.manage}`].share.myRole, 'manage')
})

test('scope=all: a `versions` recipient sees the numbers she was given and never the head', { skip: SKIP }, async () => {
  const item = (await all(ALICE, { limit: '50' })).items.find((i) => i.id === fx.b.versions && i.kind === 'document')
  assert.ok(item, 'listed')
  assert.deepEqual(item.sharedVersionNos, [3, 7])
  assert.equal(item.versionNo, 7)
  assert.equal(item.versionCount, 2)
  assert.equal(item.phase, 'idle')
  assert.equal(item.share.mode, 'snapshot')
  assert.equal(item.sessionId, null)
  // never the head's columns: the item is metadata and the title is the version's
  assert.doesNotMatch(JSON.stringify(item), /B doc \(versions share\)-v|markdown|slides|spec/)
  // and the head itself stays unreachable to her, through this list or any other
  const head = await asIdentity(ALICE, (c) => c.query(`SELECT id FROM chat_documents WHERE id = $1`, [fx.b.versions]))
  assert.equal(head.rows.length, 0)
  // v5 is not among hers
  assert.ok(!JSON.stringify(item).includes('"5"'))
})

test('scope=all: superseded rows are hidden only from a caller who can reach the head that replaced them (delta m)', { skip: SKIP }, async () => {
  const keys = (await all(ALICE, { limit: '50' })).items.map(key)
  assert.ok(!keys.includes(`deck:${fx.old}`), 'the old copy of a deck whose head is hers is hidden')
  assert.ok(keys.includes(`deck:${fx.a.deck}`), 'the head stays')
  assert.ok(keys.includes(`spreadsheet:${fx.oldNoHead}`), 'a superseded row whose head she cannot reach keeps listing')
  assert.ok(keys.includes(`document:${fx.b.versions}`), 'a recipient whose only access is a share of an older copy keeps seeing it')
  // Bob reaches the head of his own old copy: hidden for him as well
  const bob = (await all(BOB, { limit: '50' })).items.map(key)
  assert.ok(!bob.includes(`document:${fx.b.versions}`), 'the owner of the head does not see the older copy')
  assert.ok(bob.includes(`document:${fx.bNewer}`))
})

test('scope=all: temporary chats, other users, unshared artifacts and revoked, expired or removed shares never list (IDOR)', { skip: SKIP }, async () => {
  const keys = (await all(ALICE, { limit: '50' })).items.map(key)
  for (const gone of [`deck:${fx.a.tempDeck}`, `deck:${fx.b.hidden}`, `deck:${fx.b.revoked}`, `deck:${fx.b.expired}`, `spreadsheet:${fx.cSheet}`, `document:${fx.bNewer}`]) assert.ok(!keys.includes(gone), gone)
  assert.deepEqual((await all(CARL, { limit: '50' })).items.map(key), [`spreadsheet:${fx.cSheet}`], 'Carl sees his own and nothing of the others')
  // a recipient removed from the share loses the artifact
  await q(`DELETE FROM share_recipients WHERE share_id = $1`, [fx.shares.liveView])
  try {
    assert.ok(!(await all(ALICE, { limit: '50' })).items.map(key).includes(`deck:${fx.b.liveView}`))
  } finally {
    await q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, 'view', lower($3::text))`, [fx.shares.liveView, ALICE, BOB])
  }
})

test('scope=all: no identity lists nothing; the kind filter and the title search apply to every route', { skip: SKIP }, async () => {
  assert.deepEqual((await all(null, { limit: '50' })).items, [])
  assert.deepEqual((await all('', { limit: '50' })).items, [])
  const decks = (await all(ALICE, { kind: 'deck', limit: '50' })).items
  assert.ok(decks.length >= 4 && decks.every((i) => i.kind === 'deck'))
  assert.deepEqual((await all(ALICE, { kind: 'image', limit: '50' })).items.map((i) => i.title).sort(), ['a cat', 'b dog (live view share)'])
  assert.deepEqual((await all(ALICE, { q: 'sheet (legacy', limit: '50' })).items.map((i) => i.id), [fx.b.legacy])
  assert.deepEqual((await all(ALICE, { q: 'B DOC', limit: '50' })).items.map(key).sort(), [`document:${fx.b.chatOnly}`, `document:${fx.b.manage}`, `document:${fx.b.versions}`].sort())
  assert.deepEqual((await all(ALICE, { q: '%', limit: '50' })).items, [])
})

test('scope=all keyset: every artifact once, none skipped, at every page size, across ties on updated_at', { skip: SKIP }, async () => {
  // ties on the timestamp, across kinds and routes
  const tie = '2026-12-01T00:00:00.123456Z'
  const s = await session(ALICE, 'tie chat')
  for (let i = 0; i < 3; i++) await artifact('deck', ALICE, s, `tie deck ${i}`, { at: tie })
  for (let i = 0; i < 3; i++) await artifact('document', ALICE, s, `tie doc ${i}`, { at: tie })
  const full = (await all(ALICE, { limit: '50' })).items.map(key)
  assert.equal(new Set(full).size, full.length)
  assert.ok(full.length >= 19)
  for (const size of [1, 2, 3, 5, 7]) {
    const seen = await walk(ALICE, size)
    assert.deepEqual(seen, full, `page size ${size}: the same artifacts in the same order, none twice or skipped`)
  }
  assert.deepEqual(await walk(ALICE, 3, { kind: 'document' }), (await all(ALICE, { kind: 'document', limit: '50' })).items.map(key))
})

test('scope=all keyset: an artifact reached by two routes with different dates is listed ONCE (the winner\'s date), never on a second page', { skip: SKIP }, async () => {
  // b.dual: its live share reads the head's date (Nov 3), its legacy snapshot the share's creation (now): the winner's date is the one that counts
  const dual = (await all(ALICE, { limit: '50' })).items.find((i) => i.id === fx.b.dual)
  assert.equal(dual.access, 'all_versions')
  assert.ok(dual.updatedAt.startsWith('2026-11-03'), dual.updatedAt)
  const full = (await all(ALICE, { limit: '50' })).items.map(key)
  for (const size of [1, 2, 4]) assert.equal((await walk(ALICE, size)).filter((k) => k === `deck:${fx.b.dual}`).length, 1)
  assert.equal(full.filter((k) => k === `deck:${fx.b.dual}`).length, 1)
})

// Cheap diagnostics for the cost test (the 771 s run of PR #313 left no trace of WHICH phase stalled): every phase logs its elapsed time, and a phase
// that runs past SLOW_PHASE_MS also logs, every SLOW_PHASE_MS, what the backends of this database wait on (pg_stat_activity wait events and the
// ungranted locks), so a repeat names the cause. Nothing here limits or changes the test.
const SLOW_PHASE_MS = 20_000
async function timed(name, fn) {
  const t0 = Date.now()
  if (!timed.logged) {
    timed.logged = true
    const j = await superuser(`SELECT current_setting('server_version') AS v, current_setting('jit') AS jit, pg_jit_available() AS jit_available_now`, [], DB).then((r) => r.rows[0], () => ({}))
    const d = await superuser(`SELECT setconfig FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase WHERE d.datname = $1`, [DB]).then((r) => r.rows.map((x) => x.setconfig), () => [])
    console.log(`[cost-test] postgres ${JSON.stringify(j)} database settings ${JSON.stringify(d)}`)
  }
  const watchdog = setInterval(async () => {
    const waits = await superuser(
      `SELECT pid, state, wait_event_type, wait_event, round(extract(epoch FROM now() - query_start)) AS secs, left(query, 120) AS query
         FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid() ORDER BY query_start`,
      [DB]
    ).then((r) => r.rows, (e) => [{ error: e.message }])
    const locks = await superuser(`SELECT l.pid, l.locktype, l.mode FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE a.datname = $1 AND NOT l.granted`, [DB]).then((r) => r.rows, () => [])
    console.log(`[cost-test] SLOW phase "${name}" ${Date.now() - t0} ms so far; backends: ${JSON.stringify(waits)}; ungranted locks: ${JSON.stringify(locks)}`)
  }, SLOW_PHASE_MS)
  try {
    return await fn()
  } finally {
    clearInterval(watchdog)
    console.log(`[cost-test] phase "${name}": ${Date.now() - t0} ms`)
  }
}

test('scope=all cost: 5,000 artifacts, the first page in <= 20 statements and no per-row function call (work counted, not time)', { skip: SKIP, timeout: 180_000 }, async () => {
  const s = await session(DAVE, 'dave chat')
  const gen = (table, col, val, cast, n, offset) =>
    q(
      `INSERT INTO ${table} (session_id, user_email, title, ${col}, updated_at, created_at)
       SELECT $1, $2, 'dave ' || g, $3${cast}, now() - (g + $5) * interval '1 second', now() - (g + $5) * interval '1 second' FROM generate_series(1, $4::int) g`,
      [s, DAVE, val, n, offset]
    )
  await timed('seed 5,000 artifacts', async () => {
    await gen('chat_decks', 'slides', '["<section>x</section>"]', '::jsonb', 2500, 0)
    await gen('chat_documents', 'markdown', '# x', '', 1500, 3000)
    await gen('chat_spreadsheets', 'spec', '{"sheets":[]}', '::jsonb', 1000, 6000)
  })
  assert.equal(Number((await q(`SELECT (SELECT count(*) FROM chat_decks WHERE user_email = $1) + (SELECT count(*) FROM chat_documents WHERE user_email = $1) + (SELECT count(*) FROM chat_spreadsheets WHERE user_email = $1) AS n`, [DAVE]))[0].n), 5000)
  // one more route into a few of them, so the dedup has work to do
  const some = await q(`SELECT id FROM chat_decks WHERE user_email = $1 ORDER BY id LIMIT 3`, [DAVE])
  for (const r of some) await share({ kind: 'artifact', mode: 'live', sessionId: s, artifactKind: 'deck', artifactId: String(r.id), by: DAVE, to: ALICE })

  // The statistics are final before anything is measured: the plan the list gets depends on them (autovacuum would analyze the seed at an
  // arbitrary moment, and the plan, hence the fixed policy cost below, would change under the test). ANALYZE here makes it one plan, always.
  await timed('ANALYZE', () => q('ANALYZE'))
  const listCalls = async (email, limit, mutate = (sql) => sql) => {
    // The calls are read INSIDE the transaction that runs the list, from pg_stat_xact_user_functions: the backend's own transaction-local
    // counter, exact and immediate. The cluster-wide pg_stat_user_functions is flushed lazily (an idle backend reports every 1-10 s), so a
    // snapshot before and after also caught the seed and the previous tests of this file landing in the window.
    let counted = {}
    const st = []
    // pg_stat_xact_user_functions keeps a backend's pending counts until they are flushed, so it also carries the earlier transactions of this
    // connection: the list's own work is the difference between two reads taken inside the one transaction around it
    const read = async (c) => Object.fromEntries((await c.query(`SELECT funcname, calls FROM pg_stat_xact_user_functions WHERE schemaname = 'ai_prism'`)).rows.map((r) => [r.funcname, Number(r.calls)]))
    const page = await asIdentity(email, async (c) => {
      const before = await read(c)
      const p = await listArtifactsTx({ query: (sql, params) => (st.push(String(sql)), c.query(mutate(String(sql)), params)) }, email, parse({ scope: 'all', limit: String(limit) }))
      const after = await read(c)
      counted = Object.fromEntries(Object.entries(after).map(([f, n]) => [f, n - (before[f] ?? 0)]))
      return { p, st }
    })
    return { page: page.p, statements: page.st, calls: Object.fromEntries(Object.entries(counted).filter(([, n]) => n > 0)) }
  }
  // The policies of the tables are evaluated by the database with a FIXED cost per statement (their sets: a few hundred calls however many rows
  // there are, and which functions depends on the plan). A function called per row is what GROWS, and it grows along two axes, both measured:
  //   - with the rows SCANNED: the 5,000-artifact user against a user with ONE artifact (the same plan, the same constant), over the page size;
  //   - with the rows RETURNED: the same 5,000-artifact user asking for 1 row and for 50 (49 more rows returned, the plan and the constant equal),
  //     where any growth above a few calls is a call per returned row (a 49-row difference cannot hide in a plan constant).
  const small = await session(CARL, 'carl chat')
  await artifact('document', CARL, small, 'carl one')
  const perRowCalls = async (mutate) => {
    const base = await listCalls(CARL, 24, mutate)
    const big = await listCalls(DAVE, 24, mutate)
    const one = await listCalls(DAVE, 1, mutate)
    const fifty = await listCalls(DAVE, 50, mutate)
    const grow = (hi, lo) => Object.keys({ ...hi.calls, ...lo.calls }).map((f) => [f, (hi.calls[f] ?? 0) - (lo.calls[f] ?? 0)]).filter(([, n]) => n > 0)
    return { base, big, one, fifty, scanned: grow(big, base).filter(([, n]) => n > 24), returned: grow(fifty, one).filter(([, n]) => n > 5), total: grow(big, base).reduce((a, [, n]) => a + n, 0) }
  }
  const { base, big, one, fifty, scanned, returned, total } = await timed('page cost', () => perRowCalls())
  assert.equal(big.page.items.length, 24)
  assert.ok(big.page.nextCursor)
  assert.equal(one.page.items.length, 1)
  assert.equal(fifty.page.items.length, 50)
  assert.ok(big.statements.length <= 20, `${big.statements.length} statements`)
  assert.ok(Object.keys(big.calls).length > 0, 'function statistics are on')
  const shown = `base ${JSON.stringify(base.calls)} big ${JSON.stringify(big.calls)} limit1 ${JSON.stringify(one.calls)} limit50 ${JSON.stringify(fifty.calls)}`
  assert.deepEqual(scanned, [], `no function called per row scanned: ${shown}`)
  assert.deepEqual(returned, [], `no function called per row returned: ${shown}`)
  assert.ok(total <= 150, shown)
  // the detector detects: one volatile, tracked function evaluated once per returned row of the outer SELECT (the mutation of QA r1 on PR #315,
  // 23 calls over a one-row baseline) must be caught by the returned-rows axis, and one evaluated per scanned row by the scanned-rows axis
  await raw.query(`CREATE OR REPLACE FUNCTION ai_prism.aip_probe_row() RETURNS integer LANGUAGE plpgsql VOLATILE AS $f$ BEGIN RETURN 1; END $f$`)
  await raw.query(`GRANT EXECUTE ON FUNCTION ai_prism.aip_probe_row() TO PUBLIC`)
  const perReturned = (sql) => sql.replace('SELECT x.*, to_char(', 'SELECT x.*, ai_prism.aip_probe_row() AS probe, to_char(')
  const perScanned = (sql) => sql.replace('SELECT DISTINCT ON (u.kind, u.id) u.*', 'SELECT DISTINCT ON (u.kind, u.id) u.*, ai_prism.aip_probe_row() AS probe')
  const m1 = await perRowCalls(perReturned)
  assert.ok(m1.returned.some(([f]) => f === 'aip_probe_row'), `the per-returned-row mutation is caught: ${JSON.stringify(m1.returned)}`)
  const m2 = await perRowCalls(perScanned)
  assert.ok(m2.scanned.some(([f]) => f === 'aip_probe_row') || m2.returned.some(([f]) => f === 'aip_probe_row'), `the per-scanned-row mutation is caught: ${JSON.stringify([m2.scanned, m2.returned])}`)
  const statements = big.statements
  // and the SQL of the list names no per-row function of its own
  assert.doesNotMatch(statements.join('\n'), /aip_share_rank|aip_share_valid|aip_share_access|aip_my_groups|artifactReadSql/)
  // the whole 5,000 walk is correct and a recipient with the 3 shares sees them exactly once
  const seen = await timed('keyset walk (5,000 rows, 100 pages)', () => walk(DAVE, 50))
  assert.equal(seen.length, 5000)
  assert.equal(new Set(seen).size, 5000)
})

test('/state supersededBy: the owner reads the id of the artifact that replaced this copy; a caller who cannot reach it does not (delta m)', { skip: SKIP }, async () => {
  const state = (email, kind, id) => asIdentity(email, (c) => getArtifactState(c, email, kind, id))
  const own = await state(ALICE, 'deck', fx.old)
  assert.equal(own.supersededBy, fx.a.deck)
  assert.equal(typeof own.supersededBy, 'string')
  // a head that replaced nothing carries no field at all
  assert.ok(!('supersededBy' in (await state(ALICE, 'deck', fx.a.deck))))
  // Alice reads the old sheet but the head is Carl's: the field is omitted, not null, not the id
  const hidden = await state(ALICE, 'spreadsheet', fx.oldNoHead)
  assert.ok(hidden)
  assert.ok(!('supersededBy' in hidden), JSON.stringify(hidden))
  assert.ok(!JSON.stringify(hidden).includes(fx.cSheet))
  // Bob reads Alice's old deck through a live view share of the OLD copy only: no successor, no field; share the head too and it appears
  const shareOld = await share({ kind: 'artifact', mode: 'live', sessionId: fx.aPersonal, artifactKind: 'deck', artifactId: fx.old, by: ALICE, to: BOB, role: 'view' })
  const viaOld = await state(BOB, 'deck', fx.old)
  assert.ok(viaOld)
  assert.ok(!('supersededBy' in viaOld), JSON.stringify(viaOld))
  await share({ kind: 'artifact', mode: 'live', sessionId: fx.aPersonal, artifactKind: 'deck', artifactId: fx.a.deck, by: ALICE, to: BOB, role: 'view' })
  assert.equal((await state(BOB, 'deck', fx.old)).supersededBy, fx.a.deck)
  assert.ok(shareOld)
  // a stranger reads nothing at all
  assert.equal(await state(CARL, 'deck', fx.old), null)
})

test('scope=all chooses artifact manage over chat edit when both reach the same artifact', { skip: SKIP }, async () => {
  const id = await artifact('document', BOB, fx.bOther, 'B document reached by chat edit and artifact manage')
  await share({ kind: 'chat', mode: 'live', sessionId: fx.bOther, by: BOB, to: ALICE, role: 'edit' })
  await share({ kind: 'artifact', mode: 'live', sessionId: fx.bOther, artifactKind: 'document', artifactId: id, by: BOB, to: ALICE, role: 'manage' })
  const item = (await all(ALICE, { limit: '50' })).items.find((x) => x.kind === 'document' && x.id === id)
  assert.ok(item)
  assert.equal(item.access, 'manage')
  assert.equal(item.share.myRole, 'manage')
})

test('scope=all: every pair of accesses that can reach ONE artifact lists it once, as the stronger of the two (table test over the real SQL)', { skip: SKIP }, async () => {
  const ORDER = ['owner', 'project', 'manage', 'edit', 'chat_live_manage', 'chat_live_edit', 'chat_live_view', 'all_versions', 'versions', 'legacy_snapshot']
  assert.deepEqual(Object.keys(ACCESS_RANK).sort(), [...ORDER].sort())
  // an artifact in a chat that Alice owns (owner), is in her project (project) or is Bob's (every grant); a route is added to it by a share
  const CHAT_ROLE = { chat_live_manage: 'manage', chat_live_edit: 'edit', chat_live_view: 'view' }
  const ART_ROLE = { manage: 'manage', edit: 'edit', all_versions: 'view' }
  const chats = {}
  const home = async (a) => (chats[a] ??= a === 'owner' ? fx.aPersonal : a === 'project' ? fx.aProject : null)
  let n = 0
  const made = []
  for (let i = 0; i < ORDER.length; i++) {
    for (let j = i + 1; j < ORDER.length; j++) {
      const [strong, weak] = [ORDER[i], ORDER[j]]
      // an artifact lives in ONE chat: it cannot be both Alice's personal one and a project one
      if (strong === 'owner' && weak === 'project') continue
      // a project chat cannot be shared live (D88, use_project_membership): a live grant never coexists with `project`
      if (strong === 'project' && !['versions', 'legacy_snapshot'].includes(weak)) continue
      const inherent = [strong, weak].find((a) => a === 'owner' || a === 'project')
      const by = inherent ? ALICE : BOB
      const sess = inherent ? await home(inherent) : await session(BOB, `pair chat ${++n}`)
      const title = `PAIR ${strong} over ${weak}`
      const id = await artifact('document', inherent ? ALICE : BOB, sess, title, { n: 2 })
      for (const a of [strong, weak]) {
        if (a === 'owner' || a === 'project') continue
        if (CHAT_ROLE[a]) await share({ kind: 'chat', mode: 'live', sessionId: sess, by, role: CHAT_ROLE[a] })
        else if (ART_ROLE[a]) await share({ kind: 'artifact', mode: 'live', sessionId: sess, artifactKind: 'document', artifactId: id, by, role: ART_ROLE[a] })
        else if (a === 'versions') await shareVersions(await share({ kind: 'artifact', mode: 'snapshot', sessionId: sess, artifactKind: 'document', artifactId: id, by, snapshot: { v: 2, versions: 'ref' } }), 'document', id, [1])
        else await share({ kind: 'artifact', mode: 'snapshot', sessionId: sess, artifactKind: 'document', artifactId: id, by })
      }
      made.push({ id, strong, weak, title })
    }
  }
  assert.equal(made.length, 38, '45 pairs, minus owner+project (one chat) and the 6 live grants on a project chat (refused by the database); the pure table test covers all 45')
  const listed = (await walk(ALICE, 50, { kind: 'document', q: 'PAIR ' })).map((k) => k.split(':')[1])
  const items = []
  let cursor
  do {
    const page = await all(ALICE, { kind: 'document', q: 'PAIR ', limit: '50', ...(cursor ? { cursor } : {}) })
    items.push(...page.items)
    cursor = page.nextCursor
  } while (cursor)
  assert.equal(items.length, made.length, 'one item per artifact, whatever the number of routes')
  assert.equal(listed.length, made.length)
  for (const m of made) {
    const item = items.find((x) => x.id === m.id)
    assert.ok(item, m.title)
    assert.equal(item.access, m.strong, `${m.title}: got ${item.access}`)
  }
  // the role a card shows follows the winner too
  assert.equal(items.find((x) => x.id === made.find((m) => m.strong === 'manage' && m.weak === 'chat_live_edit').id).share.myRole, 'manage')
})
