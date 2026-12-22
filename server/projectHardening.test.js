// SH1 (D84 = A): project hardening, proven through the HTTP routes and the db layer on a scratch database as the NON-OWNER app role.
//
//   AC1  tool payloads (args, result) are returned only for the tool calls of turns the caller sent (chat_messages.sent_by);
//        `sharedToolPayloads: all` shows them; a legacy NULL author belongs to the chat's creator; a personal chat is unchanged
//   AC2  the Genie conversation is per (session, space, user): B never reads or continues A's; a legacy NULL row is the creator's
//   AC3  project.* audit rows (member add / role / remove, chat attach / detach): target project:<id>, no e-mail anywhere, and
//        nothing is written for a refused or failed call
//   AC4  member principals are validated through SCIM with the CALLER's token: unknown → 400 invalid_recipient; SCIM down →
//        503 scim_unavailable (fail closed, Retry-After); the caller's token may not filter SCIM → accepted, `unverified: true`
//   AC5  GET /api/shares/preview lists the data sources of the caller's OWN chat (another user's chat: 404), never payloads;
//        moving a chat that holds OBO data into a project needs `acknowledge: true` (409 acknowledgment_required otherwise)
//   AC6  app_settings['sharing'].projects = 'off': adding a member and moving a chat in are refused (403 sharing_disabled);
//        members already there keep their access; the admin PUT validates the policy and audits it
//
// Scratch database on the local test server; no Postgres with pgvector → skipped.
//
//   node --test server/projectHardening.test.js
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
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
const ADMIN = `sh1-admin-${stamp}@test.invalid` // APP_OWNER_EMAIL
const A = `sh1-a-${stamp}@test.invalid` // owns the project and the chats
const B = `sh1-b-${stamp}@test.invalid` // a member
const C = `sh1-c-${stamp}@test.invalid` // outsider
const D = `sh1-d-${stamp}@test.invalid` // someone added later
env.APP_OWNER_EMAIL = ADMIN

function opts(database, user = SUPERUSER) {
  return { host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 }
}

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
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
  const name = `sh1_db_${stamp}_${createdDbs.length + 1}`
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

// ---- a fake workspace: SCIM /Me, /Users and /Groups ----------------------------------
const scim = { mode: 'normal', users: new Set(), groups: new Set(), calls: [], server: null }
async function startScim() {
  scim.server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    scim.calls.push({ path: url.pathname, auth: req.headers.authorization || null, filter: url.searchParams.get('filter') })
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/api/2.0/preview/scim/v2/Me') return res.end(JSON.stringify({ id: 'x', userName: 'x@test.invalid', groups: [] }))
    const isUsers = url.pathname === '/api/2.0/preview/scim/v2/Users'
    const isGroups = url.pathname === '/api/2.0/preview/scim/v2/Groups'
    if (!isUsers && !isGroups) {
      res.statusCode = 404
      return res.end('{}')
    }
    if (scim.mode === 'forbid') {
      res.statusCode = 403
      return res.end('{"detail":"forbidden"}')
    }
    if (scim.mode === 'down') {
      res.statusCode = 500
      return res.end('{}')
    }
    const m = /^(userName|displayName) eq "(.*)"$/.exec(url.searchParams.get('filter') || '')
    const name = m ? m[2] : ''
    const known = isUsers ? scim.users.has(name) : scim.groups.has(name)
    const resources = known ? [isUsers ? { userName: name } : { displayName: name }] : []
    res.end(JSON.stringify({ totalResults: resources.length, Resources: resources }))
  })
  await new Promise((r) => scim.server.listen(0, '127.0.0.1', r))
  env.DATABRICKS_HOST = `http://127.0.0.1:${scim.server.address().port}`
}

let DB, raw, appc, server, base, db
const fx = {}

if (!SKIP) {
  await startScim()
  DB = await scratch()
  raw = new pg.Client(opts(DB))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  appc = new pg.Client(opts(DB, APP_ROLE))
  await appc.connect()
  await appc.query(`SET search_path TO ai_prism, public`)
  env.PGDATABASE = DB
  env.PGUSER = APP_ROLE
}
db = { ...(await import('./db/genieSeed.ts')), ...(await import('./db/messages.ts')) }
const { app } = await import('./index.ts')
if (!SKIP) {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve)
  })
  base = `http://127.0.0.1:${server.address().port}`
}

after(async () => {
  if (server) {
    await new Promise((r) => {
      server.close(r)
      server.closeAllConnections()
    })
  }
  await new Promise((r) => (scim.server ? scim.server.close(r) : r()))
  await appc?.end().catch(() => {})
  await raw?.end().catch(() => {})
  if (SKIP) return
  for (const name of createdDbs) {
    await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]).catch(() => {})
    await superuser(`DROP DATABASE IF EXISTS ${name}`).catch(() => {})
  }
})

const q = async (sql, params = []) => (await raw.query(sql, params)).rows
async function call(method, p, email, body, headers = {}) {
  const init = { method, headers: { 'x-forwarded-email': email, ...headers } }
  if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers['content-type'] = 'application/json'
  }
  const res = await fetch(`${base}${p}`, init)
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, body: json, text, headers: res.headers }
}

/** A message authored by `author` (the BEFORE INSERT trigger stamps sent_by from the transaction identity; null = a legacy row). */
async function addMessage(sessionId, role, content, author, { sources = null } = {}) {
  await raw.query('BEGIN')
  try {
    await raw.query(`SELECT set_config('app.user_email', $1, true)`, [author ?? ''])
    const r = await raw.query(`INSERT INTO chat_messages (session_id, role, content, sources) VALUES ($1, $2, $3, $4) RETURNING id`, [
      sessionId,
      role,
      content,
      sources ? JSON.stringify(sources) : null,
    ])
    await raw.query(`UPDATE chat_messages SET variant_group = id WHERE id = $1`, [r.rows[0].id])
    await raw.query('COMMIT')
    return String(r.rows[0].id)
  } catch (e) {
    await raw.query('ROLLBACK')
    throw e
  }
}
const addTool = (messageId, name, args, result) =>
  q(`INSERT INTO chat_tool_calls (message_id, seq, call_id, tool_name, arguments, result, status) VALUES ($1, 0, 'c1', $2, $3::jsonb, $4, 'ok')`, [messageId, name, JSON.stringify(args), result])

const CANARY_A = 'CANARY-RESULT-OF-A'
const CANARY_B = 'CANARY-RESULT-OF-B'
const CANARY_L = 'CANARY-RESULT-LEGACY'

async function setup() {
  scim.users = new Set([A, B, C, D])
  scim.groups = new Set(['data team'])
  const p = await call('POST', '/api/projects', A, { name: `sh1-${stamp}` })
  assert.equal(p.status, 201)
  fx.p = p.body.project.id
  assert.equal((await call('POST', `/api/projects/${fx.p}/members`, A, { kind: 'user', principal: B, role: 'view' })).status, 201)
  fx.shared = String((await q(`INSERT INTO chat_sessions (user_email, title, model, project_id) VALUES ($1, 'shared', 'm', $2) RETURNING id`, [A, fx.p]))[0].id)
  fx.personal = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'personal', 'm') RETURNING id`, [A]))[0].id)
  // the shared chat: a turn of A, a turn of B and a legacy row with no author
  fx.mA = await addMessage(fx.shared, 'assistant', 'resposta de A', A)
  await addTool(fx.mA, 'genie__sp1', { question: 'QUESTION-A' }, CANARY_A)
  fx.mB = await addMessage(fx.shared, 'assistant', 'resposta de B', B)
  await addTool(fx.mB, 'genie__sp1', { question: 'QUESTION-B' }, CANARY_B)
  fx.mL = await addMessage(fx.shared, 'assistant', 'resposta antiga', null)
  await addTool(fx.mL, 'genie__sp1', { question: 'QUESTION-L' }, CANARY_L)
  // the personal chat: A's own payload stays visible to A
  fx.mP = await addMessage(fx.personal, 'assistant', 'minha resposta', A)
  await addTool(fx.mP, 'genie__sp1', { question: 'QUESTION-P' }, CANARY_A)
}
if (!SKIP) await setup()

const toolOf = (body, messageId) => body.messages.find((m) => m.id === messageId)?.tool_calls?.[0]
const admin = (body) => call('PUT', '/api/admin/settings', ADMIN, body)

// ---- AC1 -----------------------------------------------------------------------

test('AC1: each member gets the payload (args, result) of the turns he sent and nothing of the others\' (author-only)', { skip: SKIP }, async () => {
  const asB = await call('GET', `/api/sessions/${fx.shared}/messages`, B)
  assert.equal(asB.status, 200)
  assert.equal(toolOf(asB.body, fx.mB).result, CANARY_B, 'his own')
  assert.deepEqual(toolOf(asB.body, fx.mB).args, { question: 'QUESTION-B' })
  for (const m of [fx.mA, fx.mL]) {
    const t = toolOf(asB.body, m)
    assert.ok(t, 'the tool call itself (name, status) is still listed')
    assert.equal(t.name, 'genie__sp1')
    assert.equal(t.status, 'ok')
    assert.equal(t.result ?? null, null)
    assert.equal(t.args ?? null, null)
    assert.equal(t.payloadHidden, true)
  }
  for (const canary of [CANARY_A, CANARY_L, 'QUESTION-A', 'QUESTION-L']) assert.ok(!asB.text.includes(canary), `${canary} never reaches B`)

  const asA = await call('GET', `/api/sessions/${fx.shared}/messages`, A)
  assert.equal(toolOf(asA.body, fx.mA).result, CANARY_A, 'his own')
  assert.equal(toolOf(asA.body, fx.mL).result, CANARY_L, 'a legacy row (no author) is the chat creator\'s')
  assert.ok(!asA.text.includes(CANARY_B), 'B\'s payload does not reach A either')
  assert.equal(toolOf(asA.body, fx.mB).payloadHidden, true)
})

test('AC1: the history the model replays (db.listMessages) is the same viewer-scoped thread', { skip: SKIP }, async () => {
  const msgs = await db.listMessages(B, 'tok', fx.shared)
  const text = JSON.stringify(msgs)
  assert.ok(!text.includes(CANARY_A) && !text.includes(CANARY_L))
  assert.ok(text.includes(CANARY_B))
})

test('AC1: a personal chat is unchanged: the owner reads every payload', { skip: SKIP }, async () => {
  const r = await call('GET', `/api/sessions/${fx.personal}/messages`, A)
  assert.equal(toolOf(r.body, fx.mP).result, CANARY_A)
  assert.equal(toolOf(r.body, fx.mP).payloadHidden ?? false, false)
})

test('AC1+AC6: sharedToolPayloads = all shows every payload to every member; back to author_only hides again', { skip: SKIP }, async () => {
  assert.equal((await admin({ sharing: { sharedToolPayloads: 'all' } })).status, 200)
  try {
    const asB = await call('GET', `/api/sessions/${fx.shared}/messages`, B)
    assert.equal(toolOf(asB.body, fx.mA).result, CANARY_A)
    assert.equal(toolOf(asB.body, fx.mB).result, CANARY_B)
  } finally {
    assert.equal((await admin({ sharing: { sharedToolPayloads: 'author_only' } })).status, 200)
  }
  const again = await call('GET', `/api/sessions/${fx.shared}/messages`, B)
  assert.equal(toolOf(again.body, fx.mA).result ?? null, null)
})

// ---- AC2 -----------------------------------------------------------------------

test('AC2: the Genie conversation is per (session, space, user): B neither reads nor continues A\'s', { skip: SKIP }, async () => {
  const sp = `space-${stamp}`
  await db.setGenieConversationId(A, 'tok', fx.shared, sp, 'conv-A')
  assert.equal(await db.getGenieConversationId(A, 'tok', fx.shared, sp), 'conv-A')
  assert.equal(await db.getGenieConversationId(B, 'tok', fx.shared, sp), null, 'B starts his own')
  await db.setGenieConversationId(B, 'tok', fx.shared, sp, 'conv-B')
  assert.equal(await db.getGenieConversationId(B, 'tok', fx.shared, sp), 'conv-B')
  assert.equal(await db.getGenieConversationId(A, 'tok', fx.shared, sp), 'conv-A', 'A\'s is untouched')
  const rows = await q(`SELECT user_email, conversation_id FROM chat_genie_conversations WHERE session_id = $1 AND space_id = $2 ORDER BY conversation_id`, [fx.shared, sp])
  assert.deepEqual(rows, [
    { user_email: A, conversation_id: 'conv-A' },
    { user_email: B, conversation_id: 'conv-B' },
  ])
  // the same user continuing: an update, not a second row
  await db.setGenieConversationId(B, 'tok', fx.shared, sp, 'conv-B2')
  assert.equal((await q(`SELECT count(*)::int n FROM chat_genie_conversations WHERE session_id = $1 AND space_id = $2`, [fx.shared, sp]))[0].n, 2)
})

test('AC2: a legacy row (no user) is the chat creator\'s: he reads it and his next write stamps it; a member does not see it', { skip: SKIP }, async () => {
  const sp = `legacy-${stamp}`
  await q(`INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id) VALUES ($1, $2, 'legacy-conv')`, [fx.shared, sp])
  assert.equal(await db.getGenieConversationId(B, 'tok', fx.shared, sp), null)
  assert.equal(await db.getGenieConversationId(A, 'tok', fx.shared, sp), 'legacy-conv')
  await db.setGenieConversationId(A, 'tok', fx.shared, sp, 'legacy-conv-2')
  assert.deepEqual(await q(`SELECT user_email, conversation_id FROM chat_genie_conversations WHERE session_id = $1 AND space_id = $2`, [fx.shared, sp]), [{ user_email: A, conversation_id: 'legacy-conv-2' }])
})

test('AC2: a non-member neither reads nor writes a Genie conversation of the chat', { skip: SKIP }, async () => {
  const sp = `idor-${stamp}`
  await db.setGenieConversationId(A, 'tok', fx.shared, sp, 'conv-A')
  assert.equal(await db.getGenieConversationId(C, 'tok', fx.shared, sp), null)
  await db.setGenieConversationId(C, 'tok', fx.shared, sp, 'conv-C')
  assert.deepEqual(await q(`SELECT user_email FROM chat_genie_conversations WHERE session_id = $1 AND space_id = $2`, [fx.shared, sp]), [{ user_email: A }])
  // a personal chat: nobody else
  await db.setGenieConversationId(A, 'tok', fx.personal, sp, 'p-A')
  assert.equal(await db.getGenieConversationId(B, 'tok', fx.personal, sp), null)
})

// ---- AC3 + AC4 -----------------------------------------------------------------------

const audits = (action) => q(`SELECT actor_hash, action, target, details FROM admin_audit WHERE action = $1 AND target = $2 ORDER BY id`, [action, `project:${fx.p}`])

test('AC4: a member is validated through SCIM with the caller\'s token; the audit row names the project, not the person', { skip: SKIP }, async () => {
  scim.calls.length = 0
  const r = await call('POST', `/api/projects/${fx.p}/members`, A, { kind: 'user', principal: D, role: 'view' })
  assert.equal(r.status, 201)
  assert.equal(r.body.member.principal, D)
  assert.ok(!r.body.unverified, 'verified by SCIM')
  const hit = scim.calls.find((c) => c.path.endsWith('/Users'))
  assert.ok(hit, 'SCIM Users was asked')
  assert.equal(hit.filter, `userName eq "${D}"`)
  assert.equal(hit.auth, 'Bearer local-dev-token', 'the CALLER\'s token')
  const rows = await audits('project.member_add')
  assert.ok(rows.length >= 2, 'B and D were added')
  const last = rows.at(-1)
  assert.ok(!JSON.stringify(last).includes(D) && !JSON.stringify(last).includes(A), 'no e-mail in the audit row')
  assert.equal(last.details.kind, 'user')
  assert.equal(last.details.role, 'view')
  assert.notEqual(last.actor_hash, A)
})

test('AC4: an unknown user or group is 400 invalid_recipient and writes nothing; a known group is added', { skip: SKIP }, async () => {
  const n = (await audits('project.member_add')).length
  const ghost = await call('POST', `/api/projects/${fx.p}/members`, A, { kind: 'user', principal: `ghost-${stamp}@test.invalid`, role: 'view' })
  assert.equal(ghost.status, 400)
  assert.equal(ghost.body.error, 'invalid_recipient')
  const g = await call('POST', `/api/projects/${fx.p}/members`, A, { kind: 'group', principal: 'no such group', role: 'view' })
  assert.equal(g.body.error, 'invalid_recipient')
  assert.equal((await audits('project.member_add')).length, n)
  const ok = await call('POST', `/api/projects/${fx.p}/members`, A, { kind: 'group', principal: 'Data Team', role: 'view' })
  assert.equal(ok.status, 201)
  assert.equal(ok.body.member.principal, 'data team')
})

test('AC4: a non-member gets 404 (not invalid_recipient) and SCIM is not asked', { skip: SKIP }, async () => {
  scim.calls.length = 0
  const r = await call('POST', `/api/projects/${fx.p}/members`, C, { kind: 'user', principal: `ghost-${stamp}@test.invalid`, role: 'view' })
  assert.equal(r.status, 404)
  assert.equal(scim.calls.filter((c) => c.path.endsWith('/Users')).length, 0)
})

test('AC4: SCIM down fails closed: 503 scim_unavailable with Retry-After, nothing added, nothing audited', { skip: SKIP }, async () => {
  scim.mode = 'down'
  try {
    const n = (await audits('project.member_add')).length
    const r = await call('POST', `/api/projects/${fx.p}/members`, A, { kind: 'user', principal: C, role: 'view' })
    assert.equal(r.status, 503)
    assert.equal(r.body.error, 'scim_unavailable')
    assert.ok(Number(r.headers.get('retry-after')) > 0)
    assert.equal((await q(`SELECT count(*)::int n FROM project_members WHERE project_id = $1 AND principal = $2`, [fx.p, C]))[0].n, 0)
    assert.equal((await audits('project.member_add')).length, n)
  } finally {
    scim.mode = 'normal'
  }
})

test('AC4: a token that may not filter SCIM (403): the member is accepted and marked unverified', { skip: SKIP }, async () => {
  scim.mode = 'forbid'
  try {
    const r = await call('POST', `/api/projects/${fx.p}/members`, A, { kind: 'user', principal: C, role: 'view' })
    assert.equal(r.status, 201)
    assert.equal(r.body.unverified, true)
    // a syntactically invalid principal is still refused
    const bad = await call('POST', `/api/projects/${fx.p}/members`, A, { kind: 'user', principal: 'not-an-email', role: 'view' })
    assert.equal(bad.status, 400)
  } finally {
    scim.mode = 'normal'
    await q(`DELETE FROM project_members WHERE project_id = $1 AND principal = $2`, [fx.p, C])
  }
})

test('AC3: role change, removal, attach and detach are audited with the project as target', { skip: SKIP }, async () => {
  const role = await call('PATCH', `/api/projects/${fx.p}/members/user/${encodeURIComponent(D)}`, A, { role: 'manage' })
  assert.equal(role.status, 200)
  const r1 = (await audits('project.member_role')).at(-1)
  assert.equal(r1.details.role, 'manage')
  assert.ok(!JSON.stringify(r1).includes(D))
  const rm = await call('DELETE', `/api/projects/${fx.p}/members/user/${encodeURIComponent(D)}`, A)
  assert.equal(rm.status, 200)
  assert.equal((await audits('project.member_remove')).length, 1)

  // attach (a chat with no governed data needs no acknowledgment) and detach
  const chat = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'plain', 'm') RETURNING id`, [A]))[0].id)
  assert.equal((await call('POST', `/api/projects/${fx.p}/sessions`, A, { sessionId: chat })).status, 200)
  const at = (await audits('project.session_attach')).at(-1)
  assert.equal(at.details.sessionId, undefined, 'the chat id is not part of the row')
  assert.equal((await call('DELETE', `/api/projects/${fx.p}/sessions/${chat}`, A)).status, 200)
  assert.equal((await audits('project.session_detach')).length, 1)
})

test('AC3: a refused call writes no audit row (a viewer cannot add; a removal of a missing member)', { skip: SKIP }, async () => {
  const before = (await q(`SELECT count(*)::int n FROM admin_audit WHERE action LIKE 'project.%'`))[0].n
  assert.equal((await call('POST', `/api/projects/${fx.p}/members`, B, { kind: 'user', principal: D, role: 'view' })).status, 403)
  assert.equal((await call('DELETE', `/api/projects/${fx.p}/members/user/${encodeURIComponent(`nobody-${stamp}@test.invalid`)}`, A)).status, 404)
  assert.equal((await q(`SELECT count(*)::int n FROM admin_audit WHERE action LIKE 'project.%'`))[0].n, before)
})

// ---- AC5 -----------------------------------------------------------------------

async function chatWithSources(owner, sources, tool) {
  const s = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'with data', 'm') RETURNING id`, [owner]))[0].id)
  const m = await addMessage(s, 'assistant', 'dados', owner, { sources })
  if (tool) await addTool(m, tool, { question: 'SEGREDO-ARG' }, 'SEGREDO-RESULT')
  return s
}
const SRC_TABLE = [{ id: 'S1', n: 1, kind: 'uc-table', title: 'vendas', fullName: 'main.sales.vendas', rows: 10, toolCallId: 't' }]
const SRC_WEB = [{ id: 'S1', n: 1, kind: 'web', title: 'example.com', url: 'https://example.com', toolCallId: 't' }]

test('AC5: GET /api/shares/preview lists the sources of the caller\'s own chat, without any payload', { skip: SKIP }, async () => {
  const s = await chatWithSources(A, SRC_TABLE, 'genie__sp1')
  const r = await call('GET', `/api/shares/preview?sessionId=${s}`, A)
  assert.equal(r.status, 200)
  assert.equal(r.body.requiresAcknowledgment, true)
  assert.equal(r.body.sharedToolPayloads, 'author_only', 'the wording of the dialog depends on the admin policy')
  assert.equal(r.body.dataSources[0].kind, 'uc-table')
  assert.equal(r.body.dataSources[0].label, 'main.sales.vendas')
  assert.equal(r.body.dataSources[0].obo, true)
  assert.ok(!r.text.includes('SEGREDO'))
  const web = await call('GET', `/api/shares/preview?sessionId=${await chatWithSources(A, SRC_WEB)}`, A)
  assert.equal(web.body.requiresAcknowledgment, false)
  const none = await call('GET', `/api/shares/preview?sessionId=${fx.mP ? fx.personal : ''}`, A)
  assert.equal(none.status, 200)
})

test('AC5: preview IDOR: another user\'s chat (personal or in a project he is not in) is 404; a bad id is 400; no session is 400', { skip: SKIP }, async () => {
  const s = await chatWithSources(A, SRC_TABLE)
  assert.equal((await call('GET', `/api/shares/preview?sessionId=${s}`, C)).status, 404)
  assert.equal((await call('GET', `/api/shares/preview?sessionId=${s}`, B)).status, 404, 'a project member is not the owner of a PERSONAL chat')
  assert.equal((await call('GET', `/api/shares/preview?sessionId=${fx.shared}`, C)).status, 404)
  assert.equal((await call('GET', `/api/shares/preview?sessionId=${fx.shared}`, ADMIN)).status, 404, 'no implicit admin access')
  assert.equal((await call('GET', `/api/shares/preview?sessionId=abc`, A)).status, 400)
  assert.equal((await call('GET', `/api/shares/preview`, A)).status, 400)
  assert.equal((await call('GET', `/api/shares/preview?sessionId=99999999`, A)).status, 404)
})

test('AC5: moving a chat that holds OBO data needs the acknowledgment; one without does not', { skip: SKIP }, async () => {
  const s = await chatWithSources(A, SRC_TABLE)
  const no = await call('POST', `/api/projects/${fx.p}/sessions`, A, { sessionId: s })
  assert.equal(no.status, 409)
  assert.equal(no.body.error, 'acknowledgment_required')
  assert.equal(no.body.dataSources[0].label, 'main.sales.vendas')
  assert.equal((await q(`SELECT project_id FROM chat_sessions WHERE id = $1`, [s]))[0].project_id, null, 'not moved')
  const falsy = await call('POST', `/api/projects/${fx.p}/sessions`, A, { sessionId: s, acknowledge: 'true' })
  assert.equal(falsy.status, 409, 'only the boolean true counts')
  const yes = await call('POST', `/api/projects/${fx.p}/sessions`, A, { sessionId: s, acknowledge: true })
  assert.equal(yes.status, 200)
  assert.equal(String((await q(`SELECT project_id FROM chat_sessions WHERE id = $1`, [s]))[0].project_id), String(fx.p))
  const web = await chatWithSources(A, SRC_WEB)
  assert.equal((await call('POST', `/api/projects/${fx.p}/sessions`, A, { sessionId: web })).status, 200)
  // the preview of a chat already in a project: not the caller's personal chat any more
  assert.equal((await call('POST', `/api/projects/${fx.p}/sessions`, B, { sessionId: s })).status, 404)
})

// ---- AC6 -----------------------------------------------------------------------

test('AC6: the admin policy is validated, merged and audited; GET returns the normalized object', { skip: SKIP }, async () => {
  const got = await call('GET', '/api/admin/settings', ADMIN)
  assert.equal(got.body.sharing.projects, 'on')
  assert.equal(got.body.sharing.sharedToolPayloads, 'author_only')
  assert.equal((await admin({ sharing: { projects: 'maybe' } })).status, 400)
  assert.equal((await admin({ sharing: { nope: 'on' } })).status, 400)
  assert.equal((await call('PUT', '/api/admin/settings', A, { sharing: { projects: 'off' } })).status, 403, 'non-admin')
  const n = (await q(`SELECT count(*)::int n FROM admin_audit WHERE action = 'settings.update'`))[0].n
  const ok = await admin({ sharing: { maxExpiryDays: 30 } })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.sharing.maxExpiryDays, 30)
  assert.equal(ok.body.sharing.projects, 'on', 'other keys keep their value (merge)')
  assert.equal((await q(`SELECT count(*)::int n FROM admin_audit WHERE action = 'settings.update'`))[0].n, n + 1)
  await admin({ sharing: { maxExpiryDays: 90 } })
})

test('AC6: with projects = off, adding a member and moving a chat in are 403 sharing_disabled; existing members keep access', { skip: SKIP }, async () => {
  assert.equal((await admin({ sharing: { projects: 'off' } })).status, 200)
  try {
    const add = await call('POST', `/api/projects/${fx.p}/members`, A, { kind: 'user', principal: D, role: 'view' })
    assert.equal(add.status, 403)
    assert.equal(add.body.error, 'sharing_disabled')
    const chat = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'x', 'm') RETURNING id`, [A]))[0].id)
    const mv = await call('POST', `/api/projects/${fx.p}/sessions`, A, { sessionId: chat })
    assert.equal(mv.status, 403)
    assert.equal(mv.body.error, 'sharing_disabled')
    assert.equal((await call('GET', `/api/sessions/${fx.shared}/messages`, B)).status, 200, 'B is still a member')
    // creating a project and one's own work are not blocked
    assert.equal((await call('POST', '/api/projects', A, { name: `off-${stamp}` })).status, 201)
  } finally {
    assert.equal((await admin({ sharing: { projects: 'on' } })).status, 200)
  }
  assert.equal((await call('POST', `/api/projects/${fx.p}/members`, A, { kind: 'user', principal: D, role: 'view' })).status, 201)
})

test('C5: the disclosure counts every variant of an answer, not only the active one; a move then needs the acknowledgment', { skip: SKIP }, async () => {
  const s = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'regenerated', 'm') RETURNING id`, [A]))[0].id)
  // the active variant used only the web; the regenerated-away one read a governed table
  const keep = await addMessage(s, 'assistant', 'v2', A, { sources: SRC_WEB })
  const old = await addMessage(s, 'assistant', 'v1', A, { sources: SRC_TABLE })
  await q(`UPDATE chat_messages SET variant_group = $1, active = (id = $1) WHERE id IN ($1, $2)`, [keep, old])
  const r = await call('GET', `/api/shares/preview?sessionId=${s}`, A)
  assert.equal(r.body.requiresAcknowledgment, true)
  assert.ok(r.body.dataSources.some((d) => d.label === 'main.sales.vendas'))
  assert.equal((await call('POST', `/api/projects/${fx.p}/sessions`, A, { sessionId: s })).status, 409)
  // two variants of one slot with the same source count it ONCE
  const s2 = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'twice', 'm') RETURNING id`, [A]))[0].id)
  const a = await addMessage(s2, 'assistant', 'v1', A, { sources: SRC_TABLE })
  const b = await addMessage(s2, 'assistant', 'v2', A, { sources: SRC_TABLE })
  await q(`UPDATE chat_messages SET variant_group = $1, active = (id = $2) WHERE id IN ($1, $2)`, [a, b])
  const twice = await call('GET', `/api/shares/preview?sessionId=${s2}`, A)
  assert.equal(twice.body.dataSources.find((d) => d.kind === 'uc-table').count, 1)
})

test('C4: messages of a shared chat are marked `shared` (compaction withholds their payloads); a personal single-author chat is not', { skip: SKIP }, async () => {
  const shared = await db.listMessages(A, 'tok', fx.shared)
  assert.ok(shared.length > 0 && shared.every((m) => m.shared === true))
  const personal = await db.listMessages(A, 'tok', fx.personal)
  assert.ok(personal.length > 0 && personal.every((m) => m.shared === undefined))
})

// ---- round 2: a summary made while the chat was personal --------------------------------------------------------------------

const STALE = 'STALE-SUMMARY-CANARY'
const dividers = (body) => (body.messages || []).filter((m) => m.type === 'compaction' || m.role === 'compaction' || m.compaction)

test('R2: a compaction made while personal is read by its owner, by nobody once the chat is in a project (A, B, C), and comes back on detach', { skip: SKIP }, async () => {
  const s = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'summarised', 'm') RETURNING id`, [A]))[0].id)
  const m1 = await addMessage(s, 'user', 'primeira', A)
  const m2 = await addMessage(s, 'assistant', 'resposta', A)
  // what the app stored before the chat was shared: false by default, like every row from before the column existed
  await q(`INSERT INTO chat_compactions (session_id, upto_message_id, content, model, messages) VALUES ($1, $2, $3, 'm', 2)`, [s, m2, `Resumo: ${STALE} 1234`])
  assert.equal((await q(`SELECT payload_free FROM chat_compactions WHERE session_id = $1`, [s]))[0].payload_free, false, 'a legacy row is payload-bearing')
  assert.equal((await db.listCompactions(A, 'tok', s)).length, 1, 'the owner of a personal chat reads it')
  assert.match(JSON.stringify((await call('GET', `/api/sessions/${s}/messages`, A)).body), new RegExp(STALE))

  assert.equal((await call('POST', `/api/projects/${fx.p}/sessions`, A, { sessionId: s, acknowledge: true })).status, 200)
  const seen = async (who) => {
    const r = await call('GET', `/api/sessions/${s}/messages`, who)
    return { status: r.status, leaks: r.text.includes(STALE), list: r.status === 200 ? (await db.listCompactions(who, 'tok', s)).length : null }
  }
  assert.deepEqual(await seen(B), { status: 200, leaks: false, list: 0 }, 'a member')
  assert.deepEqual(await seen(A), { status: 200, leaks: false, list: 0 }, 'the owner too: the summary would be folded into the next one')
  const outsider = await call('GET', `/api/sessions/${s}/messages`, C)
  assert.deepEqual([outsider.body.messages, outsider.text.includes(STALE)], [[], false], 'an outsider reads nothing')
  assert.equal((await q(`SELECT count(*)::int n FROM chat_compactions WHERE session_id = $1`, [s]))[0].n, 1, 'stored, not deleted')

  // detach: it is the creator's personal chat again, and the summary he made is his again
  assert.equal((await call('DELETE', `/api/projects/${fx.p}/sessions/${s}`, A)).status, 200)
  assert.equal((await db.listCompactions(A, 'tok', s)).length, 1)
  assert.deepEqual((await call('GET', `/api/sessions/${s}/messages`, B)).body.messages, [], 'a former member reads nothing')
  void m1
})

test('R2: the next compaction in the project chat is written payload-free and is read by every member; a stale one is not folded into it', { skip: SKIP }, async () => {
  const s = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'then shared', 'm') RETURNING id`, [A]))[0].id)
  await addMessage(s, 'user', 'primeira', A)
  const m2 = await addMessage(s, 'assistant', 'resposta', A)
  const m3 = await addMessage(s, 'user', 'segunda', A)
  const m4 = await addMessage(s, 'assistant', 'outra', B)
  await q(`INSERT INTO chat_compactions (session_id, upto_message_id, content, model, messages) VALUES ($1, $2, $3, 'm', 2)`, [s, m2, `antigo: ${STALE}`])
  assert.equal((await call('POST', `/api/projects/${fx.p}/sessions`, A, { sessionId: s, acknowledge: true })).status, 200)

  // the replay builder sees no stale summary: it has nothing to fold into the new one
  const { prepareCompactedReplay } = await import('./domains/chat/compaction.ts')
  const history = await db.listMessages(A, 'tok', s)
  assert.ok(history.every((m) => m.shared === true))
  let previousSeen = 'untouched'
  await prepareCompactedReplay(
    { email: A, token: 'tok' },
    { sessionId: s, model: 'm', history, maxMessages: 1, send() {}, compact: async (_r, args) => { previousSeen = args.previous ?? null; throw new Error('stop') } }
  ).catch(() => {})
  assert.ok(previousSeen === null || previousSeen === 'untouched', 'no stale previous summary reaches the summariser')

  // a compaction saved in the project chat is payload-free whatever the caller says, and members read it
  await db.insertCompaction(A, 'tok', s, { uptoMessageId: m3, content: 'resumo sem payload', model: 'm', messages: 3, payloadFree: false })
  assert.deepEqual((await q(`SELECT payload_free FROM chat_compactions WHERE session_id = $1 ORDER BY id`, [s])).map((r) => r.payload_free), [false, true])
  for (const who of [A, B]) assert.deepEqual((await db.listCompactions(who, 'tok', s)).map((k) => k.content), ['resumo sem payload'], who)
  assert.deepEqual((await call('GET', `/api/sessions/${s}/messages`, C)).body.messages, [])
  void m4
})

test('R2: a compaction built from a shared thread is stored payload-free, also for a chat that is still personal (live shares to come)', { skip: SKIP }, async () => {
  const s = String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'personal', 'm') RETURNING id`, [A]))[0].id)
  const m = await addMessage(s, 'assistant', 'x', A)
  await db.insertCompaction(A, 'tok', s, { uptoMessageId: m, content: 'built from a shared thread', model: 'm', messages: 1, payloadFree: true })
  await db.insertCompaction(A, 'tok', s, { uptoMessageId: m, content: 'built from a personal thread', model: 'm', messages: 1 })
  assert.deepEqual((await q(`SELECT payload_free FROM chat_compactions WHERE session_id = $1 ORDER BY id`, [s])).map((r) => r.payload_free), [true, false])
})
