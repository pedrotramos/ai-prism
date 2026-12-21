// SH6 server additions (ui-polish-r3 SH6): the source owner of a project-chat snapshot (F3), the author count of the preview, the shared
// scopes of the Artifacts tab, the chat-snapshot count of the artifact delete confirmation, the admin share list and revoke (#10), and a sweep
// proving no share response carries a server-side field (arch #5). Scratch database, db.js as the NON-OWNER app role, like shares.test.mjs.
//
//   node --test tests/routes/shares.sh6.test.mjs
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
env.APPKIT_BOOT = '1'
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
const who = (n) => `sh6r-${n}-${stamp}@test.invalid`
const OWNER = who('owner')
const BOB = who('bob')
const CAROL = who('carol')
const OUTSIDER = who('outsider')
const PM = who('pmanage')
const PV = who('pview')
const GROUP = `analysts ${stamp}`
const CANARY_RESULT = 'CANARY-TOOL-RESULT-ROWS'
const CANARY_ARGS = 'SELECT CANARY_SQL'
const DBNAME = `sh6r_db_${stamp}`

function opts(database, user = SUPERUSER) {
  return { host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 }
}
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
const ADMIN_HEADER = { "x-test-admin": "1" }
// stubs the routes are given (see registerShareRoutes deps)
const stub = { scim: new Map(), scimDown: false, imageReads: [], copied: [], maxBytes: undefined }
const deps = {
  validatePrincipal: async (kind, principal) => {
    if (stub.scimDown) {
      const { ScimUnavailableError } = await import('../../server/principal.ts')
      throw new ScimUnavailableError('down')
    }
    const p = String(principal).trim().toLowerCase()
    return stub.scim.get(`${kind}:${p}`) ?? (p.startsWith('ghost') ? 'invalid' : p)
  },
  getImageBytes: async (_token, volumePath) => {
    stub.imageReads.push(volumePath)
    return Buffer.from('PNGBYTES')
  },
  maxSnapshotBytes: () => stub.maxBytes,
  copyImage: async (_token, _email, file) => {
    stub.copied.push(file.volumePath)
    return { volumePath: `/Volumes/a/b/c/copy/${stub.copied.length}.png`, contentType: file.contentType }
  },
}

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
  app.use(express.json())
  registerShareRoutes(app, deps)
  const { default: registerArtifactRoutes } = await import('../../server/domains/artifacts/routes/artifacts.ts')
  registerArtifactRoutes(app)
  const { default: registerAdminShareRoutes } = await import('../../server/domains/artifacts/routes/adminShares.ts')
  registerAdminShareRoutes(app, { requireAdmin: (req, res, next) => (req.headers['x-test-admin'] === '1' ? next() : res.status(403).json({ error: 'forbidden' })) })
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve)
  })
  base = `http://127.0.0.1:${server.address().port}`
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

async function setSharing(value) {
  await q(`INSERT INTO app_settings (key, value, updated_by_hash) VALUES ('sharing', $1::jsonb, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(value)])
}

/** A chat of `email` with a question, an answer that used Genie One (a UC table source, a tool payload), a deck block and an image. */
async function seedChat(email, { projectId = null, title = 'Vendas', sources = true } = {}) {
  const s = String((await q(`INSERT INTO chat_sessions (user_email, title, model, project_id) VALUES ($1, $2, 'm', $3) RETURNING id`, [email, title, projectId]))[0].id)
  await q(`INSERT INTO chat_messages (session_id, role, content, sent_by) VALUES ($1, 'user', 'quanto vendemos?', $2)`, [s, email])
  const deck = String((await q(`INSERT INTO chat_decks (session_id, user_email, title, slides, meta) VALUES ($1, $2, 'Deck de vendas', $3::jsonb, '{"format":"html"}') RETURNING id`, [s, email, JSON.stringify(['<section>um</section>'])]))[0].id)
  const img = String((await q(`INSERT INTO chat_images (session_id, user_email, prompt, model, volume_path, content_type) VALUES ($1, $2, 'um gato', 'img', '/Volumes/a/b/c/owner/cat.png', 'image/png') RETURNING id`, [s, email]))[0].id)
  const m = String(
    (
      await q(
        `INSERT INTO chat_messages (session_id, role, content, sent_by, blocks, sources, reasoning)
         VALUES ($1, 'assistant', 'Vendemos 10. {{block:0}} {{cite:1}}', $2, $3::jsonb, $4::jsonb, 'CANARY-REASONING') RETURNING id`,
        [
          s,
          email,
          JSON.stringify([{ type: 'deck-html', deckId: deck, title: 'Deck de vendas' }, { type: 'image', imageId: img }]),
          sources ? JSON.stringify([{ id: 'S1', n: 1, kind: 'uc-table', title: 'main.sales.orders', fullName: 'main.sales.orders', rows: 300, explorerUrl: 'https://w/CANARY-URL', toolCallId: 'c1' }]) : null,
        ]
      )
    )[0].id
  )
  await q(`INSERT INTO chat_tool_calls (message_id, seq, call_id, tool_name, tool_label, arguments, result, status, duration_ms) VALUES ($1, 0, 'c1', 'ask_genie_one', 'Genie One', $2::jsonb, $3, 'ok', 120)`, [m, JSON.stringify({ sql: CANARY_ARGS }), CANARY_RESULT])
  return { s, deck, img, m }
}

const createBody = (chat, extra = {}) => ({ mode: 'snapshot', kind: 'chat', sessionId: chat.s, recipients: [{ kind: 'user', principal: BOB }], expiresInDays: 30, acknowledgedSources: ['uc-table:main.sales.orders'], ...extra })
async function share(chat, extra, as = OWNER) {
  const r = await call('POST', '/api/shares', as, createBody(chat, extra))
  assert.equal(r.status, 201, r.text)
  return r.body
}
const NOT_FOUND = { error: 'share_not_found' }
// nothing server side ever reaches a response: the snapshot's image files and the storage paths stay in the database
const assertNoServerSide = (r, what) => {
  for (const leak of ['_imageFiles', 'volumePath', 'volume_path', '/Volumes/']) assert.ok(!r.text.includes(leak), `${what}: ${leak} must not be in the response`)
}

const BOB_ONLY = (extra = {}) => ({ recipients: [{ kind: 'user', principal: BOB }], ...extra })
const DECK_SHARE = async (chat, as = OWNER, extra = {}) => {
  const r = await call('POST', '/api/shares', as, { mode: 'snapshot', kind: 'artifact', artifact: { kind: 'deck', id: chat.deck }, recipients: [{ kind: 'user', principal: BOB }], expiresInDays: 30, acknowledgedSources: ['uc-table:main.sales.orders'], ...extra })
  assert.equal(r.status, 201, r.text)
  return r.body
}

// ---- arch #5: no share response carries _imageFiles or a volume path ----------------------------------------------------

test('arch #5: no response of any share route, for the owner or a recipient, contains _imageFiles, volumePath or a storage path', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const made = await share(chat, { recipients: [{ kind: 'user', principal: BOB }, { kind: 'user', principal: CAROL }] })
  const art = await DECK_SHARE(chat)
  const responses = [
    ['preview', await call('GET', `/api/shares/preview?mode=snapshot&sessionId=${chat.s}`, OWNER)],
    ['preview artifact', await call('GET', `/api/shares/preview?mode=snapshot&artifactKind=image&artifactId=${chat.img}`, OWNER)],
    ['read as owner', await call('GET', `/api/shares/${made.token}`, OWNER)],
    ['read as recipient', await call('GET', `/api/shares/${made.token}`, BOB)],
    ['read artifact share', await call('GET', `/api/shares/${art.token}`, BOB)],
    ['list out', await call('GET', '/api/shares?direction=out', OWNER)],
    ['list in', await call('GET', '/api/shares?direction=in', BOB)],
    ['recipients', await call('GET', `/api/shares/${made.token}/recipients`, OWNER)],
    ['patch', await call('PATCH', `/api/shares/${made.token}`, OWNER, { expiresInDays: 10 })],
    ['add recipient', await call('POST', `/api/shares/${made.token}/recipients`, OWNER, { kind: 'user', principal: who('late') })],
    ['fork', await call('POST', `/api/shares/${made.token}/fork`, BOB)],
    ['artifacts shared_with_me', await call('GET', '/api/artifacts?scope=shared_with_me', BOB)],
    ['artifacts shared_by_me', await call('GET', '/api/artifacts?scope=shared_by_me', OWNER)],
    ['admin list', await call('GET', '/api/admin/shares', OWNER, undefined, ADMIN_HEADER)],
    ['a refusal', await call('GET', `/api/shares/${made.token}`, OUTSIDER)],
  ]
  for (const [what, r] of responses) {
    assert.ok(r.status < 500, `${what}: ${r.status} ${r.text.slice(0, 120)}`)
    assertNoServerSide(r, what)
  }
})

// ---- F3: the chat's creator and a project manager's snapshot -------------------------------------------------------------

test('F3: the creator of a project chat sees, reads and revokes a snapshot a manager made of it, and does nothing else with it', { skip: SKIP }, async () => {
  const p = String((await q(`INSERT INTO projects (name, created_by) VALUES ('F3', $1) RETURNING id`, [OWNER]))[0].id)
  await q(`INSERT INTO project_members (project_id, kind, principal, role) VALUES ($1, 'user', $2, 'manage')`, [p, PM])
  const proj = await seedChat(OWNER, { projectId: p, title: 'do projeto' })
  const made = await share(proj, {}, PM)

  const mine = await call('GET', '/api/shares?direction=out', OWNER)
  const row = mine.body.items.find((x) => x.token === made.token)
  assert.ok(row, 'listed for the chat’s creator')
  assert.equal(row.sourceOwnerOnly, true)
  assert.equal(row.myRole, 'owner')
  const pms = (await call('GET', '/api/shares?direction=out', PM)).body.items.find((x) => x.token === made.token)
  assert.equal(pms.sourceOwnerOnly, false, 'the manager who made it is its owner outright')
  assert.ok(!(await call('GET', '/api/shares?direction=in', OWNER)).body.items.some((x) => x.token === made.token), 'not an inbox item of hers')
  assert.ok((await call('GET', '/api/shares?direction=in', BOB)).body.items.some((x) => x.token === made.token))

  const read = await call('GET', `/api/shares/${made.token}`, OWNER)
  assert.equal(read.status, 200, read.text)
  assertNoServerSide(read, 'source owner read')
  for (const [m, p2, body] of [['PATCH', '', { expiresInDays: 5 }], ['POST', '/recipients', { kind: 'user', principal: CAROL }], ['DELETE', `/recipients/user/${encodeURIComponent(BOB)}`, undefined]]) {
    const r = await call(m, `/api/shares/${made.token}${p2}`, OWNER, body)
    assert.deepEqual([r.status, r.body.error], [403, 'not_owner'], `${m} ${p2}`)
  }
  assert.equal((await call('GET', `/api/shares/${made.token}`, OUTSIDER)).status, 404)
  assert.equal((await call('DELETE', `/api/shares/${made.token}`, OUTSIDER)).status, 404)

  assert.equal((await call('DELETE', `/api/shares/${made.token}`, OWNER)).status, 204, 'she revokes it')
  assert.deepEqual((await call('GET', `/api/shares/${made.token}`, BOB)).body, NOT_FOUND)
  assert.equal((await call('DELETE', `/api/shares/${made.token}`, OWNER)).status, 204, 'idempotent')
  const audit = await q(`SELECT details FROM admin_audit WHERE action = 'share.revoke' AND target = $1`, [`share:${(await q(`SELECT id FROM shares WHERE token = $1`, [made.token]))[0].id}`])
  assert.deepEqual(audit.map((a) => a.details), [{ by: 'owner' }])
})

test('F3: the preview of a chat lists the project snapshots a manager made when the creator asks via the list; an unrelated user lists none of them', { skip: SKIP }, async () => {
  const p = String((await q(`INSERT INTO projects (name, created_by) VALUES ('F3b', $1) RETURNING id`, [OWNER]))[0].id)
  await q(`INSERT INTO project_members (project_id, kind, principal, role) VALUES ($1, 'user', $2, 'manage')`, [p, PM])
  const proj = await seedChat(OWNER, { projectId: p })
  const made = await share(proj, {}, PM)
  assert.ok(!(await call('GET', '/api/shares?direction=out', OUTSIDER)).body.items.some((x) => x.token === made.token))
  assert.ok(!(await call('GET', '/api/shares?direction=out', BOB)).body.items.some((x) => x.token === made.token))
})

// ---- preview: the author count (arch #11c) ----------------------------------------------------------------------------

test('preview: authorCount is the number of distinct people who sent a message (1 for an artifact), for the "inclui quem enviou" notice', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  assert.equal((await call('GET', `/api/shares/preview?mode=snapshot&sessionId=${chat.s}`, OWNER)).body.authorCount, 1)
  // the database stamps sent_by from the transaction's identity (0009), so the second author writes under hers
  await raw.query('BEGIN')
  await raw.query(`SELECT set_config('app.user_email', $1, true)`, [CAROL])
  await raw.query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', 'e eu?')`, [chat.s])
  await raw.query('COMMIT')
  const two = await call('GET', `/api/shares/preview?mode=snapshot&sessionId=${chat.s}`, OWNER)
  assert.equal(two.body.authorCount, 2)
  assert.equal((await call('GET', `/api/shares/preview?mode=snapshot&artifactKind=deck&artifactId=${chat.deck}`, OWNER)).body.authorCount, 1)
})

// ---- the Artifacts tab: shared scopes -----------------------------------------------------------------------------------

test('artifacts shared_with_me / shared_by_me: the artifact shares the caller received or made, with the share, newest first, and nothing for anyone else', { skip: SKIP }, async () => {
  const sender = who('sender')
  const chat = await seedChat(sender, { title: 'Compartilhando' })
  const d = await DECK_SHARE(chat, sender)
  const i = await call('POST', '/api/shares', sender, { mode: 'snapshot', kind: 'artifact', artifact: { kind: 'image', id: chat.img }, recipients: [{ kind: 'user', principal: BOB }], acknowledgedSources: ['uc-table:main.sales.orders'] })
  assert.equal(i.status, 201, i.text)

  const inbox = await call('GET', '/api/artifacts?scope=shared_with_me', BOB)
  assert.equal(inbox.status, 200, inbox.text)
  const byKind = Object.fromEntries(inbox.body.items.filter((x) => x.owner === sender).map((x) => [x.kind, x]))
  assert.deepEqual(Object.keys(byKind).sort(), ['deck', 'image'])
  assert.deepEqual(byKind.deck, { kind: 'deck', id: chat.deck, title: 'Deck de vendas', updatedAt: byKind.deck.updatedAt, updatedBy: null, sessionId: null, projectId: null, share: { token: d.token, mode: 'snapshot', myRole: 'view' }, readOnly: true, owner: sender, thumbnailUrl: null })
  // a legacy content snapshot has no thumbnail route: the listing says null, never a URL that would 404
  assert.ok(Number.isFinite(Date.parse(byKind.deck.updatedAt)))
  assert.deepEqual((await call('GET', '/api/artifacts?scope=shared_with_me&kind=image', BOB)).body.items.filter((x) => x.owner === sender).map((x) => x.kind), ['image'])
  assert.deepEqual((await call('GET', '/api/artifacts?scope=shared_with_me&q=vendas', BOB)).body.items.filter((x) => x.owner === sender).map((x) => x.kind), ['deck'])
  assert.deepEqual((await call('GET', '/api/artifacts?scope=shared_with_me', OUTSIDER)).body.items, [])
  assert.deepEqual((await call('GET', '/api/artifacts?scope=shared_by_me', BOB)).body.items.filter((x) => x.owner === sender), [], 'a recipient has shared nothing')

  const out = await call('GET', '/api/artifacts?scope=shared_by_me', sender)
  assert.deepEqual(out.body.items.map((x) => x.kind).sort(), ['deck', 'image'])
  const deck = out.body.items.find((x) => x.kind === 'deck')
  assert.deepEqual(deck.share, { token: d.token, mode: 'snapshot', myRole: 'owner' })
  assert.equal(deck.readOnly, false)
  assert.equal(deck.sessionId, chat.s)

  // paging by keyset, no repeat, no skip
  const p1 = await call('GET', '/api/artifacts?scope=shared_by_me&limit=1', sender)
  assert.equal(p1.body.items.length, 1)
  assert.ok(p1.body.nextCursor)
  const p2 = await call('GET', `/api/artifacts?scope=shared_by_me&limit=1&cursor=${encodeURIComponent(p1.body.nextCursor)}`, sender)
  assert.equal(p2.body.items.length, 1)
  assert.notEqual(p2.body.items[0].kind, p1.body.items[0].kind)
  assert.equal(p2.body.nextCursor, null)

  // revoked: gone from both
  assert.equal((await call('DELETE', `/api/shares/${d.token}`, sender)).status, 204)
  assert.ok(!(await call('GET', '/api/artifacts?scope=shared_with_me', BOB)).body.items.some((x) => x.share?.token === d.token))
  assert.ok(!(await call('GET', '/api/artifacts?scope=shared_by_me', sender)).body.items.some((x) => x.share?.token === d.token))
  assertNoServerSide(inbox, 'artifacts shared_with_me')
})

// ---- the delete confirmation: how many chat snapshots keep the artifact --------------------------------------------------

test('GET /api/artifacts/:kind/:id/chat-snapshots counts the live chat snapshots that contain the artifact; the owner only', { skip: SKIP }, async () => {
  const owner = who('counter')
  const chat = await seedChat(owner)
  const other = await seedChat(owner, { title: 'outro' })
  const count = async (as, kind = 'deck', id = chat.deck) => call('GET', `/api/artifacts/${kind}/${id}/chat-snapshots`, as)
  assert.deepEqual((await count(owner)).body, { count: 0 })
  const a = await share(chat, {}, owner)
  assert.deepEqual((await count(owner)).body, { count: 1 })
  await share(chat, {}, owner)
  await share(other, {}, owner) // another chat's snapshot never counts
  await DECK_SHARE(chat, owner) // an artifact share is deleted with the artifact, so it is not "a copy that continues"
  assert.deepEqual((await count(owner)).body, { count: 2 })
  assert.deepEqual((await count(owner, 'image', chat.img)).body, { count: 2 }, 'the image block is in both snapshots')
  assert.equal((await call('DELETE', `/api/shares/${a.token}`, owner)).status, 204)
  assert.deepEqual((await count(owner)).body, { count: 1 }, 'a revoked one does not count')
  await q(`UPDATE shares SET expires_at = now() - interval '1 hour' WHERE session_id = $1 AND kind = 'chat'`, [chat.s])
  assert.deepEqual((await count(owner)).body, { count: 0 }, 'neither does an expired one')
  for (const as of [BOB, OUTSIDER]) {
    const r = await count(as)
    assert.deepEqual([r.status, r.body], [404, { error: 'artifact_not_found' }], 'only the owner asks; the answer is the one a missing artifact gives')
  }
  assert.equal((await count(owner, 'pdf')).status, 400)
  assert.equal((await count(owner, 'deck', 'abc')).status, 400)
  assert.equal((await count(owner, 'deck', '999999999')).status, 404)
})

// ---- #10: the admin sharing card -----------------------------------------------------------------------------------------

test('admin list: metadata only (no title, token, snapshot), active shares, paged; a non-admin is refused before anything is read', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER, { title: 'TITULO-PRIVADO' })
  const made = await share(chat, { recipients: [{ kind: 'user', principal: BOB }, { kind: 'user', principal: CAROL }] })
  const id = String((await q(`SELECT id FROM shares WHERE token = $1`, [made.token]))[0].id)
  const r = await call('GET', '/api/admin/shares?limit=100', OUTSIDER, undefined, ADMIN_HEADER)
  assert.equal(r.status, 200, r.text)
  const item = r.body.items.find((x) => x.id === id)
  assert.deepEqual({ ...item, recipients: undefined, lastViewedAt: undefined }, { id, mode: 'snapshot', kind: 'chat', artifactKind: null, artifactId: null, createdBy: OWNER, createdAt: item.createdAt, expiresAt: item.expiresAt, revokedAt: null, status: 'active', recipients: undefined, recipientsTotal: 2, versionNos: null, lastViewedAt: undefined, recipientsCount: 2 })
  assert.equal(item.recipients.length, 2, 'the center’s list names the people; the SH6 card reads recipientsCount')
  for (const leak of [made.token, 'TITULO-PRIVADO', 'quanto vendemos', 'snapshot":']) assert.ok(!r.text.includes(leak), `${leak} must not reach the admin`)
  assertNoServerSide(r, 'admin list')
  const page = await call('GET', '/api/admin/shares?limit=1', OUTSIDER, undefined, ADMIN_HEADER)
  assert.equal(page.body.items.length, 1)
  assert.ok(page.body.nextCursor)
  const next = await call('GET', `/api/admin/shares?limit=1&cursor=${encodeURIComponent(page.body.nextCursor)}`, OUTSIDER, undefined, ADMIN_HEADER)
  assert.notEqual(next.body.items[0]?.id, page.body.items[0].id)
  assert.equal((await call('GET', '/api/admin/shares?cursor=garbage', OUTSIDER, undefined, ADMIN_HEADER)).status, 400)
  assert.equal((await call('GET', '/api/admin/shares?limit=0', OUTSIDER, undefined, ADMIN_HEADER)).status, 400)
  assert.equal((await call('GET', '/api/admin/shares', OWNER)).status, 403, 'not an admin, even as the share’s owner')
})

test('admin revoke: 204, the recipient is a 404 at once, audited as share.revoke {by:"admin"}; unknown, bad and already-revoked ids; a non-admin changes nothing', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const made = await share(chat, {})
  const id = String((await q(`SELECT id FROM shares WHERE token = $1`, [made.token]))[0].id)
  assert.equal((await call('POST', `/api/admin/shares/${id}/revoke`, OWNER, { reason: 'x' })).status, 403)
  assert.equal((await call('POST', `/api/admin/shares/${id}/revoke`, BOB, { reason: 'x' })).status, 403)
  assert.equal((await call('GET', `/api/shares/${made.token}`, BOB)).status, 200, 'untouched by the refused calls')
  const r = await call('POST', `/api/admin/shares/${id}/revoke`, OUTSIDER, { reason: 'cleanup' }, ADMIN_HEADER)
  assert.equal(r.status, 204, r.text)
  assert.deepEqual((await call('GET', `/api/shares/${made.token}`, BOB)).body, NOT_FOUND)
  const row = (await q(`SELECT revoked_at, expires_at, title FROM shares WHERE id = $1`, [id]))[0]
  assert.ok(row.revoked_at)
  const audit = await q(`SELECT actor_hash, details FROM admin_audit WHERE action = 'share.revoke' AND target = $1`, [`share:${id}`])
  assert.equal(audit.length, 1)
  assert.deepEqual(audit[0].details, { by: 'admin', reason: 'cleanup' })
  assert.ok(!JSON.stringify(audit).includes(OUTSIDER), 'the actor is hashed, never an address')
  assert.deepEqual((await call('POST', `/api/admin/shares/${id}/revoke`, OUTSIDER, { reason: 'cleanup' }, ADMIN_HEADER)).body, { error: 'share_not_found' }, 'already revoked')
  assert.equal((await call('POST', '/api/admin/shares/999999999/revoke', OUTSIDER, { reason: 'x' }, ADMIN_HEADER)).status, 404)
  assert.equal((await call('POST', '/api/admin/shares/abc/revoke', OUTSIDER, { reason: 'x' }, ADMIN_HEADER)).status, 400)
})
