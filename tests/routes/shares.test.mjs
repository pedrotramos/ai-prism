// Share routes (ui-polish-r3 SH5, design §2 "Interfaces"): create, preview, read, list, expiry, revoke, recipients, fork and image serving,
// against a scratch database of the local test server, with db.js connected as the NON-OWNER app role (scripts/ci/pg-roles.sql): every
// request runs under row-level security, like production. Only the share routes are mounted (on their own Express app), with the SCIM
// check, the volume reads and the volume copy replaced by stubs. No Postgres with pgvector → skipped.
//
//   node --test tests/routes/shares.test.mjs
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
const who = (n) => `sh5r-${n}-${stamp}@test.invalid`
const OWNER = who('owner')
const BOB = who('bob')
const CAROL = who('carol')
const OUTSIDER = who('outsider')
const PM = who('pmanage')
const PV = who('pview')
const GROUP = `analysts ${stamp}`
const CANARY_RESULT = 'CANARY-TOOL-RESULT-ROWS'
const CANARY_ARGS = 'SELECT CANARY_SQL'
const DBNAME = `sh5r_db_${stamp}`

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

test('create: 201 with a 22-character token, the link, the expiry and the data sources; the snapshot is frozen without tool payloads', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const r = await call('POST', '/api/shares', OWNER, createBody(chat))
  assert.equal(r.status, 201, r.text)
  assertNoServerSide(r, 'POST /api/shares')
  assert.match(r.body.token, /^[A-Za-z0-9_-]{22}$/)
  assert.equal(r.body.url, `/#/s/${r.body.token}`)
  assert.equal(r.body.mode, 'snapshot')
  assert.ok(Math.abs(Date.parse(r.body.expiresAt) - (Date.now() + 30 * 86400_000)) < 120_000)
  assert.deepEqual(r.body.dataSources, [{ kind: 'uc-table', label: 'main.sales.orders', obo: true, count: 1, key: 'uc-table:main.sales.orders' }])
  const row = (await q(`SELECT mode, kind, created_by, include_tool_payloads, snapshot, snapshot_bytes FROM shares WHERE token = $1`, [r.body.token]))[0]
  assert.equal(row.mode, 'snapshot')
  assert.equal(row.created_by, OWNER)
  assert.equal(row.include_tool_payloads, false)
  assert.equal(row.snapshot.v, 1)
  assert.equal(row.snapshot_bytes, Buffer.byteLength(JSON.stringify(row.snapshot)))
  const text = JSON.stringify(row.snapshot)
  for (const canary of [CANARY_RESULT, CANARY_ARGS, 'CANARY-REASONING', 'CANARY-URL']) assert.ok(!text.includes(canary), canary)
  assert.deepEqual(
    (await q(`SELECT kind, principal, role, added_by FROM share_recipients ORDER BY principal`)).filter((x) => x.principal === BOB),
    [{ kind: 'user', principal: BOB, role: 'view', added_by: OWNER }]
  )
})

test('create refuses: a stale acknowledgment, roles above view on a snapshot, bad expiry, bad recipients, a SCIM outage, a snapshot over the cap', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const post = (extra) => call('POST', '/api/shares', OWNER, createBody(chat, extra))
  assert.deepEqual((await post({ acknowledgedSources: [] })).body, { error: 'sources_changed', dataSources: [{ kind: 'uc-table', label: 'main.sales.orders', obo: true, count: 1, key: 'uc-table:main.sales.orders' }] })
  assert.equal((await post({ acknowledgedSources: ['uc-table:main.sales.orders', 'web:x'] })).body.error, 'sources_changed', 'the set must match exactly')
  assert.equal((await post({ acknowledgedSources: undefined })).status, 400)
  for (const role of ['edit', 'manage']) {
    const r = await post({ recipients: [{ kind: 'user', principal: BOB, role }] })
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_role'], role)
  }
  assert.equal((await post({ recipients: [{ kind: 'user', principal: BOB, role: 'view' }] })).status, 201)
  for (const expiresInDays of [0, -1, 366, 1.5, '30']) assert.deepEqual((await post({ expiresInDays })).body, { error: 'expiry_out_of_range' }, String(expiresInDays))
  assert.equal((await post({ expiresInDays: undefined })).status, 201, 'the default is 30 days')
  for (const recipients of [[], undefined, 'bob', Array.from({ length: 51 }, (_, i) => ({ kind: 'user', principal: `u${i}@x.test` })), [{ kind: 'user', principal: OWNER }], [{ kind: 'user', principal: 'not an email' }], [{ kind: 'team', principal: BOB }], [{ kind: 'user', principal: 'ghost@x.test' }]]) {
    const r = await post({ recipients })
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_recipient'], JSON.stringify(recipients)?.slice(0, 60))
  }
  stub.scimDown = true
  try {
    const r = await post({})
    assert.equal(r.status, 503)
    assert.equal(r.body.error, 'scim_unavailable')
    assert.ok(r.headers.get('retry-after'))
  } finally {
    stub.scimDown = false
  }
  stub.maxBytes = 200
  try {
    assert.deepEqual((await post({})).body, { error: 'snapshot_too_large' })
  } finally {
    stub.maxBytes = undefined
  }
})

test('create: only the owner of the source; another user’s chat, a missing chat and an artifact of another chat are one 404', { skip: SKIP }, async () => {
  const mine = await seedChat(OWNER)
  const theirs = await seedChat(CAROL)
  const bodies = []
  for (const [as, extra] of [
    [OWNER, { sessionId: theirs.s }],
    [OWNER, { sessionId: '999999999' }],
    [OUTSIDER, {}],
    [OWNER, { kind: 'artifact', sessionId: undefined, artifact: { kind: 'deck', id: theirs.deck } }],
  ]) {
    const r = await call('POST', '/api/shares', as, createBody(mine, extra))
    assert.equal(r.status, 404, JSON.stringify(extra))
    bodies.push(r.text)
  }
  assert.equal(new Set(bodies).size, 1)
  assert.deepEqual(JSON.parse(bodies[0]), { error: 'source_not_found' })
  assert.equal((await call('POST', '/api/shares', OWNER, createBody(mine, { sessionId: 'abc' }))).status, 400)
  assert.equal((await call('POST', '/api/shares', OWNER, createBody(mine, { mode: 'weekly' }))).status, 400)
})

test('create an artifact share: a deck of the caller’s chat; the snapshot carries the artifact and no messages', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const r = await call('POST', '/api/shares', OWNER, { mode: 'snapshot', kind: 'artifact', artifact: { kind: 'deck', id: chat.deck }, recipients: [{ kind: 'user', principal: BOB }], expiresInDays: 7, acknowledgedSources: ['uc-table:main.sales.orders'] })
  assert.equal(r.status, 201, r.text)
  const got = await call('GET', `/api/shares/${r.body.token}`, BOB)
  assert.equal(got.status, 200)
  assert.equal(got.body.kind, 'artifact')
  assert.deepEqual(got.body.snapshot.messages, [])
  assert.deepEqual(got.body.snapshot.artifacts.map((a) => [a.kind, a.id, a.title]), [['deck', chat.deck, 'Deck de vendas']])
  assert.equal((await call('POST', '/api/shares', OWNER, { mode: 'snapshot', kind: 'artifact', artifact: { kind: 'sheet', id: '1' }, recipients: [{ kind: 'user', principal: BOB }], acknowledgedSources: [] })).status, 400)
})

test('live create (SH7): 403 sharing_disabled while the admin policy has live off; with it on, 201, no snapshot, one role per recipient, tool payloads never; a project chat is 409 use_project_membership', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const live = (extra = {}) => call('POST', '/api/shares', OWNER, createBody(chat, { mode: 'live', recipients: [{ kind: 'user', principal: BOB, role: 'edit' }, { kind: 'user', principal: CAROL, role: 'manage' }], ...extra }))
  const off = await live()
  assert.deepEqual([off.status, off.body.error], [403, 'sharing_disabled'], 'live is OFF by default: the admin turns it on')
  await setSharing({ live: 'on' })
  try {
    const r = await live()
    assert.equal(r.status, 201, r.text)
    assert.equal(r.body.mode, 'live')
    assertNoServerSide(r, 'POST /api/shares (live)')
    const row = (await q(`SELECT mode, snapshot, snapshot_bytes, include_tool_payloads FROM shares WHERE token = $1`, [r.body.token]))[0]
    assert.deepEqual(row, { mode: 'live', snapshot: null, snapshot_bytes: null, include_tool_payloads: false })
    assert.deepEqual(
      (await q(`SELECT principal, role FROM share_recipients WHERE share_id = (SELECT id FROM shares WHERE token = $1) ORDER BY principal`, [r.body.token])).map((x) => [x.principal, x.role]),
      [[BOB, 'edit'], [CAROL, 'manage']].sort()
    )
    // the live pointer: the recipient opens the live source
    const got = await call('GET', `/api/shares/${r.body.token}`, BOB)
    assert.deepEqual(got.body, { mode: 'live', kind: 'chat', myRole: 'edit', sessionId: chat.s })
    // tool payloads are a snapshot option only
    const payloads = await live({ includeToolPayloads: true })
    assert.notEqual(payloads.status, 201)
    // an image has no edit: the role reads as view
    const art = await call('POST', '/api/shares', OWNER, { mode: 'live', kind: 'artifact', artifact: { kind: 'image', id: chat.img }, recipients: [{ kind: 'user', principal: BOB, role: 'edit' }], expiresInDays: 7, acknowledgedSources: ['uc-table:main.sales.orders'] })
    assert.equal(art.status, 201, art.text)
    assert.equal((await q(`SELECT role FROM share_recipients WHERE share_id = (SELECT id FROM shares WHERE token = $1)`, [art.body.token]))[0].role, 'view')
    // each switch closes it
    for (const policy of [{ live: 'on', chats: 'off' }, { live: 'off' }]) {
      await setSharing(policy)
      const x = await live()
      assert.deepEqual([x.status, x.body.error], [403, 'sharing_disabled'], JSON.stringify(policy))
    }
  } finally {
    await setSharing({})
  }
  const p = String((await q(`INSERT INTO projects (name, created_by) VALUES ('P', $1) RETURNING id`, [OWNER]))[0].id)
  const proj = await seedChat(OWNER, { projectId: p, title: 'no projeto' })
  await setSharing({ live: 'on' })
  try {
    const r = await call('POST', '/api/shares', OWNER, createBody(proj, { mode: 'live' }))
    assert.deepEqual([r.status, r.body.error], [409, 'use_project_membership'])
  } finally {
    await setSharing({})
  }
  assert.equal((await q(`SELECT 1 FROM shares WHERE session_id = $1`, [proj.s])).length, 0)
})

test('maxRole is enforced on create, on adding a recipient and on a role change (403 role_not_allowed), and a manager never grants above manage', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  await setSharing({ live: 'on', maxRole: 'edit' })
  try {
    const no = await call('POST', '/api/shares', OWNER, createBody(chat, { mode: 'live', recipients: [{ kind: 'user', principal: BOB, role: 'manage' }] }))
    assert.deepEqual([no.status, no.body.error], [403, 'role_not_allowed'])
    assert.equal((await q(`SELECT 1 FROM shares WHERE session_id = $1`, [chat.s])).length, 0, 'nothing was created')
    const ok = await call('POST', '/api/shares', OWNER, createBody(chat, { mode: 'live', recipients: [{ kind: 'user', principal: BOB, role: 'edit' }] }))
    assert.equal(ok.status, 201, ok.text)
    const add = await call('POST', `/api/shares/${ok.body.token}/recipients`, OWNER, { kind: 'user', principal: CAROL, role: 'manage' })
    assert.deepEqual([add.status, add.body.error], [403, 'role_not_allowed'])
    assert.equal((await call('POST', `/api/shares/${ok.body.token}/recipients`, OWNER, { kind: 'user', principal: CAROL, role: 'edit' })).status, 201)
    const up = await call('PATCH', `/api/shares/${ok.body.token}/recipients/user/${encodeURIComponent(CAROL)}`, OWNER, { role: 'manage' })
    assert.deepEqual([up.status, up.body.error], [403, 'role_not_allowed'])
  } finally {
    await setSharing({})
  }
})

test('live roster: a manager adds up to manage and removes others; an editor and a viewer add nobody (403); the owner of the share stays implicit', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  await setSharing({ live: 'on' })
  try {
    const r = await call('POST', '/api/shares', OWNER, createBody(chat, { mode: 'live', recipients: [{ kind: 'user', principal: BOB, role: 'manage' }, { kind: 'user', principal: CAROL, role: 'edit' }, { kind: 'user', principal: OUTSIDER, role: 'view' }] }))
    assert.equal(r.status, 201, r.text)
    const t = r.body.token
    const dave = `dave-${stamp}@test.invalid`
    assert.equal((await call('POST', `/api/shares/${t}/recipients`, BOB, { kind: 'user', principal: dave, role: 'manage' })).status, 201, 'a manager adds a manager')
    for (const as of [CAROL, OUTSIDER]) assert.equal((await call('POST', `/api/shares/${t}/recipients`, as, { kind: 'user', principal: `x${as}`, role: 'view' })).status, 403, as)
    assert.equal((await call('DELETE', `/api/shares/${t}/recipients/user/${encodeURIComponent(dave)}`, BOB)).status, 204, 'a manager removes')
    assert.equal((await call('PATCH', `/api/shares/${t}`, BOB, { expiresInDays: 5 })).status, 403, 'only the owner changes the expiry')
    assert.equal((await call('DELETE', `/api/shares/${t}`, BOB)).status, 403, 'only the owner revokes')
  } finally {
    await setSharing({})
  }
})

test('live fork (SH7): a recipient of a LIVE share copies the CURRENT source (built under her own RLS) into a chat of her own; the owner’s chat is untouched; a stranger and a switched-off mode are 404', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  await setSharing({ live: 'on' })
  try {
    const r = await call('POST', '/api/shares', OWNER, createBody(chat, { mode: 'live', recipients: [{ kind: 'user', principal: BOB, role: 'view' }] }))
    assert.equal(r.status, 201, r.text)
    const { token } = r.body
    assert.equal((await call('POST', `/api/shares/${token}/fork`, OUTSIDER)).status, 404)
    // the source moves on after the share: the copy is of NOW (live), not of share time
    await q(`INSERT INTO chat_messages (session_id, role, content, sent_by) VALUES ($1, 'user', 'depois do share', $2)`, [chat.s, OWNER])
    stub.copied.length = 0
    const f = await call('POST', `/api/shares/${token}/fork`, BOB)
    assert.equal(f.status, 201, f.text)
    const sid = f.body.sessionId
    const s = (await q(`SELECT user_email, project_id, ephemeral FROM chat_sessions WHERE id = $1`, [sid]))[0]
    assert.deepEqual([s.user_email, s.project_id, s.ephemeral], [BOB, null, false])
    const msgs = await q(`SELECT role, content, sent_by FROM chat_messages WHERE session_id = $1 ORDER BY id`, [sid])
    assert.ok(msgs.some((m) => m.content === 'depois do share'), 'live: the current thread')
    assert.ok(msgs.every((m) => m.sent_by === BOB), 'hers, stamped from her identity')
    const deck = (await q(`SELECT id, user_email FROM chat_decks WHERE session_id = $1`, [sid]))[0]
    assert.equal(deck.user_email, BOB)
    assert.notEqual(String(deck.id), chat.deck)
    const img = (await q(`SELECT user_email, volume_path FROM chat_images WHERE session_id = $1`, [sid]))[0]
    assert.equal(img.user_email, BOB)
    assert.deepEqual(stub.copied, ['/Volumes/a/b/c/owner/cat.png'])
    assert.notEqual(img.volume_path, '/Volumes/a/b/c/owner/cat.png')
    assert.equal((await q(`SELECT count(*)::int AS n FROM chat_tool_calls WHERE message_id IN (SELECT id FROM chat_messages WHERE session_id = $1) AND (result IS NOT NULL OR arguments::text LIKE '%CANARY%')`, [sid]))[0].n, 0, 'no tool payload')
    assertNoServerSide(f, 'POST /api/shares/:token/fork (live)')
    assert.equal((await q(`SELECT count(*)::int AS n FROM chat_messages WHERE session_id = $1`, [chat.s]))[0].n, 3, 'the owner’s chat is untouched')
    // an artifact live share forks into an artifact of hers
    const art = await call('POST', '/api/shares', OWNER, { mode: 'live', kind: 'artifact', artifact: { kind: 'deck', id: chat.deck }, recipients: [{ kind: 'user', principal: BOB, role: 'view' }], expiresInDays: 7, acknowledgedSources: ['uc-table:main.sales.orders'] })
    const fa = await call('POST', `/api/shares/${art.body.token}/fork`, BOB)
    assert.equal(fa.status, 201, fa.text)
    assert.equal(fa.body.artifact.kind, 'deck')
    assert.equal((await q(`SELECT user_email FROM chat_decks WHERE id = $1`, [fa.body.artifact.id]))[0].user_email, BOB)
    // allowCopy off, then live off: the same refusals as a snapshot
    await setSharing({ live: 'on', allowCopy: false })
    assert.deepEqual((await call('POST', `/api/shares/${token}/fork`, BOB)).body, { error: 'copy_disabled' })
    await setSharing({ live: 'off' })
    assert.deepEqual((await call('POST', `/api/shares/${token}/fork`, BOB)).body, NOT_FOUND)
  } finally {
    await setSharing({})
  }
})

test('the admin policy: a mode, a kind or tool payloads switched off refuse with 403 sharing_disabled; maxExpiryDays and users_only apply', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const post = (extra) => call('POST', '/api/shares', OWNER, createBody(chat, extra))
  try {
    for (const [policy, extra] of [
      [{ snapshot: 'off' }, {}],
      [{ chats: 'off' }, {}],
      [{ artifacts: 'off' }, { kind: 'artifact', sessionId: undefined, artifact: { kind: 'deck', id: chat.deck } }],
      [{ toolPayloads: 'never' }, { includeToolPayloads: true }],
    ]) {
      await setSharing(policy)
      const r = await post(extra)
      assert.deepEqual([r.status, r.body.error], [403, 'sharing_disabled'], JSON.stringify(policy))
    }
    await setSharing({ maxExpiryDays: 10 })
    assert.deepEqual((await post({ expiresInDays: 11 })).body, { error: 'expiry_out_of_range' })
    assert.equal((await post({ expiresInDays: 10 })).status, 201)
    assert.equal((await post({ expiresInDays: undefined })).status, 201, 'the default is the smaller of 30 and the maximum')
    await setSharing({ recipients: 'users_only' })
    assert.deepEqual((await post({ recipients: [{ kind: 'group', principal: GROUP }] })).body, { error: 'invalid_recipient' })
    await setSharing({ toolPayloads: 'owner_choice' })
    const withPayloads = await post({ includeToolPayloads: true })
    assert.equal(withPayloads.status, 201)
    const snap = (await q(`SELECT snapshot, include_tool_payloads FROM shares WHERE token = $1`, [withPayloads.body.token]))[0]
    assert.equal(snap.include_tool_payloads, true)
    assert.ok(JSON.stringify(snap.snapshot).includes(CANARY_RESULT), 'the owner’s own payload, by her opt-in under owner_choice')
  } finally {
    await setSharing({})
  }
})

test('project chats: a snapshot by project manage+ is allowed; a project viewer is 403 not_owner; a non-member 404', { skip: SKIP }, async () => {
  const p = String((await q(`INSERT INTO projects (name, created_by) VALUES ('P2', $1) RETURNING id`, [OWNER]))[0].id)
  await q(`INSERT INTO project_members (project_id, kind, principal, role) VALUES ($1, 'user', $2, 'manage'), ($1, 'user', $3, 'view')`, [p, PM, PV])
  const proj = await seedChat(OWNER, { projectId: p, title: 'de projeto' })
  assert.equal((await call('POST', '/api/shares', PM, createBody(proj))).status, 201)
  const v = await call('POST', '/api/shares', PV, createBody(proj))
  assert.deepEqual([v.status, v.body.error], [403, 'not_owner'])
  assert.equal((await call('POST', '/api/shares', OUTSIDER, createBody(proj))).status, 404)
})

test('read: a recipient gets the frozen snapshot, the owner reads her own; every failure is the same 404 body', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const { token } = await share(chat, { recipients: [{ kind: 'user', principal: BOB }] })
  const r = await call('GET', `/api/shares/${token}`, BOB)
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(Object.keys(r.body).sort(), ['createdAt', 'expiresAt', 'kind', 'mode', 'myRole', 'owner', 'snapshot', 'title'])
  assert.deepEqual([r.body.mode, r.body.kind, r.body.title, r.body.owner, r.body.myRole], ['snapshot', 'chat', 'Vendas', OWNER, 'view'])
  assert.equal(r.body.snapshot.v, 1)
  assert.equal(r.body.snapshot.messages.length, 2)
  assertNoServerSide(r, 'GET /api/shares/:token')
  assert.ok(!r.text.includes(CANARY_RESULT))
  const own = await call('GET', `/api/shares/${token}`, OWNER)
  assert.equal(own.status, 200)
  assert.equal(own.body.myRole, 'owner')

  // every way to not be able to read it: one body
  const expired = await share(chat, {})
  await q(`UPDATE shares SET expires_at = now() - interval '1 hour' WHERE token = $1`, [expired.token])
  const revoked = await share(chat, {})
  await call('DELETE', `/api/shares/${revoked.token}`, OWNER)
  const off = await share(chat, {})
  const failures = [
    ['missing', call('GET', `/api/shares/${'A'.repeat(22)}`, BOB)],
    ['malformed', call('GET', '/api/shares/not-a-token', BOB)],
    ['too long', call('GET', `/api/shares/${'a'.repeat(300)}`, BOB)],
    ['expired', call('GET', `/api/shares/${expired.token}`, BOB)],
    ['revoked', call('GET', `/api/shares/${revoked.token}`, BOB)],
    ['not a recipient', call('GET', `/api/shares/${token}`, OUTSIDER)],
  ]
  const results = await Promise.all(failures.map(async ([name, p]) => [name, await p]))
  await setSharing({ snapshot: 'off' })
  try {
    results.push(['mode off (recipient)', await call('GET', `/api/shares/${off.token}`, BOB)])
    results.push(['mode off (owner)', await call('GET', `/api/shares/${off.token}`, OWNER)])
  } finally {
    await setSharing({})
  }
  for (const [name, x] of results) {
    assert.equal(x.status, 404, name)
    assert.deepEqual(x.body, NOT_FOUND, name)
    assert.equal(x.text, results[0][1].text, `${name}: byte-identical body`)
  }
})

test('a group recipient reads the share while the group is among the caller’s groups', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const g = await call('POST', '/api/shares', OWNER, createBody(chat, { recipients: [{ kind: 'group', principal: GROUP }] }))
  assert.equal(g.status, 201, g.text)
  // withTx resolves the groups from SCIM /Me (none here: fail closed) → no access through the group
  assert.equal((await call('GET', `/api/shares/${g.body.token}`, CAROL)).status, 404)
  const rec = (await q(`SELECT kind, principal FROM share_recipients WHERE share_id = (SELECT id FROM shares WHERE token = $1)`, [g.body.token]))[0]
  assert.deepEqual(rec, { kind: 'group', principal: GROUP.toLowerCase() })
})

test('list: out (mine) and in (shared with me), newest first, with a cursor and the summary shape', { skip: SKIP }, async () => {
  const lister = who('lister')
  const chat = await seedChat(lister, { title: 'Lista' })
  const tokens = []
  for (let i = 0; i < 3; i++) tokens.push((await share(chat, { recipients: [{ kind: 'user', principal: BOB }, { kind: 'user', principal: CAROL }] }, lister)).token)
  const first = await call('GET', '/api/shares?direction=out&limit=2', lister)
  assert.equal(first.status, 200)
  assert.deepEqual(first.body.items.map((x) => x.token), [tokens[2], tokens[1]])
  assert.ok(first.body.nextCursor)
  const second = await call('GET', `/api/shares?direction=out&limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`, lister)
  assert.deepEqual(second.body.items.map((x) => x.token), [tokens[0]])
  assert.equal(second.body.nextCursor, null)
  assert.deepEqual(Object.keys(first.body.items[0]).sort(), ['artifact', 'createdAt', 'expiresAt', 'kind', 'lastViewedAt', 'mode', 'myRole', 'owner', 'recipients', 'revokedAt', 'sessionId', 'sourceOwnerOnly', 'title', 'token'])
  // SH8: what a share points at (the app opens it, and a live manager finds the shares of the chat she manages)
  assert.deepEqual([first.body.items[0].sessionId, first.body.items[0].artifact], [chat.s, null], 'the owner\'s own rows point at the chat')
  assert.equal(first.body.items[0].recipients, 2)
  assert.equal(first.body.items[0].myRole, 'owner')
  assertNoServerSide(first, 'GET /api/shares (out)')
  const inbox = await call('GET', '/api/shares?direction=in', BOB)
  assertNoServerSide(inbox, 'GET /api/shares (in)')
  assert.ok(tokens.every((t) => inbox.body.items.some((x) => x.token === t)))
  assert.ok(inbox.body.items.every((x) => x.myRole === 'view' && x.owner !== BOB))
  assert.ok(inbox.body.items.every((x) => x.sessionId === null && x.artifact === null), 'SH8: snapshot rows carry no source pointer')
  assert.deepEqual((await call('GET', '/api/shares?direction=out', OUTSIDER)).body.items, [])
  assert.deepEqual((await call('GET', '/api/shares?direction=in', OUTSIDER)).body.items, [], 'SH8 IDOR: a stranger sees no row, so no session id of somebody else\'s chat')
  assert.equal((await call('GET', '/api/shares?direction=sideways', BOB)).status, 400)
  assert.equal((await call('GET', '/api/shares?direction=out&cursor=garbage', BOB)).status, 400)
})

test('list (SH8 data minimization): a snapshot recipient\'s row carries no source pointer; the owner\'s own rows and a live recipient\'s rows do', { skip: SKIP }, async () => {
  const lister = who('pointer')
  const chat = await seedChat(lister, { title: 'Ponteiros' })
  const snap = await share(chat, { recipients: [{ kind: 'user', principal: BOB }] }, lister)
  await setSharing({ live: 'on' })
  try {
    const live = await call('POST', '/api/shares', lister, createBody(chat, { mode: 'live', recipients: [{ kind: 'user', principal: BOB, role: 'edit' }] }))
    assert.equal(live.status, 201, live.text)
    const art = await call('POST', '/api/shares', lister, { mode: 'snapshot', kind: 'artifact', artifact: { kind: 'deck', id: chat.deck }, recipients: [{ kind: 'user', principal: BOB }], acknowledgedSources: ['uc-table:main.sales.orders'] })
    assert.equal(art.status, 201, art.text)
    const inbox = (await call('GET', '/api/shares?direction=in', BOB)).body.items
    const byToken = (t) => inbox.find((x) => x.token === t)
    assert.ok(byToken(snap.token) && byToken(art.body.token), 'the snapshot rows are listed')
    for (const t of [snap.token, art.body.token]) assert.deepEqual([byToken(t).sessionId, byToken(t).artifact], [null, null], 'a snapshot recipient is given no pointer to the source')
    assert.deepEqual([byToken(live.body.token).sessionId, byToken(live.body.token).artifact], [chat.s, null], 'a live recipient reaches the source, so the row points at it')
    const mine = (await call('GET', '/api/shares?direction=out', lister)).body.items
    assert.ok(mine.filter((x) => x.kind === 'chat').every((x) => x.sessionId === chat.s), 'the owner\'s own rows point at the chat')
    assert.deepEqual(mine.find((x) => x.token === art.body.token).artifact, { kind: 'deck', id: chat.deck })
  } finally {
    await setSharing({})
  }
})

test('expiry: only the owner changes it, within the policy; a recipient is 403 not_owner, a stranger 404', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const { token } = await share(chat, {})
  const ok = await call('PATCH', `/api/shares/${token}`, OWNER, { expiresInDays: 60 })
  assert.equal(ok.status, 200, ok.text)
  assert.ok(Math.abs(Date.parse(ok.body.expiresAt) - (Date.now() + 60 * 86400_000)) < 120_000)
  assert.deepEqual((await call('PATCH', `/api/shares/${token}`, OWNER, { expiresInDays: 0 })).body, { error: 'expiry_out_of_range' })
  assert.deepEqual((await call('PATCH', `/api/shares/${token}`, OWNER, { expiresInDays: 400 })).body, { error: 'expiry_out_of_range' })
  assert.deepEqual([(await call('PATCH', `/api/shares/${token}`, BOB, { expiresInDays: 90 })).status, (await call('PATCH', `/api/shares/${token}`, BOB, { expiresInDays: 90 })).body.error], [403, 'not_owner'])
  assert.deepEqual((await call('PATCH', `/api/shares/${token}`, OUTSIDER, { expiresInDays: 90 })).body, NOT_FOUND)
})

test('expiresIn (w1-share): custom hours and days, validation edges, never (null) only while the policy allows it; the legacy expiresInDays still works', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const post = (extra) => call('POST', '/api/shares', OWNER, createBody(chat, { expiresInDays: undefined, ...extra }))
  const within = (iso, ms) => Math.abs(Date.parse(iso) - (Date.now() + ms)) < 120_000
  const eight = await post({ expiresIn: { value: 8, unit: 'hours' } })
  assert.equal(eight.status, 201, eight.text)
  assert.ok(within(eight.body.expiresAt, 8 * 3600_000))
  const d45 = await post({ expiresIn: { value: 45, unit: 'days' } })
  assert.equal(d45.status, 201)
  assert.ok(within(d45.body.expiresAt, 45 * 86400_000))
  assert.ok(within((await post({ expiresIn: { value: 1, unit: 'hours' } })).body.expiresAt, 3600_000), '1 hour is the minimum')
  assert.equal((await post({ expiresIn: { value: 90, unit: 'days' } })).status, 201, 'the default policy maximum (90 days)')
  assert.equal((await post({ expiresIn: { value: 2160, unit: 'hours' } })).status, 201)
  for (const bad of [{ value: 0, unit: 'hours' }, { value: 91, unit: 'days' }, { value: 2161, unit: 'hours' }, { value: 1.5, unit: 'hours' }, { value: 2, unit: 'weeks' }, { value: '2', unit: 'hours' }, 'never', {}]) {
    const r = await post({ expiresIn: bad })
    assert.deepEqual([r.status, r.body], [400, { error: 'expiry_out_of_range' }], JSON.stringify(bad))
  }
  const legacy = await post({ expiresInDays: 7 })
  assert.ok(within(legacy.body.expiresAt, 7 * 86400_000), 'legacy expiresInDays')
  // never: expires_at NULL, answered as null
  const never = await post({ expiresIn: null })
  assert.equal(never.status, 201, never.text)
  assert.equal(never.body.expiresAt, null)
  assert.equal((await q(`SELECT expires_at FROM shares WHERE token = $1`, [never.body.token]))[0].expires_at, null)
  // the recipient still reads it (the database treats NULL as live)
  assert.equal((await call('GET', `/api/shares/${never.body.token}`, BOB)).status, 200)
  const listed = (await call('GET', '/api/shares?direction=out', OWNER)).body.items.find((x) => x.token === never.body.token)
  assert.equal(listed.expiresAt, null)
  try {
    await setSharing({ allowNeverExpire: false })
    const r = await post({ expiresIn: null })
    assert.deepEqual([r.status, r.body], [400, { error: 'never_expire_disabled' }])
    assert.equal((await post({ expiresIn: { value: 8, unit: 'hours' } })).status, 201, 'finite expiries are unaffected')
    await setSharing({ maxExpiryDays: 10 })
    assert.equal((await post({ expiresIn: { value: 240, unit: 'hours' } })).status, 201, 'the custom maximum is the admin policy maximum')
    assert.deepEqual((await post({ expiresIn: { value: 241, unit: 'hours' } })).body, { error: 'expiry_out_of_range' })
  } finally {
    await setSharing({})
  }
})

test('expiresIn on PATCH (w1-share): the owner sets hours, days or never; never needs the policy; the audit records the choice; a recipient is still 403', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const { token } = await share(chat, {})
  const patch = (body, as = OWNER) => call('PATCH', `/api/shares/${token}`, as, body)
  const h = await patch({ expiresIn: { value: 6, unit: 'hours' } })
  assert.equal(h.status, 200, h.text)
  assert.ok(Math.abs(Date.parse(h.body.expiresAt) - (Date.now() + 6 * 3600_000)) < 120_000)
  assert.deepEqual((await patch({ expiresIn: { value: 0, unit: 'hours' } })).body, { error: 'expiry_out_of_range' })
  assert.deepEqual((await patch({ expiresIn: { value: 91, unit: 'days' } })).body, { error: 'expiry_out_of_range' })
  const n = await patch({ expiresIn: null })
  assert.deepEqual([n.status, n.body], [200, { expiresAt: null }])
  assert.equal((await q(`SELECT expires_at FROM shares WHERE token = $1`, [token]))[0].expires_at, null)
  assert.deepEqual([(await patch({ expiresIn: null }, BOB)).status, (await patch({ expiresIn: null }, BOB)).body.error], [403, 'not_owner'])
  assert.deepEqual((await patch({ expiresIn: null }, OUTSIDER)).body, NOT_FOUND)
  try {
    await setSharing({ allowNeverExpire: false })
    assert.deepEqual((await patch({ expiresIn: null })).body, { error: 'never_expire_disabled' })
  } finally {
    await setSharing({})
  }
  const rows = await q(`SELECT details FROM admin_audit WHERE action = 'share.expiry_change' AND target = $1 ORDER BY id`, [`share:${(await q(`SELECT id FROM shares WHERE token = $1`, [token]))[0].id}`])
  assert.deepEqual(rows.map((x) => x.details.expiresIn), [{ value: 6, unit: 'hours' }, 'never'])
})

test('preview carries the expiry policy the dialog needs: the maximum and whether never is offered', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const url = `/api/shares/preview?mode=snapshot&sessionId=${chat.s}`
  try {
    assert.deepEqual((await call('GET', url, OWNER)).body.policy, { live: false, maxRole: 'manage', maxExpiryDays: 90, allowNeverExpire: true })
    await setSharing({ maxExpiryDays: 14, allowNeverExpire: false })
    assert.deepEqual((await call('GET', url, OWNER)).body.policy, { live: false, maxRole: 'manage', maxExpiryDays: 14, allowNeverExpire: false })
  } finally {
    await setSharing({})
  }
})

test('revoke: only the owner, idempotent, and the recipient is a 404 at once; a recipient is 403, a stranger 404', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const { token } = await share(chat, {})
  assert.equal((await call('GET', `/api/shares/${token}`, BOB)).status, 200)
  assert.equal((await call('DELETE', `/api/shares/${token}`, BOB)).status, 403)
  assert.equal((await call('DELETE', `/api/shares/${token}`, OUTSIDER)).status, 404)
  assert.equal((await call('DELETE', `/api/shares/${token}`, OWNER)).status, 204)
  assert.equal((await call('DELETE', `/api/shares/${token}`, OWNER)).status, 204, 'idempotent')
  assert.deepEqual((await call('GET', `/api/shares/${token}`, BOB)).body, NOT_FOUND)
  assert.equal((await call('DELETE', `/api/shares/${'Z'.repeat(22)}`, OWNER)).status, 404)
  // revoking keeps the row (7 days of retention), with the time
  assert.ok((await q(`SELECT revoked_at FROM shares WHERE token = $1`, [token]))[0].revoked_at)
})

test('recipients: any recipient lists the roster; only the owner adds or removes on a snapshot, always view (D87); a recipient may leave', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const { token } = await share(chat, { recipients: [{ kind: 'user', principal: BOB }, { kind: 'user', principal: CAROL }] })
  const list = await call('GET', `/api/shares/${token}/recipients`, BOB)
  assert.equal(list.status, 200)
  assert.deepEqual(list.body.map((x) => [x.kind, x.principal, x.role, x.addedBy]), [['user', BOB, 'view', OWNER], ['user', CAROL, 'view', OWNER]])
  assert.equal((await call('GET', `/api/shares/${token}/recipients`, OUTSIDER)).status, 404)

  const dave = who('dave')
  assert.equal((await call('POST', `/api/shares/${token}/recipients`, OWNER, { kind: 'user', principal: dave, role: 'view' })).status, 201)
  assert.equal((await call('POST', `/api/shares/${token}/recipients`, OWNER, { kind: 'user', principal: who('erin') })).status, 201, 'the role defaults to view')
  for (const role of ['edit', 'manage', 'owner']) {
    const r = await call('POST', `/api/shares/${token}/recipients`, OWNER, { kind: 'user', principal: who('frank'), role })
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_role'], role)
  }
  assert.deepEqual((await call('POST', `/api/shares/${token}/recipients`, OWNER, { kind: 'user', principal: 'ghost@x.test' })).body, { error: 'invalid_recipient' })
  assert.equal((await call('POST', `/api/shares/${token}/recipients`, OWNER, { kind: 'user', principal: dave })).status, 200, 'adding twice is a no-op')
  // D87: a snapshot recipient adds nobody, and nobody changes a snapshot role
  const byRecipient = await call('POST', `/api/shares/${token}/recipients`, BOB, { kind: 'user', principal: who('gus') })
  assert.deepEqual([byRecipient.status, byRecipient.body.error], [403, 'not_owner'])
  assert.equal((await call('POST', `/api/shares/${token}/recipients`, OUTSIDER, { kind: 'user', principal: who('gus') })).status, 404)
  for (const as of [OWNER, BOB]) {
    const r = await call('PATCH', `/api/shares/${token}/recipients/user/${encodeURIComponent(CAROL)}`, as, { role: 'edit' })
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_role'], `role patch as ${as === OWNER ? 'owner' : 'recipient'}`)
  }
  // removing: the owner removes anyone; a recipient only herself
  assert.equal((await call('DELETE', `/api/shares/${token}/recipients/user/${encodeURIComponent(CAROL)}`, BOB)).status, 403)
  assert.equal((await call('DELETE', `/api/shares/${token}/recipients/user/${encodeURIComponent(dave)}`, OWNER)).status, 204)
  assert.equal((await call('DELETE', `/api/shares/${token}/recipients/user/${encodeURIComponent(BOB)}`, BOB)).status, 204, 'leaving')
  assert.deepEqual((await call('GET', `/api/shares/${token}`, BOB)).body, NOT_FOUND, 'after leaving')
  assert.equal((await call('DELETE', `/api/shares/${token}/recipients/user/${encodeURIComponent(BOB)}`, OWNER)).status, 404, 'not a recipient any more')
})

test('fork: a recipient copies the snapshot into a chat of her own (own artifacts, block ids remapped, no payloads); allowCopy=false refuses; a stranger 404', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const { token } = await share(chat, {})
  assert.equal((await call('POST', `/api/shares/${token}/fork`, OUTSIDER)).status, 404)
  const r = await call('POST', `/api/shares/${token}/fork`, BOB)
  assert.equal(r.status, 201, r.text)
  const sid = r.body.sessionId
  const s = (await q(`SELECT user_email, project_id, title, ephemeral FROM chat_sessions WHERE id = $1`, [sid]))[0]
  assert.deepEqual([s.user_email, s.project_id, s.ephemeral], [BOB, null, false])
  const msgs = await q(`SELECT role, content, blocks, sent_by FROM chat_messages WHERE session_id = $1 ORDER BY id`, [sid])
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant'])
  assert.ok(msgs.every((m) => m.sent_by === BOB), 'she owns the copy')
  const deck = (await q(`SELECT id, user_email, title FROM chat_decks WHERE session_id = $1`, [sid]))[0]
  assert.equal(deck.user_email, BOB)
  assert.notEqual(String(deck.id), chat.deck)
  const img = (await q(`SELECT id, user_email, volume_path FROM chat_images WHERE session_id = $1`, [sid]))[0]
  assert.equal(img.user_email, BOB)
  assert.deepEqual(stub.copied.slice(-1), ['/Volumes/a/b/c/owner/cat.png'])
  assert.notEqual(img.volume_path, '/Volumes/a/b/c/owner/cat.png', 'her own file, never the owner’s')
  assert.deepEqual(msgs[1].blocks, [{ type: 'deck-html', deckId: String(deck.id), title: 'Deck de vendas' }, { type: 'image', imageId: String(img.id) }])
  assert.equal((await q(`SELECT count(*)::int AS n FROM chat_tool_calls WHERE message_id IN (SELECT id FROM chat_messages WHERE session_id = $1) AND (result IS NOT NULL OR arguments::text LIKE '%CANARY%')`, [sid]))[0].n, 0)
  // the fork survives the revoke and is hers
  await call('DELETE', `/api/shares/${token}`, OWNER)
  assert.equal((await q(`SELECT 1 FROM chat_sessions WHERE id = $1`, [sid])).length, 1)
  // an artifact share forks into an artifact of hers, in a new chat
  const art = await call('POST', '/api/shares', OWNER, { mode: 'snapshot', kind: 'artifact', artifact: { kind: 'deck', id: chat.deck }, recipients: [{ kind: 'user', principal: BOB }], expiresInDays: 7, acknowledgedSources: ['uc-table:main.sales.orders'] })
  const f = await call('POST', `/api/shares/${art.body.token}/fork`, BOB)
  assert.equal(f.status, 201, f.text)
  assert.equal(f.body.artifact.kind, 'deck')
  assert.equal((await q(`SELECT user_email FROM chat_decks WHERE id = $1`, [f.body.artifact.id]))[0].user_email, BOB)
  // the admin switch
  const again = await share(chat, {})
  await setSharing({ allowCopy: false })
  try {
    const refused = await call('POST', `/api/shares/${again.token}/fork`, BOB)
    assert.deepEqual([refused.status, refused.body.error], [403, 'copy_disabled'])
  } finally {
    await setSharing({})
  }
})

test('images: a snapshot serves only the ids inside it, from the app’s stored path, private and never sniffed; anything else is the one 404', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const other = await seedChat(OWNER, { title: 'outro' })
  const { token } = await share(chat, {})
  stub.imageReads.length = 0
  const ok = await call('GET', `/api/shares/${token}/images/${chat.img}`, BOB)
  assert.equal(ok.status, 200)
  assert.equal(ok.buf.toString(), 'PNGBYTES')
  assert.equal(ok.headers.get('content-type'), 'image/png')
  assert.equal(ok.headers.get('cache-control'), 'private, no-cache')
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(stub.imageReads, ['/Volumes/a/b/c/owner/cat.png'])
  const bad = [
    await call('GET', `/api/shares/${token}/images/${other.img}`, BOB), // an image of the owner's, not in the snapshot
    await call('GET', `/api/shares/${token}/images/999999`, BOB),
    await call('GET', `/api/shares/${token}/images/abc`, BOB),
    await call('GET', `/api/shares/${token}/images/${chat.img}`, OUTSIDER),
    await call('GET', `/api/shares/${'q'.repeat(22)}/images/${chat.img}`, BOB),
  ]
  for (const x of bad) {
    assert.equal(x.status, 404)
    assert.deepEqual(x.body, NOT_FOUND)
  }
  assert.equal(stub.imageReads.length, 1, 'no volume read for a refused image')
  await call('DELETE', `/api/shares/${token}`, OWNER)
  assert.equal((await call('GET', `/api/shares/${token}/images/${chat.img}`, BOB)).status, 404, 'revoked')
})

test('preview: the data sources with their acknowledgment keys, the payload flag, the size and the existing shares (owner only)', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const made = await share(chat, {})
  const r = await call('GET', `/api/shares/preview?mode=snapshot&sessionId=${chat.s}`, OWNER)
  assert.equal(r.status, 200, r.text)
  assert.deepEqual(r.body.dataSources, [{ kind: 'uc-table', label: 'main.sales.orders', obo: true, count: 1, key: 'uc-table:main.sales.orders' }])
  assertNoServerSide(r, 'GET /api/shares/preview')
  assert.equal(r.body.requiresAcknowledgment, true, 'kept from the project move (SH1)')
  assert.equal(r.body.toolPayloadsPresent, true)
  assert.equal(typeof r.body.snapshotBytes, 'number')
  assert.deepEqual(r.body.existingShares.map((x) => x.token), [made.token])
  const art = await call('GET', `/api/shares/preview?mode=snapshot&artifactKind=deck&artifactId=${chat.deck}`, OWNER)
  assert.equal(art.status, 200)
  assert.equal(art.body.dataSources.length, 1)
  assert.equal((await call('GET', `/api/shares/preview?mode=snapshot&sessionId=${chat.s}`, OUTSIDER)).status, 404)
  assert.equal((await call('GET', `/api/shares/preview?sessionId=${chat.s}`, OWNER)).status, 200, 'the SH1 call (no mode) still works')
})

test('preview (SH8): carries the admin policy the dialog needs: live only while its switch is on, and the highest role; a stranger still gets the 404, never the policy', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER)
  const url = `/api/shares/preview?mode=snapshot&sessionId=${chat.s}`
  try {
    await setSharing({ live: 'off', maxRole: 'manage' })
    assert.deepEqual((await call('GET', url, OWNER)).body.policy, { live: false, maxRole: 'manage', maxExpiryDays: 90, allowNeverExpire: true })
    await setSharing({ live: 'on', maxRole: 'edit' })
    assert.deepEqual((await call('GET', url, OWNER)).body.policy, { live: true, maxRole: 'edit', maxExpiryDays: 90, allowNeverExpire: true })
    const stranger = await call('GET', url, OUTSIDER)
    assert.equal(stranger.status, 404)
    assert.ok(!('policy' in (stranger.body || {})), 'a stranger learns nothing')
  } finally {
    await setSharing({})
  }
})

test('audit: counts and kinds only (never an address or content); a view is recorded once per recipient, share and day; denials are rate-limited', { skip: SKIP }, async () => {
  const { resetShareAuditState } = await import('../../server/domains/artifacts/shareAudit.ts')
  resetShareAuditState()
  const chat = await seedChat(OWNER)
  await q(`DELETE FROM admin_audit WHERE action LIKE 'share.%'`)
  const { token } = await share(chat, { recipients: [{ kind: 'user', principal: BOB }, { kind: 'user', principal: CAROL }] })
  const id = String((await q(`SELECT id FROM shares WHERE token = $1`, [token]))[0].id)
  for (let i = 0; i < 3; i++) await call('GET', `/api/shares/${token}`, BOB)
  await call('GET', `/api/shares/${token}`, CAROL)
  await call('GET', `/api/shares/${token}`, OWNER)
  await call('PATCH', `/api/shares/${token}`, OWNER, { expiresInDays: 10 })
  // a recipient trying the owner's controls: refused, and the refusals are bounded
  for (let i = 0; i < 12; i++) await call('PATCH', `/api/shares/${token}`, BOB, { expiresInDays: 5 })
  await call('POST', `/api/shares/${token}/fork`, BOB)
  await call('DELETE', `/api/shares/${token}/recipients/user/${encodeURIComponent(CAROL)}`, CAROL)
  await call('DELETE', `/api/shares/${token}`, OWNER)
  const rows = await q(`SELECT action, target, details FROM admin_audit WHERE action LIKE 'share.%' ORDER BY id`)
  const by = (a) => rows.filter((x) => x.action === a)
  assert.equal(by('share.create').length, 1)
  assert.deepEqual(by('share.create')[0].details, { mode: 'snapshot', kind: 'chat', recipients: 2, roles: { view: 2, edit: 0, manage: 0 }, sourceKinds: ['uc-table'], includeToolPayloads: false, expiresIn: { value: 30, unit: 'days' } })
  assert.equal(by('share.create')[0].target, `share:${id}`)
  assert.equal(by('share.view').length, 2, 'once per recipient per share per day, and never the owner')
  assert.equal(by('share.expiry_change').length, 1)
  assert.deepEqual(by('share.expiry_change')[0].details, { by: 'owner', expiresIn: { value: 10, unit: 'days' } })
  assert.equal(by('share.fork').length, 1)
  assert.equal(by('share.leave').length, 1)
  assert.deepEqual(by('share.revoke').map((x) => x.details), [{ by: 'owner' }])
  const denied = by('share.denied')
  assert.equal(denied.length, 5, 'rate-limited to 5 per person per window')
  assert.deepEqual(denied[0].details, { reason: 'rank_too_low' })
  assert.equal(denied[0].target, `share:${id}`)
  const everything = JSON.stringify(rows)
  for (const leak of [OWNER, BOB, CAROL, 'Vendas', CANARY_RESULT, 'main.sales.orders', token]) assert.ok(!everything.includes(leak), `${leak} must not be in the audit`)
})

test('the retention sweep deletes shares 7 days after expiry or revocation, in batches, and audits a count', { skip: SKIP }, async () => {
  const { runShareSweep } = await import('../../server/retention.ts')
  const chat = await seedChat(OWNER)
  const old = await share(chat, {})
  const recent = await share(chat, {})
  const fresh = await share(chat, {})
  await q(`UPDATE shares SET expires_at = now() - interval '8 days' WHERE token = $1`, [old.token])
  await q(`UPDATE shares SET expires_at = now() - interval '1 day' WHERE token = $1`, [recent.token])
  const rev = await share(chat, {})
  await q(`UPDATE shares SET revoked_at = now() - interval '9 days' WHERE token = $1`, [rev.token])
  const silent = { info() {}, warn() {} }
  const out = await runShareSweep({ log: silent })
  assert.equal(out.status, 'done')
  assert.equal(out.shares, 2)
  const left = (await q(`SELECT token FROM shares WHERE token = ANY($1)`, [[old.token, recent.token, fresh.token, rev.token]])).map((x) => x.token).sort()
  assert.deepEqual(left, [recent.token, fresh.token].sort())
  assert.equal((await q(`SELECT 1 FROM share_recipients WHERE share_id NOT IN (SELECT id FROM shares)`)).length, 0)
  assert.deepEqual((await q(`SELECT details FROM admin_audit WHERE action = 'retention.share_sweep' ORDER BY id DESC LIMIT 1`))[0].details, { shares: 2 })
})

test('only the owner’s own source can be shared: nothing is written for a refused request', { skip: SKIP }, async () => {
  const theirs = await seedChat(CAROL, { title: 'dela' })
  const before = (await q(`SELECT count(*)::int AS n FROM shares`))[0].n
  await call('POST', '/api/shares', OWNER, createBody(theirs))
  await call('POST', '/api/shares', OWNER, createBody(theirs, { recipients: [{ kind: 'user', principal: 'ghost@x.test' }] }))
  assert.equal((await q(`SELECT count(*)::int AS n FROM shares`))[0].n, before)
})
