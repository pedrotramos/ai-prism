// Version-scoped shares over HTTP (v2-scope versioning-v5, design-versioning.md §4.5, §4.7, §12 deltas n-p): POST /api/shares with `access` and `versionNos`, and the
// recipient routes of a `versions` share (list, one version, export, fork), against a scratch database with db.js connected as the NON-OWNER app role (row-level
// security on, like production). Only the share routes are mounted; SCIM is stubbed. No Postgres with pgvector → skipped.
//
//   node --test tests/routes/shares.versions.test.mjs
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..', '..')

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
env.LOCAL_PGVECTOR = '1'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME
delete env.DATABRICKS_APP_PORT
delete env.DATABRICKS_APP_URL
delete env.DATABRICKS_HOST

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const who = (n) => `v5r-${n}-${stamp}@test.invalid`
const OWNER = who('owner')
const BOB = who('bob')
const CAROL = who('carol')
const OUTSIDER = who('outsider')
const DBNAME = `v5r_db_${stamp}`

const opts = (database, user = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })
async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local (set ISOLATION_TEST_ANY_HOST=1)`
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${e.code || e.message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const quiet = { log() {}, warn() {}, info() {}, error() {} }
async function superuser(sql, params = [], database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}

let raw, server, base
const deps = { validatePrincipal: async (_kind, principal) => String(principal).trim().toLowerCase() }

before(async () => {
  if (SKIP) return
  await superuser(`CREATE DATABASE ${DBNAME}`)
  const c = new pg.Client(opts(DBNAME))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    const { migrateUp } = await import('../../server/db/migrate.ts')
    const { applyAppGrants } = await import('../../server/db/grants.ts')
    await migrateUp(c, { log: quiet })
    await applyAppGrants(c, { role: APP_ROLE, log: quiet })
  } finally {
    await c.end().catch(() => {})
  }
  raw = new pg.Client(opts(DBNAME))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  env.PGDATABASE = DBNAME
  env.PGUSER = APP_ROLE
  const { default: express } = await import('express')
  const { default: registerShareRoutes } = await import('../../server/domains/artifacts/routes/shares.ts')
  const app = express()
  app.use(express.json({ limit: '5mb' }))
  registerShareRoutes(app, deps)
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve)
  })
  base = `http://127.0.0.1:${server.address().port}`
  await q(`INSERT INTO app_settings (key, value, updated_by_hash) VALUES ('sharing', '{"live":"on"}'::jsonb, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`)
})
after(async () => {
  if (server) {
    await new Promise((r) => {
      server.close(r)
      server.closeAllConnections()
    })
  }
  await raw?.end().catch(() => {})
  if (SKIP) return
  await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [DBNAME]).catch(() => {})
  await superuser(`DROP DATABASE IF EXISTS ${DBNAME}`).catch(() => {})
})

const q = async (sql, params = []) => (await raw.query(sql, params)).rows
async function call(method, p, email, body, headers = {}) {
  const init = { method, headers: { 'x-forwarded-email': email, ...headers } }
  if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers['content-type'] = 'application/json'
  }
  const res = await fetch(`${base}${p}`, init)
  const buf = Buffer.from(await res.arrayBuffer())
  const text = buf.toString('utf8')
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, body: json, text, buf, headers: res.headers }
}
const NOT_FOUND = { error: 'share_not_found' }

const TABLE = { deck: 'chat_decks', spreadsheet: 'chat_spreadsheets', document: 'chat_documents' }
const sess = async (email) => String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'chat', 'm') RETURNING id`, [email]))[0].id)
const setContent = (kind, marker) =>
  kind === 'deck' ? ['slides = $2::jsonb', JSON.stringify([`<section>${marker}</section>`, `<section>${marker}-b</section>`])] : kind === 'spreadsheet' ? ['spec = $2::jsonb', JSON.stringify({ sheets: [{ name: marker, rows: [] }] })] : ['markdown = $2', `# ${marker}`]
/** An artifact at version `n` whose content at version k is "<title>-v<k>". */
async function artifact(kind, email, title, n = 4) {
  const s = await sess(email)
  const [set, p] = setContent(kind, `${title}-v1`)
  const col = set.split(' ')[0]
  const cast = set.includes('::jsonb') ? '::jsonb' : ''
  const id = String((await q(`INSERT INTO ${TABLE[kind]} (session_id, user_email, title, ${col}) VALUES ($1, $2, $3, $4${cast}) RETURNING id`, [s, email, title, p]))[0].id)
  for (let k = 2; k <= n; k++) {
    const [set2, p2] = setContent(kind, `${title}-v${k}`)
    await q(`UPDATE ${TABLE[kind]} SET ${set2}, version_no = version_no + 1, revision = revision + 1 WHERE id = $1`, [id, p2])
  }
  return id
}
const body = (kind, id, extra = {}) => ({ kind: 'artifact', artifact: { kind, id }, recipients: [{ kind: 'user', principal: CAROL }], expiresInDays: 30, acknowledgedSources: [], ...extra })
const create = (kind, id, extra, as = OWNER) => call('POST', '/api/shares', as, body(kind, id, extra))

test('POST /api/shares maps `access`: edit / manage / all_versions are LIVE shares with the role; versions is a snapshot with the v2 manifest and the chosen versions', { skip: SKIP }, async () => {
  const id = await artifact('deck', OWNER, 'D', 5)
  for (const [access, role] of [['edit', 'edit'], ['manage', 'manage'], ['all_versions', 'view']]) {
    const r = await create('deck', id, { access })
    assert.equal(r.status, 201, `${access}: ${r.text}`)
    assert.equal(r.body.mode, 'live', access)
    const row = (await q(`SELECT s.mode, s.snapshot, r.role FROM shares s JOIN share_recipients r ON r.share_id = s.id WHERE s.token = $1`, [r.body.token]))[0]
    assert.deepEqual([row.mode, row.snapshot, row.role], ['live', null, role], access)
    assert.equal((await q(`SELECT 1 FROM share_versions sv JOIN shares s ON s.id = sv.share_id WHERE s.token = $1`, [r.body.token])).length, 0, 'a live share lists no versions')
  }
  const v = await create('deck', id, { access: 'versions', versionNos: [2, 5] })
  assert.equal(v.status, 201, v.text)
  assert.equal(v.body.mode, 'snapshot')
  const row = (await q(`SELECT s.id, s.mode, s.snapshot, r.role FROM shares s JOIN share_recipients r ON r.share_id = s.id WHERE s.token = $1`, [v.body.token]))[0]
  assert.deepEqual([row.mode, row.snapshot, row.role], ['snapshot', { v: 2, versions: 'ref' }, 'view'])
  const listed = await q(`SELECT av.version_no FROM share_versions sv JOIN artifact_versions av ON av.id = sv.version_id WHERE sv.share_id = $1 ORDER BY 1`, [row.id])
  assert.deepEqual(listed.map((x) => x.version_no), [2, 5])
  // the head and the history are untouched by a share of a versioned artifact
  assert.equal((await q(`SELECT version_no FROM chat_decks WHERE id = $1`, [id]))[0].version_no, 5)
})

test('POST /api/shares validates access and versionNos: 400 invalid_access | share_versions_invalid | invalid_mode, and nothing is written', { skip: SKIP }, async () => {
  const id = await artifact('document', OWNER, 'V', 3)
  const before = (await q(`SELECT count(*)::int AS n FROM shares`))[0].n
  const bad = async (extra, status, error, why) => {
    const r = await create('document', id, extra)
    assert.deepEqual([r.status, r.body.error], [status, error], why)
  }
  await bad({ access: 'owner' }, 400, 'invalid_access', 'unknown access')
  await bad({ access: 7 }, 400, 'invalid_access', 'not a string')
  await bad({ access: 'versions' }, 400, 'share_versions_invalid', 'versions without versionNos')
  await bad({ access: 'versions', versionNos: [] }, 400, 'share_versions_invalid', 'empty')
  await bad({ access: 'versions', versionNos: Array.from({ length: 21 }, (_, i) => i + 1) }, 400, 'share_versions_invalid', '21')
  await bad({ access: 'versions', versionNos: [1, 1] }, 400, 'share_versions_invalid', 'duplicate')
  await bad({ access: 'versions', versionNos: ['1'] }, 400, 'share_versions_invalid', 'a string')
  await bad({ access: 'versions', versionNos: [9] }, 400, 'share_versions_invalid', 'does not exist')
  await bad({ access: 'edit', versionNos: [1] }, 400, 'share_versions_invalid', 'versionNos only go with versions')
  await bad({ access: 'versions', versionNos: [1], mode: 'live' }, 400, 'invalid_mode', 'mode contradicts access')
  await bad({ access: 'edit', mode: 'snapshot' }, 400, 'invalid_mode', 'mode contradicts access')
  await bad({ access: 'edit', recipients: [{ kind: 'user', principal: CAROL, role: 'view' }] }, 400, 'invalid_role', 'a role that contradicts access')
  assert.equal((await q(`SELECT count(*)::int AS n FROM shares`))[0].n, before)
  // an image has no versions: access does not apply
  const s = await sess(OWNER)
  const img = String((await q(`INSERT INTO chat_images (session_id, user_email, prompt, model, volume_path, content_type) VALUES ($1, $2, 'x', 'm', '/Volumes/a/b/c/x.png', 'image/png') RETURNING id`, [s, OWNER]))[0].id)
  const r = await create('image', img, { access: 'all_versions' })
  assert.deepEqual([r.status, r.body.error], [400, 'invalid_access'])
  // a stranger's artifact is not found, not "not yours"
  assert.equal((await create('document', id, { access: 'versions', versionNos: [1] }, OUTSIDER)).status, 404)
  // the old shape (no access) keeps working
  assert.equal((await create('document', id, { mode: 'snapshot' })).status, 201)
})

test('a LEGACY artifact (version_no 0): sharing chosen versions creates v1 in the share transaction; a stale base is 409 <kind>_conflict, a live lease 409 <kind>_busy', { skip: SKIP }, async () => {
  const s = await sess(OWNER)
  await raw.query('BEGIN')
  await raw.query(`SET LOCAL session_replication_role = replica`)
  const id = String((await raw.query(`INSERT INTO chat_documents (session_id, user_email, title, markdown, version_no) VALUES ($1, $2, 'Old', '# old', 0) RETURNING id`, [s, OWNER])).rows[0].id)
  await raw.query('COMMIT')
  const rev = Number((await q(`SELECT revision FROM chat_documents WHERE id = $1`, [id]))[0].revision)
  const stale = await create('document', id, { access: 'versions', versionNos: [1], baseRevision: rev + 4 })
  assert.deepEqual([stale.status, stale.body.error, stale.body.revision], [409, 'document_conflict', rev])
  await q(`UPDATE chat_documents SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '90 seconds', version_phase = 'reviewing' WHERE id = $1`, [id])
  const busy = await create('document', id, { access: 'versions', versionNos: [1], baseRevision: rev })
  assert.deepEqual([busy.status, busy.body.error, busy.body.phase], [409, 'document_busy', 'reviewing'])
  assert.ok(busy.body.retryAfterMs > 0)
  assert.equal((await q(`SELECT version_no FROM chat_documents WHERE id = $1`, [id]))[0].version_no, 0, 'refused: nothing written')
  await q(`UPDATE chat_documents SET tweak_claim = NULL, tweak_claim_until = NULL, version_phase = 'idle' WHERE id = $1`, [id])
  const ok = await create('document', id, { access: 'versions', versionNos: [1], baseRevision: rev })
  assert.equal(ok.status, 201, ok.text)
  assert.deepEqual((await q(`SELECT version_no, source FROM artifact_versions WHERE artifact_id = $1 AND artifact_kind = 'document'`, [id])).map((v) => [v.version_no, v.source]), [[1, 'legacy']])
  const h = (await q(`SELECT version_no, revision FROM chat_documents WHERE id = $1`, [id]))[0]
  assert.deepEqual([h.version_no, Number(h.revision)], [1, rev + 1])
  const read = await call('GET', `/api/shares/${ok.body.token}/versions/1`, CAROL)
  assert.equal(read.status, 200)
  assert.equal(read.body.content.markdown, '# old')
})

async function versionsShare(kind, id, nos, extra = {}) {
  const r = await create(kind, id, { access: 'versions', versionNos: nos, ...extra })
  assert.equal(r.status, 201, r.text)
  return r.body.token
}

test('GET /api/shares/:token of a `versions` share: the access, the listed versions (metadata), no snapshot content', { skip: SKIP }, async () => {
  const id = await artifact('deck', OWNER, 'G', 6)
  const token = await versionsShare('deck', id, [2, 6])
  const r = await call('GET', `/api/shares/${token}`, CAROL)
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.access, 'versions')
  assert.equal(r.body.kind, 'artifact')
  assert.equal(r.body.mode, 'snapshot')
  assert.deepEqual(r.body.versions.map((v) => v.versionNo), [6, 2])
  assert.ok(!r.text.includes('<section>'), 'no content')
  assert.ok(!('snapshot' in r.body), 'the manifest is not sent')
  assert.equal(r.body.artifact?.kind, 'deck')
  const owner = await call('GET', `/api/shares/${token}`, OWNER)
  assert.equal(owner.status, 200)
  // a live all_versions share names its access too
  const live = await create('deck', id, { access: 'all_versions' })
  assert.equal((await call('GET', `/api/shares/${live.body.token}`, CAROL)).body.access, 'all_versions')
})

test('GET /api/shares/:token/versions and /versions/:n: exactly the listed versions; every other way of not reading is the same 404', { skip: SKIP }, async () => {
  const id = await artifact('deck', OWNER, 'L', 8)
  const token = await versionsShare('deck', id, [3, 7])
  const list = await call('GET', `/api/shares/${token}/versions`, CAROL)
  assert.equal(list.status, 200, list.text)
  assert.deepEqual(list.body.items.map((v) => v.versionNo), [7, 3])
  assert.ok(!list.text.includes('<section>'))
  for (const n of [3, 7]) {
    const v = await call('GET', `/api/shares/${token}/versions/${n}`, CAROL)
    assert.equal(v.status, 200)
    assert.equal(v.body.versionNo, n)
    assert.match(v.body.content.slides[0], new RegExp(`L-v${n}`))
  }
  const missing = await call('GET', `/api/shares/${token}/versions/5`, CAROL)
  assert.deepEqual([missing.status, missing.body], [404, NOT_FOUND], 'unlisted')
  assert.deepEqual((await call('GET', `/api/shares/${token}/versions/8`, CAROL)).body, NOT_FOUND, 'the head\'s own number, not listed')
  assert.deepEqual((await call('GET', `/api/shares/${token}/versions/abc`, CAROL)).body, NOT_FOUND, 'malformed')
  assert.deepEqual((await call('GET', `/api/shares/${token}/versions/0`, CAROL)).body, NOT_FOUND)
  // a stranger, a malformed token, a revoked and an expired share: the same body
  assert.deepEqual([(await call('GET', `/api/shares/${token}/versions`, OUTSIDER)).status, (await call('GET', `/api/shares/${token}/versions`, OUTSIDER)).body], [404, NOT_FOUND])
  assert.deepEqual((await call('GET', `/api/shares/short/versions`, CAROL)).body, NOT_FOUND)
  const exp = await versionsShare('deck', id, [3])
  await q(`UPDATE shares SET expires_at = now() - interval '1 minute' WHERE token = $1`, [exp])
  assert.deepEqual((await call('GET', `/api/shares/${exp}/versions/3`, CAROL)).body, NOT_FOUND, 'expired')
  const rev = await versionsShare('deck', id, [3])
  assert.equal((await call('DELETE', `/api/shares/${rev}`, OWNER)).status, 204)
  assert.deepEqual((await call('GET', `/api/shares/${rev}/versions/3`, CAROL)).body, NOT_FOUND, 'revoked')
  // a share of ANOTHER shape (legacy snapshot, live) has no listed versions on these routes
  const legacy = await create('deck', id, { mode: 'snapshot' })
  assert.deepEqual((await call('GET', `/api/shares/${legacy.body.token}/versions`, CAROL)).body, NOT_FOUND)
})

test('export: a sheet or document version by GET (xlsx, docx, md) is THAT version; a deck is POST with paint-ops, the slide count guarded; unlisted → 404', { skip: SKIP }, async () => {
  const doc = await artifact('document', OWNER, 'Doc', 4)
  const dt = await versionsShare('document', doc, [2, 4])
  const md = await call('GET', `/api/shares/${dt}/versions/2/export?format=md`, CAROL)
  assert.equal(md.status, 200)
  assert.equal(md.text, '# Doc-v2')
  const docx = await call('GET', `/api/shares/${dt}/versions/4/export`, CAROL)
  assert.equal(docx.status, 200)
  assert.match(docx.headers.get('content-type'), /wordprocessingml/)
  assert.deepEqual((await call('GET', `/api/shares/${dt}/versions/3/export`, CAROL)).body, NOT_FOUND, 'unlisted')
  assert.equal((await call('GET', `/api/shares/${dt}/versions/2/export?format=pdf`, CAROL)).body.error, 'invalid_format')
  const sh = await artifact('spreadsheet', OWNER, 'Sheet', 3)
  const st = await versionsShare('spreadsheet', sh, [1])
  const x = await call('GET', `/api/shares/${st}/versions/1/export`, CAROL)
  assert.equal(x.status, 200)
  assert.match(x.headers.get('content-type'), /spreadsheetml/)
  // a deck: GET is unsupported (after the read check), POST renders the version the client extracted
  const deck = await artifact('deck', OWNER, 'Dk', 5)
  const kt = await versionsShare('deck', deck, [2, 4])
  assert.equal((await call('GET', `/api/shares/${kt}/versions/2/export`, CAROL)).body.error, 'export_unsupported')
  assert.deepEqual((await call('GET', `/api/shares/${kt}/versions/3/export`, CAROL)).body, NOT_FOUND, 'unlisted: 404 before 400')
  const ops = [{ ops: [] }, { ops: [] }] // the version has two slides
  const post = await call('POST', `/api/shares/${kt}/versions/2/export`, CAROL, { slides: ops, embedFonts: false })
  assert.equal(post.status, 200, post.text.slice(0, 200))
  assert.match(post.headers.get('content-type'), /presentationml/)
  assert.equal(post.buf.subarray(0, 2).toString(), 'PK')
  // THE test of the task: the deck POST export of an UNLISTED version is the same 404, and so is the head's number
  for (const n of [1, 3, 5, 6]) assert.deepEqual([(await call('POST', `/api/shares/${kt}/versions/${n}/export`, CAROL, { slides: ops })).status, (await call('POST', `/api/shares/${kt}/versions/${n}/export`, CAROL, { slides: ops })).body], [404, NOT_FOUND], `v${n}`)
  const mismatch = await call('POST', `/api/shares/${kt}/versions/2/export`, CAROL, { slides: [{ ops: [] }, { ops: [] }, { ops: [] }] }, { 'accept-language': 'en' })
  assert.deepEqual([mismatch.status, mismatch.body.error], [400, 'export_slides_mismatch'])
  assert.deepEqual((await call('POST', `/api/shares/${kt}/versions/2/export`, CAROL, { slides: [] })).body.error, 'no_slides')
  assert.deepEqual((await call('POST', `/api/shares/${kt}/versions/2/export`, OUTSIDER, { slides: ops })).body, NOT_FOUND)
  // a document version has no POST export
  assert.equal((await call('POST', `/api/shares/${dt}/versions/2/export`, CAROL, { slides: ops })).body.error, 'export_unsupported')
})

test('fork from a `versions` share takes versionNo: a NEW artifact in the recipient\'s own chat, v1 `fork`, the content of THAT version, no lineage back', { skip: SKIP }, async () => {
  const id = await artifact('deck', OWNER, 'F', 5)
  const token = await versionsShare('deck', id, [2, 5])
  const no = await call('POST', `/api/shares/${token}/fork`, CAROL, {})
  assert.deepEqual([no.status, no.body.error], [400, 'version_required'])
  const unlisted = await call('POST', `/api/shares/${token}/fork`, CAROL, { versionNo: 3 })
  assert.deepEqual([unlisted.status, unlisted.body], [404, NOT_FOUND])
  assert.deepEqual((await call('POST', `/api/shares/${token}/fork`, CAROL, { versionNo: 'x' })).body.error, 'version_required')
  assert.deepEqual((await call('POST', `/api/shares/${token}/fork`, OUTSIDER, { versionNo: 2 })).body, NOT_FOUND)
  const r = await call('POST', `/api/shares/${token}/fork`, CAROL, { versionNo: 2 })
  assert.equal(r.status, 201, r.text)
  assert.equal(r.body.artifact.kind, 'deck')
  const copy = (await q(`SELECT d.id, d.session_id, d.user_email, d.slides, d.version_no, s.user_email AS chat_owner FROM chat_decks d JOIN chat_sessions s ON s.id = d.session_id WHERE d.id = $1`, [r.body.artifact.id]))[0]
  assert.equal((await q(`SELECT model FROM chat_sessions WHERE id = $1`, [copy.session_id]))[0]?.model, 'databricks-claude-sonnet-5-5')
  assert.equal(copy.user_email, CAROL)
  assert.equal(copy.chat_owner, CAROL)
  assert.notEqual(String(copy.id), id)
  assert.match(copy.slides[0], /F-v2/)
  assert.deepEqual((await q(`SELECT version_no, source FROM artifact_versions WHERE artifact_kind = 'deck' AND artifact_id = $1`, [copy.id])).map((v) => [v.version_no, v.source]), [[1, 'fork']])
  // the source is untouched
  assert.equal((await q(`SELECT version_no FROM chat_decks WHERE id = $1`, [id]))[0].version_no, 5)
})

test('a `versions` recipient never reaches the head: no row of the artifact is readable to her', { skip: SKIP }, async () => {
  const id = await artifact('spreadsheet', OWNER, 'H', 3)
  await versionsShare('spreadsheet', id, [1, 3])
  const c = new pg.Client(opts(DBNAME, APP_ROLE))
  await c.connect()
  try {
    await c.query('BEGIN')
    await c.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.user_groups', '[]', true)`, [CAROL])
    assert.equal((await c.query(`SELECT 1 FROM ai_prism.chat_spreadsheets WHERE id = $1`, [id])).rows.length, 0)
    assert.equal((await c.query(`SELECT 1 FROM ai_prism.chat_sessions WHERE user_email = $1`, [OWNER])).rows.length, 0)
    await c.query('ROLLBACK')
  } finally {
    await c.end().catch(() => {})
  }
  // BOB was never a recipient
  assert.equal((await call('GET', `/api/shares?direction=in`, BOB)).body.items.length, 0)
})


test('a refused legacy share rolls back its v1 bump when the version trigger fails to write its row', { skip: SKIP }, async () => {
  const s = await sess(OWNER)
  await raw.query('BEGIN')
  await raw.query(`SET LOCAL session_replication_role = replica`)
  const id = String((await raw.query(`INSERT INTO chat_documents (session_id, user_email, title, markdown, version_no) VALUES ($1, $2, 'Unsealable', '# old', 0) RETURNING id`, [s, OWNER])).rows[0].id)
  await raw.query('COMMIT')
  const before = (await q(`SELECT version_no, revision FROM chat_documents WHERE id = $1`, [id]))[0]
  await q(`ALTER TABLE ai_prism.chat_documents DISABLE TRIGGER aipv_head_after`)
  try {
    const refused = await create('document', id, { access: 'versions', versionNos: [1], baseRevision: Number(before.revision) })
    assert.deepEqual([refused.status, refused.body.error], [400, 'share_versions_invalid'])
    const after = (await q(`SELECT version_no, revision FROM chat_documents WHERE id = $1`, [id]))[0]
    assert.deepEqual(after, before, 'returned refusal must not commit the legacy write')
    assert.equal((await q(`SELECT count(*)::int AS n FROM artifact_versions WHERE artifact_kind = 'document' AND artifact_id = $1`, [id]))[0].n, 0)
  } finally {
    await q(`ALTER TABLE ai_prism.chat_documents ENABLE TRIGGER aipv_head_after`)
  }
})
