// Live sharing, the server side end to end (ui-polish-r3 SH7): the REAL app (server/index.js, every route, the SSE turn writer, the fake AI
// Gateway of scripts/fake-gateway.mjs) on a scratch database, with db.js connected as the NON-OWNER app role (scripts/ci/pg-roles.sql),
// so every request runs under row-level security like production. Only the gateway is fake. No Postgres with pgvector → skipped.
//
//   - the ROUTE CLASSIFICATION matrix (server/routeClassification.ts): one live share per rank (view, edit, manage) plus the owner and a
//     stranger; every classified route is called as each of them and answers by rank (read 1, post 2, rewrite or settings 3, owner 4);
//     a table row with no probe here fails, so the table and this matrix cannot drift apart;
//   - turn admission BEFORE the SSE stream opens (chat, continue and regenerate), the same 403 share_read_only on all three, and the lock
//     is never taken for a reader;
//   - the TOKEN SPY: a recipient's turn and AI edit reach the model with the recipient's own token, never the owner's;
//   - sourceRank (kept apart from shareRank), the session payload's `share`, artifact routes that need no chat row, the save without a
//     base revision (428), the attach route (409 live_shared, F2).
//
//   node --test tests/routes/live.test.mjs
import { sseData } from '../../shared/sse.ts'
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { startFakeGateway } from '../../scripts/fake-gateway.mjs'
import { ROUTE_CLASSES } from '../../server/routeClassification.ts'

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
env.RATE_LIMIT_API_PER_MIN = '0'
env.RATE_LIMIT_TURNS_PER_MIN = '0'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME
delete env.DATABRICKS_APP_PORT
delete env.DATABRICKS_APP_URL

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const who = (n) => `sh7r-${n}-${stamp}@test.invalid`
const OWNER = who('owner')
const VIEWER = who('view')
const EDITOR = who('edit')
const MANAGER = who('manage')
const STRANGER = who('stranger')
const ART_EDITOR = who('arted') // edit on ONE deck, nothing else
const ART_VIEWER = who('artview')
const DBNAME = `sh7r_db_${stamp}`
const MODEL = 'databricks-claude-sonnet-5-5'
const tokenOf = (email) => `tok-${email}`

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

let raw, server, base, gw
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
  await setSharing({ live: 'on' })
  gw = await startFakeGateway({ port: 0 })
  env.DATABRICKS_HOST = gw.url
  env.PGDATABASE = DBNAME
  env.PGUSER = APP_ROLE
  const { app } = await import('../../server/index.js')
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
  await gw?.close()
  await raw?.end().catch(() => {})
  if (SKIP) return
  await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [DBNAME]).catch(() => {})
  await superuser(`DROP DATABASE IF EXISTS ${DBNAME}`).catch(() => {})
})

const q = async (sql, params = []) => (await raw.query(sql, params)).rows
async function setSharing(value) {
  await q(`INSERT INTO app_settings (key, value, updated_by_hash) VALUES ('sharing', $1::jsonb, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(value)])
}
let tokenSeq = 0
const shareToken = () => `R${String(++tokenSeq).padStart(5, '0')}${stamp}`.padEnd(22, 'x').slice(0, 22)

/** A request as `email`, with that user's own access token (the token spy reads it back at the gateway). */
async function call(method, p, email, body, { form, headers = {} } = {}) {
  const init = { method, headers: { 'x-forwarded-email': email, 'x-forwarded-access-token': tokenOf(email), ...headers } }
  if (form) init.body = form
  else if (body !== undefined) {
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
  return { status: res.status, body: json, text, headers: res.headers }
}
const chatForm = (payload) => {
  const f = new FormData()
  f.append('payload', JSON.stringify(payload))
  return f
}
const sse = (text) =>
  text
    .split('\n\n')
    .map((b) => sseData(b)).filter((d) => d !== null).map((d) => JSON.parse(d))

/**
 * A chat of OWNER (personal, with a live share: view / edit / manage), its messages (the last one an unanswered question), a tool call,
 * a deck, a spreadsheet, a document and an image. Fresh per call: a probe may change or delete what it touches.
 */
async function world({ live = true } = {}) {
  const s = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'Vendas', $2) RETURNING id`, [OWNER, MODEL]))[0].id)
  const msg = async (role, content, extra = {}) => {
    const id = String((await q(`INSERT INTO chat_messages (session_id, role, content, sent_by, blocks) VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING id`, [s, role, content, OWNER, extra.blocks ? JSON.stringify(extra.blocks) : null]))[0].id)
    await q(`UPDATE chat_messages SET variant_group = id WHERE id = $1`, [id])
    return id
  }
  const m1 = await msg('user', 'quanto vendemos?')
  const m2 = await msg('assistant', 'Vendemos 10.')
  const m3 = await msg('user', 'e no mês passado?')
  await q(`INSERT INTO chat_tool_calls (message_id, seq, tool_name, status) VALUES ($1, 0, 'ask_genie_one', 'ok')`, [m2])
  const deck = String((await q(`INSERT INTO chat_decks (session_id, user_email, title, slides, meta) VALUES ($1, $2, 'Deck', $3::jsonb, '{"format":"html"}') RETURNING id`, [s, OWNER, JSON.stringify(['<section>um</section>'])]))[0].id)
  const sheet = String((await q(`INSERT INTO chat_spreadsheets (session_id, user_email, title, spec) VALUES ($1, $2, 'Planilha', '{"sheets":[]}'::jsonb) RETURNING id`, [s, OWNER]))[0].id)
  const doc = String((await q(`INSERT INTO chat_documents (session_id, user_email, title, markdown) VALUES ($1, $2, 'Doc', '# oi') RETURNING id`, [s, OWNER]))[0].id)
  const img = String((await q(`INSERT INTO chat_images (session_id, user_email, prompt, model, volume_path, content_type) VALUES ($1, $2, 'gato', 'img', '/Volumes/a/b/c/o/cat.png', 'image/png') RETURNING id`, [s, OWNER]))[0].id)
  let sh = null
  if (live) {
    sh = String((await q(`INSERT INTO shares (token, mode, kind, session_id, title, created_by, expires_at) VALUES ($1, 'live', 'chat', $2, 'Vendas', $3, now() + interval '30 days') RETURNING id`, [shareToken(), s, OWNER]))[0].id)
    for (const [p, role] of [[VIEWER, 'view'], [EDITOR, 'edit'], [MANAGER, 'manage']]) {
      await q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, $3, $4)`, [sh, p, role, OWNER])
    }
  }
  return { s, m1, m2, m3, deck, sheet, doc, img, sh }
}

const IDENTITIES = [
  ['view', VIEWER, 1],
  ['edit', EDITOR, 2],
  ['manage', MANAGER, 3],
  ['owner', OWNER, 4],
  ['stranger', STRANGER, 0],
]

// The probe of every classified route: how to call it for a world `w`. `ok` = statuses of a caller who may (anything but a refusal of
// access: 401, 403, 404, and for `ok` the route's own answer: a 400 for an empty instruction still proves the access check passed).
const deckBody = (w) => ({ title: 'Deck novo', slides: ['<section>dois</section>'], baseRevision: 1 })
const PROBES = {
  'GET /api/sessions/:id': (w) => ['GET', `/api/sessions/${w.s}`],
  'GET /api/sessions/:id/messages': (w) => ['GET', `/api/sessions/${w.s}/messages`],
  'PATCH /api/sessions/:id': (w) => ['PATCH', `/api/sessions/${w.s}`, { title: 'Novo título' }],
  'DELETE /api/sessions/:id': (w) => ['DELETE', `/api/sessions/${w.s}`],
  'POST /api/sessions/:id/compact': (w) => ['POST', `/api/sessions/${w.s}/compact`, { model: MODEL }],
  'POST /api/chat': (w) => ['POST', '/api/chat', undefined, { form: chatForm({ prompt: 'oi de novo', model: MODEL, enabledTools: [], sessionId: w.s }) }],
  'POST /api/sessions/:id/continue': (w) => ['POST', `/api/sessions/${w.s}/continue`, { model: MODEL }],
  'POST /api/sessions/:id/messages/:messageId/regenerate': (w) => ['POST', `/api/sessions/${w.s}/messages/${w.m2}/regenerate`, { model: MODEL }],
  'PATCH /api/messages/:id/activate': (w) => ['PATCH', `/api/messages/${w.m2}/activate`],
  'POST /api/sessions/:id/messages/:messageId/edit': (w) => ['POST', `/api/sessions/${w.s}/messages/${w.m1}/edit`, { content: 'quanto vendemos em 2024?' }],
  'POST /api/sessions/:id/messages/:messageId/question-answers': (w) => ['POST', `/api/sessions/${w.s}/messages/${w.m2}/question-answers`, { answers: {} }],
  'GET /api/decks/:id': (w) => ['GET', `/api/decks/${w.deck}`],
  'PATCH /api/decks/:id': (w) => ['PATCH', `/api/decks/${w.deck}`, deckBody(w)],
  'POST /api/decks/:id/tweak': (w) => ['POST', `/api/decks/${w.deck}/tweak`, { instruction: '', baseRevision: 1 }],
  'POST /api/decks/:id/export-html': (w) => ['POST', `/api/decks/${w.deck}/export-html`, { slides: [] }],
  'GET /api/spreadsheets/:id': (w) => ['GET', `/api/spreadsheets/${w.sheet}`],
  'GET /api/spreadsheets/:id/export': (w) => ['GET', `/api/spreadsheets/${w.sheet}/export`],
  'PATCH /api/spreadsheets/:id': (w) => ['PATCH', `/api/spreadsheets/${w.sheet}`, { title: 'x', baseRevision: 1 }],
  'POST /api/spreadsheets/:id/tweak': (w) => ['POST', `/api/spreadsheets/${w.sheet}/tweak`, { instruction: '', baseRevision: 1 }],
  'GET /api/documents/:id': (w) => ['GET', `/api/documents/${w.doc}`],
  'GET /api/documents/:id/export': (w) => ['GET', `/api/documents/${w.doc}/export?format=md`],
  'PATCH /api/documents/:id': (w) => ['PATCH', `/api/documents/${w.doc}`, { title: 'Doc novo', markdown: '# novo', baseRevision: 1 }],
  'POST /api/documents/:id/tweak': (w) => ['POST', `/api/documents/${w.doc}/tweak`, { instruction: '', baseRevision: 1 }],
  'GET /api/images/:id': (w) => ['GET', `/api/images/${w.img}`],
  'DELETE /api/artifacts/:kind/:id': (w) => ['DELETE', `/api/artifacts/deck/${w.deck}`],
  // the versions API (versioning-v3): a version's reads are rank 1; save version and restore take the base revision from the If-Match HEADER only (a body baseRevision is refused: 428)
  'GET /api/artifacts/:kind/:id/state': (w) => ['GET', `/api/artifacts/deck/${w.deck}/state`],
  'GET /api/artifacts/:kind/:id/thumbnail': (w) => ['GET', `/api/artifacts/deck/${w.deck}/thumbnail?r=1`],
  'GET /api/artifacts/:kind/:id/versions': (w) => ['GET', `/api/artifacts/document/${w.doc}/versions`],
  'GET /api/artifacts/:kind/:id/versions/:n': (w) => ['GET', `/api/artifacts/spreadsheet/${w.sheet}/versions/1`],
  'GET /api/artifacts/:kind/:id/versions/:n/export': (w) => ['GET', `/api/artifacts/document/${w.doc}/versions/1/export?format=md`],
  'POST /api/artifacts/:kind/:id/versions/:n/export': (w) => ['POST', `/api/artifacts/deck/${w.deck}/versions/1/export`, { slides: [] }],
  'POST /api/artifacts/:kind/:id/versions': (w) => ['POST', `/api/artifacts/deck/${w.deck}/versions`, {}, { headers: { 'if-match': '1' } }],
  'POST /api/artifacts/:kind/:id/versions/:n/restore': (w) => ['POST', `/api/artifacts/document/${w.doc}/versions/1/restore`, {}, { headers: { 'if-match': '1' } }],
}
// the routes of the table the matrix does not call, each with the test that does
const COVERED_ELSEWHERE = {
  'GET /api/artifacts/:kind/:id/chat-snapshots': 'the test of its own, above this table: only the chat’s creator is answered; every other rank is the stranger’s 404, not a 403',
  'POST /api/projects/:id/sessions': 'the attach route: 409 live_shared (F2), below',
  'POST /api/mcp-apps/:toolCallId/tools/call': 'server/domains/mcp/routes/mcpApps.test.ts (the row says canPost)',
  'GET /api/mcp-apps/:toolCallId/context': 'server/domains/mcp/routes/mcpApps.test.ts',
  'GET /api/mcp-apps/view/:toolCallId': 'server/domains/mcp/routes/mcpApps.test.ts',
  'DELETE /api/projects/:id/sessions/:sessionId': 'tests/routes/projects.test.mjs (a project chat; a live share never reaches one)',
  'GET /api/projects/:id/sessions': 'tests/routes/projects.test.mjs',
}

test('GET /api/artifacts/:kind/:id/chat-snapshots (rank 4): the chat’s creator gets { count }; a manager, an editor, a viewer and a stranger get the same 404', { skip: SKIP }, async () => {
  const w = await world()
  const own = await call('GET', `/api/artifacts/deck/${w.deck}/chat-snapshots`, OWNER)
  assert.deepEqual([own.status, typeof own.body?.count], [200, 'number'], `owner: ${own.status} ${own.text.slice(0, 120)}`)
  for (const [name, email] of [['manage', MANAGER], ['edit', EDITOR], ['view', VIEWER], ['stranger', STRANGER]]) {
    const r = await call('GET', `/api/artifacts/deck/${w.deck}/chat-snapshots`, email)
    assert.deepEqual([r.status, r.body], [404, { error: 'artifact_not_found' }], `${name}: ${r.status} ${r.text.slice(0, 120)}`)
  }
})

test('save version and restore need the If-Match HEADER: a body baseRevision is 428 for the owner and writes nothing; with the header it is 200 and says whether a version was created', { skip: SKIP }, async () => {
  const w = await world()
  const before = (await q(`SELECT revision, version_no FROM chat_decks WHERE id = $1`, [w.deck]))[0]
  for (const [p, body] of [[`/api/artifacts/deck/${w.deck}/versions`, { baseRevision: Number(before.revision) }], [`/api/artifacts/deck/${w.deck}/versions/1/restore`, { baseRevision: Number(before.revision) }]]) {
    const r = await call('POST', p, OWNER, body)
    assert.deepEqual([r.status, r.body?.error], [428, 'revision_required'], `${p}: ${r.status} ${r.text.slice(0, 120)}`)
  }
  assert.deepEqual((await q(`SELECT revision, version_no FROM chat_decks WHERE id = $1`, [w.deck]))[0], before, 'nothing was written')
  const ok = await call('POST', `/api/artifacts/deck/${w.deck}/versions`, OWNER, {}, { headers: { 'if-match': String(before.revision) } })
  assert.equal(ok.status, 200, ok.text.slice(0, 160))
  assert.equal(typeof ok.body?.created, 'boolean')
})

test('the matrix has a probe for every classified route that reaches a chat or an artifact (a new row without one fails)', { skip: SKIP }, () => {
  const need = Object.entries(ROUTE_CLASSES)
    .filter(([, c]) => c.rank >= 1 && c.how !== 'share')
    .map(([line]) => line)
  const missing = need.filter((l) => !PROBES[l] && !COVERED_ELSEWHERE[l])
  assert.deepEqual(missing, [], 'add a probe in tests/routes/live.test.mjs or say where it is covered')
  for (const l of Object.keys(PROBES)) assert.ok(ROUTE_CLASSES[l], `${l} is probed but not classified`)
})

for (const [line, probe] of Object.entries(PROBES)) {
  test(`matrix: ${line} answers by rank (view, edit, manage, owner, a stranger)`, { skip: SKIP }, async () => {
    const cls = ROUTE_CLASSES[line]
    for (const [name, email, rank] of IDENTITIES) {
      const w = await world()
      const [method, p, body, extra] = probe(w)
      const r = await call(method, p, email, body, extra)
      const label = `${line} as ${name}: ${r.status} ${r.text.slice(0, 160)}`
      if (rank === 0 && line === 'GET /api/sessions/:id/messages') {
        // the list route has always answered a stranger with an empty thread (tests/routes.test.mjs): 200 with no message, nothing of the chat
        assert.deepEqual([r.status, r.body?.messages], [200, []], label)
      } else if (rank === 0) {
        // a stranger: nothing is confirmed (a 404, or the 403 a forged id gets on /api/chat); never a success, never a role-specific refusal
        assert.ok([403, 404].includes(r.status), label)
        assert.notEqual(r.body?.error, 'share_read_only', `${label}: a stranger learns nothing about the share`)
        assert.notEqual(r.body?.error, 'artifact_read_only', label)
      } else if (rank < cls.rank) {
        assert.equal(r.status, 403, label)
        const code = r.body?.error ?? r.body?.code
        assert.equal(code, cls.below, label)
      } else {
        assert.ok(![401, 403, 404].includes(r.status), label)
      }
    }
  })
}

// ---- turn admission, before the SSE stream opens -----------------------------------------------------------------------

test('a reader is refused before the stream opens (JSON 403 share_read_only, no event-stream) on chat, continue and regenerate, and never holds the turn lock', { skip: SKIP }, async () => {
  const w = await world()
  const read = await call('POST', '/api/chat', VIEWER, undefined, { form: chatForm({ prompt: 'posso?', model: MODEL, enabledTools: [], sessionId: w.s }) })
  assert.equal(read.status, 403)
  assert.match(read.headers.get('content-type') || '', /application\/json/)
  assert.deepEqual(read.body, { error: 'share_read_only' })
  const cont = await call('POST', `/api/sessions/${w.s}/continue`, VIEWER, { model: MODEL })
  assert.deepEqual([cont.status, cont.body], [403, { error: 'share_read_only' }])
  // an editor may post, but not rewrite: regenerate needs manage
  const regen = await call('POST', `/api/sessions/${w.s}/messages/${w.m2}/regenerate`, EDITOR, { model: MODEL })
  assert.deepEqual([regen.status, regen.body], [403, { error: 'share_read_only' }])
  // none of them took the lock: the editor posts at once (a 409 turn_in_flight would mean a reader held it)
  const turn = await call('POST', '/api/chat', EDITOR, undefined, { form: chatForm({ prompt: 'minha vez', model: MODEL, enabledTools: [], sessionId: w.s }) })
  assert.equal(turn.status, 200)
  assert.match(turn.headers.get('content-type') || '', /text\/event-stream/)
  const events = sse(turn.text)
  assert.ok(events.some((e) => e.type === 'done'), JSON.stringify(events.map((e) => e.type)))
  assert.equal(events.some((e) => e.type === 'error'), false, JSON.stringify(events.filter((e) => e.type === 'error')))
  // the editor's turn is hers: her message, stamped from her identity, in the owner's chat
  const rows = await q(`SELECT role, sent_by, variant_group, id FROM chat_messages WHERE session_id = $1 AND sent_by = $2 ORDER BY id`, [w.s, EDITOR])
  assert.deepEqual(rows.map((r) => r.role), ['user', 'assistant'])
  assert.ok(rows.every((r) => String(r.variant_group) === String(r.id)), 'variant_group written')
  const sess = (await q(`SELECT updated_at FROM chat_sessions WHERE id = $1`, [w.s]))[0]
  assert.ok(Date.now() - new Date(sess.updated_at).getTime() < 60_000, 'updated_at moved')
  // a manager rewrites history
  const mregen = await call('POST', `/api/sessions/${w.s}/messages/${w.m2}/regenerate`, MANAGER, { model: MODEL })
  assert.equal(mregen.status, 200)
})

test('the ledger row of a recipient’s turn is HERS (user_email = hers), never the owner’s', { skip: SKIP }, async () => {
  const w = await world()
  const turn = await call('POST', '/api/chat', EDITOR, undefined, { form: chatForm({ prompt: 'custo', model: MODEL, enabledTools: [], sessionId: w.s }) })
  assert.equal(turn.status, 200)
  const rows = await q(`SELECT DISTINCT user_email FROM usage_ledger WHERE session_id = $1`, [w.s])
  assert.deepEqual(rows.map((r) => r.user_email), [EDITOR])
})

// ---- the token spy -----------------------------------------------------------------------------------------------------

test('token spy: a recipient’s turn and AI edit reach the model with the RECIPIENT’s token, never the owner’s', { skip: SKIP }, async () => {
  const w = await world()
  const mark = gw.requests.length
  const turn = await call('POST', '/api/chat', EDITOR, undefined, { form: chatForm({ prompt: 'qual o total?', model: MODEL, enabledTools: [], sessionId: w.s }) })
  assert.equal(turn.status, 200)
  const edit = await call('POST', `/api/decks/${w.deck}/tweak`, EDITOR, { instruction: 'troque o título', baseRevision: 1, preview: true })
  assert.equal(edit.status, 200, edit.text.slice(0, 200))
  const seen = gw.requests.slice(mark).filter((r) => r.authorization)
  assert.ok(seen.length >= 2, `the gateway saw ${seen.length} authenticated calls`)
  for (const r of seen) assert.equal(r.authorization, `Bearer ${tokenOf(EDITOR)}`, `${r.method} ${r.path}`)
  assert.ok(!seen.some((r) => r.authorization === `Bearer ${tokenOf(OWNER)}`), 'the owner’s token never travels')
})

// ---- the session payload, sourceRank, kept apart from shareRank -------------------------------------------------------------

test('GET /api/sessions/:id carries { share } for a recipient (her role and the owner) and for the owner (her live share and its people); a stranger gets 404', { skip: SKIP }, async () => {
  const w = await world()
  for (const [email, role] of [[VIEWER, 'view'], [EDITOR, 'edit'], [MANAGER, 'manage']]) {
    const r = await call('GET', `/api/sessions/${w.s}`, email)
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.share, { mode: 'live', myRole: role, owner: OWNER }, email)
  }
  const mine = await call('GET', `/api/sessions/${w.s}`, OWNER)
  assert.deepEqual(mine.body.share, { mode: 'live', myRole: 'owner', recipients: 3 })
  const plain = await world({ live: false })
  assert.equal((await call('GET', `/api/sessions/${plain.s}`, OWNER)).body.share ?? null, null)
  assert.equal((await call('GET', `/api/sessions/${w.s}`, STRANGER)).status, 404)
})

test('sourceRank: the highest live rank over the source (4 for the chat’s creator), for a chat and for an artifact; shareRank stays the share’s', { skip: SKIP }, async () => {
  const { sourceRank } = await import('../../server/sourceAccess.ts')
  const { shareRank } = await import('../../server/shareAccess.ts')
  const w = await world()
  const ranks = async (target) => Object.fromEntries(await Promise.all(IDENTITIES.map(async ([n, e]) => [n, await sourceRank(e, tokenOf(e), target)])))
  assert.deepEqual(await ranks({ sessionId: w.s }), { view: 1, edit: 2, manage: 3, owner: 4, stranger: 0 })
  assert.deepEqual(await ranks({ artifact: { kind: 'deck', id: w.deck } }), { view: 1, edit: 2, manage: 3, owner: 4, stranger: 0 }, 'a chat share covers its artifacts')
  // an artifact-only share: that deck, not its siblings, not the chat
  const one = String((await q(`INSERT INTO chat_decks (session_id, user_email, title) VALUES ($1, $2, 'irmão') RETURNING id`, [w.s, OWNER]))[0].id)
  const sh = String((await q(`INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at) VALUES ($1, 'live', 'artifact', $2, 'deck', $3, 't', $4, now() + interval '1 day') RETURNING id`, [shareToken(), w.s, w.deck, OWNER]))[0].id)
  await q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, 'edit', $3), ($1, 'user', $4, 'view', $3)`, [sh, ART_EDITOR, OWNER, ART_VIEWER])
  assert.equal(await sourceRank(ART_EDITOR, tokenOf(ART_EDITOR), { artifact: { kind: 'deck', id: w.deck } }), 2)
  assert.equal(await sourceRank(ART_VIEWER, tokenOf(ART_VIEWER), { artifact: { kind: 'deck', id: w.deck } }), 1)
  assert.equal(await sourceRank(ART_EDITOR, tokenOf(ART_EDITOR), { artifact: { kind: 'deck', id: one } }), 0, 'a sibling')
  assert.equal(await sourceRank(ART_EDITOR, tokenOf(ART_EDITOR), { sessionId: w.s }), 0, 'not the chat')
  // malformed targets rank 0 without a query
  for (const bad of [{}, { sessionId: 'abc' }, { artifact: { kind: 'sheet', id: '1' } }, { artifact: { kind: 'deck', id: 'x' } }, null]) assert.equal(await sourceRank(OWNER, tokenOf(OWNER), bad), 0, JSON.stringify(bad))
  // shareRank answers for a SHARE token (the owner of the share is its creator): given a chat id it is 0
  const t = (await q(`SELECT token FROM shares WHERE id = $1`, [w.sh]))[0].token
  assert.equal(await shareRank(EDITOR, tokenOf(EDITOR), { token: t }), 2)
  assert.equal(await shareRank(EDITOR, tokenOf(EDITOR), { token: w.s }), 0, 'a chat id is not a share token')
  // a revoked share, an expired one and a mode switched off rank 0
  await q(`UPDATE shares SET revoked_at = now() WHERE id = $1`, [w.sh])
  assert.deepEqual(await ranks({ sessionId: w.s }), { view: 0, edit: 0, manage: 0, owner: 4, stranger: 0 })
})

// ---- artifacts without the chat row ---------------------------------------------------------------------------------------

test('an artifact-only recipient reads and edits that deck without reading the chat; its sibling and the chat are 404; a viewer cannot save', { skip: SKIP }, async () => {
  const w = await world({ live: false })
  const sib = String((await q(`INSERT INTO chat_decks (session_id, user_email, title, slides, meta) VALUES ($1, $2, 'irmão', '[]'::jsonb, '{"format":"html"}') RETURNING id`, [w.s, OWNER]))[0].id)
  const sh = String((await q(`INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at) VALUES ($1, 'live', 'artifact', $2, 'deck', $3, 't', $4, now() + interval '1 day') RETURNING id`, [shareToken(), w.s, w.deck, OWNER]))[0].id)
  await q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, 'edit', $3), ($1, 'user', $4, 'view', $3)`, [sh, ART_EDITOR, OWNER, ART_VIEWER])
  const got = await call('GET', `/api/decks/${w.deck}`, ART_EDITOR)
  assert.equal(got.status, 200)
  assert.equal(got.body.deck.read_only, false)
  assert.equal(got.body.deck.sessionId ?? null, null, 'the chat is not hers: no session id leaks')
  assert.equal((await call('GET', `/api/decks/${sib}`, ART_EDITOR)).status, 404)
  assert.equal((await call('GET', `/api/sessions/${w.s}`, ART_EDITOR)).status, 404)
  assert.equal((await call('GET', `/api/sessions/${w.s}/messages`, ART_EDITOR)).body.messages.length, 0)
  const ro = await call('GET', `/api/decks/${w.deck}`, ART_VIEWER)
  assert.equal(ro.body.deck.read_only, true)
  const denied = await call('PATCH', `/api/decks/${w.deck}`, ART_VIEWER, deckBody(w))
  assert.deepEqual([denied.status, denied.body.error], [403, 'artifact_read_only'])
  const saved = await call('PATCH', `/api/decks/${w.deck}`, ART_EDITOR, deckBody(w))
  assert.equal(saved.status, 200, saved.text.slice(0, 200))
  const row = (await q(`SELECT updated_by, revision, user_email FROM chat_decks WHERE id = $1`, [w.deck]))[0]
  assert.deepEqual({ by: row.updated_by, rev: Number(row.revision), owner: row.user_email }, { by: ART_EDITOR, rev: 2, owner: OWNER })
  // the owner reads what the editor saved, and edits it (it is her chat)
  const mine = await call('GET', `/api/decks/${w.deck}`, OWNER)
  assert.equal(mine.body.deck.title, 'Deck novo')
  assert.equal(mine.body.deck.read_only, false)
})

test('an artifact an editor created in the owner’s chat belongs to the chat: the owner reads, edits and deletes it; the editor cannot delete it', { skip: SKIP }, async () => {
  const w = await world()
  const theirs = String((await q(`INSERT INTO chat_decks (session_id, user_email, title, slides, meta) VALUES ($1, $2, 'do editor', $3::jsonb, '{"format":"html"}') RETURNING id`, [w.s, EDITOR, JSON.stringify(['<section>x</section>'])]))[0].id)
  assert.equal((await call('GET', `/api/decks/${theirs}`, OWNER)).body.deck.read_only, false)
  assert.equal((await call('PATCH', `/api/decks/${theirs}`, OWNER, { title: 'revisto', slides: ['<section>y</section>'], baseRevision: 1 })).status, 200)
  assert.equal((await call('DELETE', `/api/artifacts/deck/${theirs}`, EDITOR)).status, 403)
  assert.equal((await call('DELETE', `/api/artifacts/deck/${theirs}`, OWNER)).status, 204)
})

test('a save without a base revision is 428 revision_required once the artifact is live-shared; with a base (or on an unshared artifact) it saves', { skip: SKIP }, async () => {
  const w = await world()
  for (const [p, body] of [[`/api/decks/${w.deck}`, { title: 't', slides: ['<section>z</section>'] }], [`/api/documents/${w.doc}`, { title: 't', markdown: '# z' }]]) {
    for (const email of [EDITOR, OWNER]) {
      const r = await call('PATCH', p, email, body)
      assert.deepEqual([r.status, r.body.error], [428, 'revision_required'], `${email} ${p}`)
    }
    assert.equal((await call('PATCH', p, EDITOR, { ...body, baseRevision: 1 })).status, 200, p)
    assert.equal((await call('PATCH', p, EDITOR, { ...body, baseRevision: 1 })).status, 409, 'the stale base conflicts (SH4)')
  }
  const plain = await world({ live: false })
  assert.equal((await call('PATCH', `/api/decks/${plain.deck}`, OWNER, { title: 't', slides: ['<section>z</section>'] })).status, 200, 'unshared: an old tab still saves')
})

// ---- settings, delete, compare with a project ---------------------------------------------------------------------------------

test('PATCH /api/sessions/:id: a manager changes the settings, an editor does not; the title lands; a stranger changed nothing', { skip: SKIP }, async () => {
  const w = await world()
  assert.equal((await call('PATCH', `/api/sessions/${w.s}`, EDITOR, { title: 'editor' })).status, 403)
  assert.equal((await call('PATCH', `/api/sessions/${w.s}`, STRANGER, { title: 'stranger' })).status, 404)
  assert.equal((await q(`SELECT title FROM chat_sessions WHERE id = $1`, [w.s]))[0].title, 'Vendas')
  assert.equal((await call('PATCH', `/api/sessions/${w.s}`, MANAGER, { title: 'gerente' })).status, 200)
  assert.equal((await q(`SELECT title FROM chat_sessions WHERE id = $1`, [w.s]))[0].title, 'gerente')
})

test('DELETE /api/sessions/:id: only the owner; a manager and an editor are 403 not_owner and the chat stays', { skip: SKIP }, async () => {
  const w = await world()
  for (const email of [VIEWER, EDITOR, MANAGER]) {
    const r = await call('DELETE', `/api/sessions/${w.s}`, email)
    assert.deepEqual([r.status, r.body.error], [403, 'not_owner'], email)
  }
  assert.equal((await call('DELETE', `/api/sessions/${w.s}`, STRANGER)).status, 404)
  assert.equal((await q(`SELECT 1 FROM chat_sessions WHERE id = $1`, [w.s])).length, 1)
  assert.equal((await call('DELETE', `/api/sessions/${w.s}`, OWNER)).status, 200)
  assert.equal((await q(`SELECT 1 FROM shares WHERE id = $1`, [w.sh])).length, 0, 'the share goes with the chat')
})

// ---- F2: attach ---------------------------------------------------------------------------------------------------------------

test('F2: attaching a chat to a project is 409 live_shared while a valid live share exists; revoke it and the attach works; a snapshot share does not block it', { skip: SKIP }, async () => {
  const p = String((await q(`INSERT INTO projects (name, created_by) VALUES ('P', $1) RETURNING id`, [OWNER]))[0].id)
  const w = await world()
  const attach = (id) => call('POST', `/api/projects/${p}/sessions`, OWNER, { sessionId: id, acknowledge: true })
  const r = await attach(w.s)
  assert.deepEqual([r.status, r.body.error], [409, 'live_shared'])
  assert.equal((await q(`SELECT project_id FROM chat_sessions WHERE id = $1`, [w.s]))[0].project_id, null)
  // an expired share is not valid: nothing to revoke first
  await q(`UPDATE shares SET expires_at = now() - interval '1 minute' WHERE id = $1`, [w.sh])
  assert.equal((await attach(w.s)).status, 200)
  const snap = await world({ live: false })
  const sn = String((await q(`INSERT INTO shares (token, mode, kind, session_id, title, created_by, expires_at, snapshot) VALUES ($1, 'snapshot', 'chat', $2, 't', $3, now() + interval '1 day', '{"v":1,"messages":[],"artifacts":[],"images":[]}'::jsonb) RETURNING id`, [shareToken(), snap.s, OWNER]))[0].id)
  assert.ok(sn)
  assert.equal((await attach(snap.s)).status, 200, 'a snapshot is a copy: it does not block the move')
  // the editor never attaches the owner's chat (and learns nothing of it)
  const w2 = await world()
  assert.equal((await call('POST', `/api/projects/${p}/sessions`, EDITOR, { sessionId: w2.s })).status, 404)
})

// ---- the polling read stays cheap and exact -------------------------------------------------------------------------------------

test('a recipient sees the owner’s new turn on the next read (the 3-second poll): messages and the busy marker', { skip: SKIP }, async () => {
  const w = await world()
  const before = (await call('GET', `/api/sessions/${w.s}/messages`, VIEWER)).body.messages.length
  await call('POST', '/api/chat', OWNER, undefined, { form: chatForm({ prompt: 'mais uma', model: MODEL, enabledTools: [], sessionId: w.s }) })
  const after = await call('GET', `/api/sessions/${w.s}/messages`, VIEWER)
  assert.equal(after.body.messages.length, before + 2)
  const s = await call('GET', `/api/sessions/${w.s}`, VIEWER)
  assert.equal(s.body.busy, null)
})
