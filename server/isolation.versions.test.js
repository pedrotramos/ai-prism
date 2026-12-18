// The versions API (v2-scope versioning-v3, design-versioning.md §4.7, §6, §7 isolation tests 1-8 and 12, §12 deltas) AT THE DATABASE: the real SQL of
// GET state / versions / versions/:n and of POST versions (save version) and versions/:n/restore (server/db/artifactVersions.ts and
// server/db/artifactVersionsApi.ts) runs as the app role (ai_prism_app: not the owner, no BYPASSRLS), inside a transaction carrying the identity exactly as
// server/db/pool.ts withTx sets it. What is proven:
//   1  a stranger cannot list another user's versions (every kind)          7  a live VIEW recipient cannot restore or save a version
//   2  a stranger cannot GET another user's vN (nor reach it through his own artifact id)   8  a live EDIT recipient restores (vN+1 of the same id)
//   3  a stranger cannot restore: the artifact is unchanged                 12 a live share that never expires (NULL) keeps working
//   4  a stranger cannot save a version: the artifact is unchanged            + a restore under a foreign lease: busy, the artifact unchanged
//   5  a stranger cannot read another user's /state                           + a legacy row lists a synthetic v1 and restores into v2 (v1 sealed `legacy`)
//   6  a live VIEW recipient reads every version, the ones made later too    + the history never rewrites: restore writes vN+1, a dirty draft is sealed first
// Tests 9-11 (a share of chosen versions, revoked, expired) belong to versioning-v5. No content in any answer but a version's own GET.
//
//   node --test server/isolation.versions.test.js     (a local Postgres with pgvector; skipped without one)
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
const who = (n) => `v3-${n}-${stamp}@test.invalid`
const ALICE = who('alice') // owns everything
const BOB = who('bob') // a stranger
const VIEWER = who('viewer') // live view recipient of Alice's artifact shares
const EDITOR = who('editor') // live edit recipient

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
  const name = `v3_db_${stamp}_${createdDbs.length + 1}`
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
    await c.query(`INSERT INTO app_settings (key, value, updated_by_hash) VALUES ('sharing', '{"live":"on"}'::jsonb, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`)
  } finally {
    await c.end().catch(() => {})
  }
  return name
}

let DB
let raw
let app
const fx = {}
const { getArtifactState, listArtifactVersionMetas, getArtifactVersion } = await import('./db/artifactVersions.ts')
const { sealDraftTx, restoreVersionTx } = await import('./db/artifactVersionsApi.ts')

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
const KINDS = ['deck', 'spreadsheet', 'document']
const TABLE = { deck: 'chat_decks', spreadsheet: 'chat_spreadsheets', document: 'chat_documents' }
/** the SET clause and parameter that give an artifact the content "marker" (the three kinds keep it in different columns) */
const content = (kind, marker) =>
  kind === 'deck' ? ['slides = $2::jsonb', JSON.stringify([`<section>${marker}</section>`])] : kind === 'spreadsheet' ? ['spec = $2::jsonb', JSON.stringify({ sheets: [{ name: marker, rows: [] }] })] : ['markdown = $2', `# ${marker}`]
const markerOf = (kind, c) => (kind === 'deck' ? String(c.slides[0]).replace(/<\/?section>/g, '') : kind === 'spreadsheet' ? c.spec.sheets[0].name : c.markdown.replace(/^# /, ''))

const session = async (email, title) => String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, $2, 'm') RETURNING id`, [email, title]))[0].id)
/** An artifact made as v1 and edited up to version `n` (its content at version k is "<title>-v<k>"). */
async function artifact(kind, email, s, title, n = 3) {
  const [set, p] = content(kind, `${title}-v1`)
  const col = set.split(' ')[0]
  const cast = set.includes('::jsonb') ? '::jsonb' : ''
  // the head INSERT writes v1 sealed (the trigger), with this content
  const id = String((await q(`INSERT INTO ${TABLE[kind]} (session_id, user_email, title, ${col}) VALUES ($1, $2, $3, $4${cast}) RETURNING id`, [s, email, title, p]))[0].id)
  return { id, bump: (k) => bump(kind, id, `${title}-v${k}`), upto: n }
}
async function bump(kind, id, marker) {
  const [set, p] = content(kind, marker)
  await q(`UPDATE ${TABLE[kind]} SET ${set}, version_no = version_no + 1, revision = revision + 1 WHERE id = $1`, [id, p])
}
const headRow = async (kind, id) => (await q(`SELECT * FROM ${TABLE[kind]} WHERE id = $1`, [id]))[0]
const versionRows = async (kind, id) => q(`SELECT version_no, source, title, sealed_at IS NOT NULL AS sealed, content FROM artifact_versions WHERE artifact_kind = $1 AND artifact_id = $2 ORDER BY version_no`, [kind, id])
const snapshotOf = async (kind, id) => {
  const h = await headRow(kind, id)
  return JSON.stringify({ rev: h.revision, v: h.version_no, dirty: h.head_dirty, t: h.title, vs: (await versionRows(kind, id)).map((v) => [v.version_no, v.source]), c: kind === 'deck' ? h.slides : kind === 'spreadsheet' ? h.spec : h.markdown })
}

/** fn(app) inside a transaction carrying this identity. Rolled back unless `commit`. */
async function asIdentity(email, fn, { commit = false } = {}) {
  await app.query('BEGIN')
  try {
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.user_groups', '[]', true)`, [email ?? ''])
    const out = await fn(app)
    await app.query(commit ? 'COMMIT' : 'ROLLBACK')
    return out
  } catch (e) {
    await app.query('ROLLBACK').catch(() => {})
    throw e
  }
}

async function seed() {
  fx.sA = await session(ALICE, 'alice chat')
  fx.sB = await session(BOB, 'bob chat')
  fx.a = {}
  fx.b = {}
  for (const kind of KINDS) {
    fx.a[kind] = await artifact(kind, ALICE, fx.sA, `A-${kind}`)
    for (const k of [2, 3]) await fx.a[kind].bump(k)
    fx.b[kind] = await artifact(kind, BOB, fx.sB, `B-${kind}`)
    for (const k of [2, 3]) await fx.b[kind].bump(k)
  }
  // live shares of Alice's artifacts: a view recipient (expiring in 30 days) and an edit recipient (never expires); NULL expiry is test 12
  for (const kind of KINDS) {
    await share(fx.sA, kind, fx.a[kind].id, VIEWER, 'view', `now() + interval '30 days'`)
    await share(fx.sA, kind, fx.a[kind].id, EDITOR, 'edit', 'NULL')
  }
}
let shareSeq = 0
/** A live artifact share (a fixture written as the superuser) with one recipient; `expiresSql` is the expires_at expression. */
async function share(sessionId, kind, id, recipient, role, expiresSql) {
  const token = `v3${stamp}${++shareSeq}`.padEnd(22, 'x').slice(0, 22)
  const s = String((await q(`INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at) VALUES ($1, 'live', 'artifact', $2, $3, $4, 't', $5, ${expiresSql}) RETURNING id`, [token, sessionId, kind, id, ALICE]))[0].id)
  await q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, $3, $4)`, [s, recipient, role, ALICE])
  return s
}

const state = (email, kind, id) => asIdentity(email, (c) => getArtifactState(c, email, kind, id))
const list = (email, kind, id, o) => asIdentity(email, (c) => listArtifactVersionMetas(c, email, kind, id, o))
const get = (email, kind, id, n) => asIdentity(email, (c) => getArtifactVersion(c, email, kind, id, n))

// ---- reads ---------------------------------------------------------------------------------------------------------------------------------------------

test('1 a stranger cannot list another user\'s versions, whatever the kind, nor with a guessed id', { skip: SKIP }, async () => {
  for (const kind of KINDS) {
    assert.equal(await list(BOB, kind, fx.a[kind].id), null, kind)
    assert.equal(await list('', kind, fx.a[kind].id), null, `${kind}: no identity`)
    assert.equal((await list(ALICE, kind, fx.a[kind].id)).items.length, 3, `${kind}: the owner lists three`)
  }
  assert.equal(await list(ALICE, 'deck', '999999999'), null)
  // the same answer for "missing" and "not yours"
  assert.deepEqual(await list(BOB, 'deck', '999999999'), await list(BOB, 'deck', fx.a.deck.id))
})

test('2 a stranger cannot GET another user\'s vN, nor reach it through the id of his own artifact', { skip: SKIP }, async () => {
  for (const kind of KINDS) {
    for (const n of [1, 2, 3]) assert.equal(await get(BOB, kind, fx.a[kind].id, n), null, `${kind} v${n}`)
    const mine = await get(BOB, kind, fx.b[kind].id, 2)
    assert.equal(markerOf(kind, mine.content), `B-${kind}-v2`)
    assert.equal(mine.artifactId, fx.b[kind].id)
  }
  // an artifact id with another artifact's version number reads nothing of the other artifact
  assert.equal(await get(BOB, 'deck', fx.b.deck.id, 4), null, 'a version that does not exist')
  const own = await get(ALICE, 'deck', fx.a.deck.id, 1)
  assert.equal(markerOf('deck', own.content), 'A-deck-v1')
  assert.deepEqual(Object.keys(own).sort(), ['artifactId', 'baseVersionNo', 'bytes', 'content', 'createdAt', 'createdBy', 'kind', 'review', 'sealed', 'source', 'title', 'versionNo'])
})

test('3 a stranger cannot restore: not_found, and the artifact is exactly as it was', { skip: SKIP }, async () => {
  for (const kind of KINDS) {
    const before = await snapshotOf(kind, fx.a[kind].id)
    const r = await asIdentity(BOB, (c) => restoreVersionTx(c, BOB, kind, fx.a[kind].id, 1, 1), { commit: true })
    assert.deepEqual(r, { ok: false, reason: 'not_found' }, kind)
    assert.equal(await snapshotOf(kind, fx.a[kind].id), before, `${kind} unchanged`)
  }
})

test('4 a stranger cannot save a version: not_found, and the artifact is exactly as it was (a dirty draft stays a draft)', { skip: SKIP }, async () => {
  const s = await session(ALICE, 'stranger seal chat')
  const d = await artifact('deck', ALICE, s, 'SD', 1)
  await bump('deck', d.id, 'SD-v2')
  const [set, p] = content('deck', 'SD-draft')
  await q(`UPDATE chat_decks SET ${set} WHERE id = $1`, [d.id, p]) // an autosave: head_dirty
  const before = await snapshotOf('deck', d.id)
  assert.equal((await headRow('deck', d.id)).head_dirty, true)
  const r = await asIdentity(BOB, (c) => sealDraftTx(c, BOB, 'deck', d.id, Number(JSON.parse(before).rev)), { commit: true })
  assert.deepEqual(r, { ok: false, reason: 'not_found' })
  assert.equal(await snapshotOf('deck', d.id), before)
  for (const kind of KINDS) assert.deepEqual(await asIdentity(BOB, (c) => sealDraftTx(c, BOB, kind, fx.a[kind].id, 1), { commit: true }), { ok: false, reason: 'not_found' }, kind)
})

test('5 a stranger cannot read another user\'s /state (null: the same answer as a missing artifact)', { skip: SKIP }, async () => {
  for (const kind of KINDS) {
    assert.equal(await state(BOB, kind, fx.a[kind].id), null, kind)
    assert.equal(await state(BOB, kind, '999999999'), null, `${kind}: missing`)
  }
  // even while a lease is live, a stranger learns no phase: still null, never busy
  await q(`UPDATE chat_spreadsheets SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '2 minutes', version_phase = 'reviewing' WHERE id = $1`, [fx.a.spreadsheet.id])
  assert.equal(await state(BOB, 'spreadsheet', fx.a.spreadsheet.id), null)
  const own = await state(ALICE, 'spreadsheet', fx.a.spreadsheet.id)
  assert.equal(own.phase, 'reviewing')
  assert.equal(JSON.stringify(own).includes('claim'), false, 'the lease token never leaves the server')
  await q(`UPDATE chat_spreadsheets SET tweak_claim = NULL, tweak_claim_until = NULL WHERE id = $1`, [fx.a.spreadsheet.id])
  assert.equal((await state(ALICE, 'spreadsheet', fx.a.spreadsheet.id)).phase, 'idle')
})

test('6 a live view recipient reads every version of the artifact, the ones made after the share too', { skip: SKIP }, async () => {
  for (const kind of KINDS) {
    const page = await list(VIEWER, kind, fx.a[kind].id)
    assert.deepEqual(page.items.map((i) => i.versionNo), [3, 2, 1], kind)
    assert.equal(markerOf(kind, (await get(VIEWER, kind, fx.a[kind].id, 1)).content), `A-${kind}-v1`)
    assert.equal((await state(VIEWER, kind, fx.a[kind].id)).versionNo, 3, `${kind} /state`)
  }
  await fx.a.document.bump(4)
  const after = await list(VIEWER, 'document', fx.a.document.id)
  assert.deepEqual(after.items.map((i) => i.versionNo), [4, 3, 2, 1], 'a version made after the share is readable at once')
  assert.equal(markerOf('document', (await get(VIEWER, 'document', fx.a.document.id, 4)).content), 'A-document-v4')
  // the share names one artifact: Bob's own artifact stays closed to the recipient
  assert.equal(await get(VIEWER, 'deck', fx.b.deck.id, 1), null)
})

test('12 a live share that never expires (NULL) keeps working; an expired or revoked one reads nothing', { skip: SKIP }, async () => {
  assert.equal((await q(`SELECT 1 FROM shares WHERE artifact_id = $1 AND artifact_kind = 'deck' AND expires_at IS NULL`, [fx.a.deck.id])).length, 1)
  assert.equal((await list(EDITOR, 'deck', fx.a.deck.id)).items.length, 3)
  assert.equal((await state(EDITOR, 'deck', fx.a.deck.id)).versionNo, 3)
  // a fresh artifact so the shared fixtures of the other tests keep their shares
  const s = await session(ALICE, 'expiry chat')
  const a = await artifact('spreadsheet', ALICE, s, 'X', 1)
  const expired = await share(s, 'spreadsheet', a.id, VIEWER, 'view', `now() - interval '1 minute'`)
  assert.equal(await list(VIEWER, 'spreadsheet', a.id), null, 'expired')
  assert.equal(await state(VIEWER, 'spreadsheet', a.id), null)
  const live = await share(s, 'spreadsheet', a.id, VIEWER, 'view', 'NULL')
  assert.equal((await list(VIEWER, 'spreadsheet', a.id)).items.length, 1)
  await q(`UPDATE shares SET revoked_at = now() WHERE id = $1`, [live])
  assert.equal(await list(VIEWER, 'spreadsheet', a.id), null, 'revoked')
  assert.ok(expired)
})

test('the list is newest first, 50 per page, keyset cursor: every version once, none skipped; a legacy row lists a synthetic v1', { skip: SKIP }, async () => {
  const s = await session(ALICE, 'long history')
  const long = await artifact('document', ALICE, s, 'L', 1)
  for (let k = 2; k <= 57; k++) await bump('document', long.id, `L-v${k}`)
  const p1 = await list(ALICE, 'document', long.id)
  assert.equal(p1.items.length, 50)
  assert.equal(p1.items[0].versionNo, 57)
  assert.equal(p1.items[49].versionNo, 8)
  assert.equal(p1.nextCursor, '8')
  const p2 = await list(ALICE, 'document', long.id, { cursor: p1.nextCursor })
  assert.deepEqual(p2.items.map((i) => i.versionNo), [7, 6, 5, 4, 3, 2, 1])
  assert.equal(p2.nextCursor, null)
  assert.equal(JSON.stringify(p1.items).includes('content'), false, 'the list never carries content')
  // legacy: a row that predates the migration (version_no 0, no version row)
  await raw.query('BEGIN')
  await raw.query(`SET LOCAL session_replication_role = replica`)
  const legacy = String((await raw.query(`INSERT INTO chat_documents (session_id, user_email, title, markdown, version_no) VALUES ($1, $2, 'Old doc', '# old', 0) RETURNING id`, [s, ALICE])).rows[0].id)
  await raw.query('COMMIT')
  const lp = await list(ALICE, 'document', legacy)
  assert.deepEqual(lp.items.map((i) => [i.versionNo, i.source, i.sealed]), [[1, 'legacy', true]])
  assert.equal(lp.nextCursor, null)
  assert.equal((await get(ALICE, 'document', legacy, 1)).content.markdown, '# old')
  assert.equal(await get(ALICE, 'document', legacy, 2), null)
  assert.equal((await state(ALICE, 'document', legacy)).versionNo, 1)
  fx.legacyDoc = legacy
})

// ---- writes --------------------------------------------------------------------------------------------------------------------------------------------

test('7 a live VIEW recipient cannot restore or save a version: read_only, and nothing changes', { skip: SKIP }, async () => {
  for (const kind of KINDS) {
    const before = await snapshotOf(kind, fx.a[kind].id)
    const rev = Number(JSON.parse(before).rev)
    assert.deepEqual(await asIdentity(VIEWER, (c) => restoreVersionTx(c, VIEWER, kind, fx.a[kind].id, 1, rev), { commit: true }), { ok: false, reason: 'read_only' }, `${kind} restore`)
    assert.deepEqual(await asIdentity(VIEWER, (c) => sealDraftTx(c, VIEWER, kind, fx.a[kind].id, rev), { commit: true }), { ok: false, reason: 'read_only' }, `${kind} seal`)
    assert.equal(await snapshotOf(kind, fx.a[kind].id), before, kind)
  }
})

test('8 a live EDIT recipient restores: vN+1 of the SAME id with the content of vK; the history keeps every earlier version', { skip: SKIP }, async () => {
  const rowsBefore = (await q(`SELECT (SELECT count(*) FROM chat_decks) + (SELECT count(*) FROM chat_spreadsheets) + (SELECT count(*) FROM chat_documents) AS n`))[0].n
  for (const kind of KINDS) {
    const id = fx.a[kind].id
    const h = await headRow(kind, id)
    const n = Number(h.version_no)
    const r = await asIdentity(EDITOR, (c) => restoreVersionTx(c, EDITOR, kind, id, 1, Number(h.revision)), { commit: true })
    assert.deepEqual(r, { ok: true, versionNo: n + 1, revision: Number(h.revision) + 1, created: true }, kind)
    const vs = await versionRows(kind, id)
    assert.equal(vs.length, n + 1, 'one version more, none rewritten')
    assert.equal(vs[n].source, 'restore')
    assert.equal(vs[n].sealed, true)
    assert.equal(markerOf(kind, vs[n].content), `A-${kind}-v1`, 'the content of v1')
    assert.equal(markerOf(kind, vs[n - 1].content), kind === 'document' ? 'A-document-v4' : `A-${kind}-v3`, 'the version before it is untouched')
    const head = await headRow(kind, id)
    assert.equal(head.version_no, n + 1)
    assert.equal(head.head_dirty, false)
    assert.equal(String(head.id), id, 'the same artifact, no new row')
  }
  const rowsAfter = (await q(`SELECT (SELECT count(*) FROM chat_decks) + (SELECT count(*) FROM chat_spreadsheets) + (SELECT count(*) FROM chat_documents) AS n`))[0].n
  assert.equal(rowsAfter, rowsBefore, 'a restore never creates an artifact row')
})

test('restore seals a dirty draft first (draft_seal), then writes the restored content: nothing is lost', { skip: SKIP }, async () => {
  const s = await session(ALICE, 'draft chat')
  const a = await artifact('deck', ALICE, s, 'D', 1)
  await bump('deck', a.id, 'D-v2')
  const [set, p] = content('deck', 'D-unsaved-edit')
  await q(`UPDATE chat_decks SET ${set} WHERE id = $1`, [a.id, p]) // autosave: head_dirty, no version
  const h = await headRow('deck', a.id)
  assert.equal(h.head_dirty, true)
  const r = await asIdentity(ALICE, (c) => restoreVersionTx(c, ALICE, 'deck', a.id, 1, Number(h.revision)), { commit: true })
  assert.deepEqual(r, { ok: true, versionNo: 4, revision: Number(h.revision) + 2, created: true })
  const vs = await versionRows('deck', a.id)
  assert.deepEqual(vs.map((v) => [v.version_no, v.source]), [[1, 'chat_create'], [2, 'studio_save'], [3, 'draft_seal'], [4, 'restore']])
  assert.equal(markerOf('deck', vs[2].content), 'D-unsaved-edit', 'the draft is its own version')
  assert.equal(markerOf('deck', vs[3].content), 'D-v1')
})

test('save version seals the draft as vN+1 (draft_seal) and nothing else; with no draft it writes nothing', { skip: SKIP }, async () => {
  const s = await session(ALICE, 'seal chat')
  const a = await artifact('spreadsheet', ALICE, s, 'S', 1)
  await bump('spreadsheet', a.id, 'S-v2')
  const clean = await headRow('spreadsheet', a.id)
  assert.deepEqual(await asIdentity(ALICE, (c) => sealDraftTx(c, ALICE, 'spreadsheet', a.id, Number(clean.revision)), { commit: true }), { ok: true, versionNo: 2, revision: Number(clean.revision), created: false }, 'no draft: unchanged, nothing created')
  assert.equal((await versionRows('spreadsheet', a.id)).length, 2)
  const [set, p] = content('spreadsheet', 'S-draft')
  await q(`UPDATE chat_spreadsheets SET ${set} WHERE id = $1`, [a.id, p])
  const dirty = await headRow('spreadsheet', a.id)
  // a stale If-Match: conflict, nothing written, no content in the answer
  const stale = await asIdentity(ALICE, (c) => sealDraftTx(c, ALICE, 'spreadsheet', a.id, Number(dirty.revision) - 1), { commit: true })
  assert.deepEqual(stale, { ok: false, reason: 'conflict', revision: Number(dirty.revision) })
  assert.equal((await versionRows('spreadsheet', a.id)).length, 2)
  const ok = await asIdentity(ALICE, (c) => sealDraftTx(c, ALICE, 'spreadsheet', a.id, Number(dirty.revision)), { commit: true })
  assert.deepEqual(ok, { ok: true, versionNo: 3, revision: Number(dirty.revision) + 1, created: true })
  const vs = await versionRows('spreadsheet', a.id)
  assert.equal(vs[2].source, 'draft_seal')
  assert.equal(markerOf('spreadsheet', vs[2].content), 'S-draft')
  assert.equal((await headRow('spreadsheet', a.id)).head_dirty, false)
})

test('a restore under a FOREIGN lease is busy (phase and retryAfterMs) and leaves the artifact exactly as it was; it takes no lease of its own', { skip: SKIP }, async () => {
  for (const kind of KINDS) {
    const id = fx.a[kind].id
    await q(`UPDATE ${TABLE[kind]} SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '90 seconds', version_phase = 'reviewing' WHERE id = $1`, [id])
    const before = await snapshotOf(kind, id)
    const rev = Number(JSON.parse(before).rev)
    const r = await asIdentity(ALICE, (c) => restoreVersionTx(c, ALICE, kind, id, 1, rev), { commit: true })
    assert.equal(r.ok, false, kind)
    assert.equal(r.reason, 'busy', kind)
    assert.equal(r.phase, 'reviewing')
    assert.ok(r.retryAfterMs > 0 && r.retryAfterMs <= 90_000, `retryAfterMs ${r.retryAfterMs}`)
    const s = await asIdentity(ALICE, (c) => sealDraftTx(c, ALICE, kind, id, rev), { commit: true })
    assert.deepEqual([s.ok, s.reason, s.phase], [false, 'busy', 'reviewing'], 'save version is refused under a lease too')
    assert.equal(await snapshotOf(kind, id), before, `${kind}: unchanged`)
    const h = await headRow(kind, id)
    assert.equal(h.version_phase, 'reviewing', 'the foreign lease is still the foreign holder\'s')
    await q(`UPDATE ${TABLE[kind]} SET tweak_claim = NULL, tweak_claim_until = NULL, version_phase = 'idle' WHERE id = $1`, [id])
  }
})

test('a legacy row restores into v2 (v1 sealed `legacy`, the same id); a version that does not exist is version_not_found', { skip: SKIP }, async () => {
  const h = await headRow('document', fx.legacyDoc)
  assert.equal(h.version_no, 0)
  assert.deepEqual(await asIdentity(ALICE, (c) => restoreVersionTx(c, ALICE, 'document', fx.legacyDoc, 7, Number(h.revision)), { commit: true }), { ok: false, reason: 'version_not_found' })
  const r = await asIdentity(ALICE, (c) => restoreVersionTx(c, ALICE, 'document', fx.legacyDoc, 1, Number(h.revision)), { commit: true })
  assert.deepEqual(r, { ok: true, versionNo: 2, revision: Number(h.revision) + 1, created: true })
  assert.deepEqual((await versionRows('document', fx.legacyDoc)).map((v) => [v.version_no, v.source]), [[1, 'legacy'], [2, 'restore']])
})

test('save version on a legacy row with no draft is created:false (the synthetic v1), writes nothing, and a stale If-Match is still a conflict', { skip: SKIP }, async () => {
  const s = await session(ALICE, 'legacy seal chat')
  await raw.query('BEGIN')
  await raw.query(`SET LOCAL session_replication_role = replica`)
  const id = String((await raw.query(`INSERT INTO chat_documents (session_id, user_email, title, markdown, version_no) VALUES ($1, $2, 'Old doc 2', '# old', 0) RETURNING id`, [s, ALICE])).rows[0].id)
  await raw.query('COMMIT')
  const h = await headRow('document', id)
  const before = await snapshotOf('document', id)
  assert.deepEqual(await asIdentity(ALICE, (c) => sealDraftTx(c, ALICE, 'document', id, Number(h.revision)), { commit: true }), { ok: true, versionNo: 1, revision: Number(h.revision), created: false })
  assert.deepEqual(await asIdentity(ALICE, (c) => sealDraftTx(c, ALICE, 'document', id, Number(h.revision) + 5), { commit: true }), { ok: false, reason: 'conflict', revision: Number(h.revision) })
  assert.equal(await snapshotOf('document', id), before)
})
