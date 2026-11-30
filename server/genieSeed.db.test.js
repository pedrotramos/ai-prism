// SH2 (design P2): the database side of the Genie context seed, on a scratch database as the NON-OWNER app role (RLS in force).
//
//   hasPriorGenieUse   true only for a chat the caller may use, whoever ran the Genie call; an outsider (another user's chat id) gets false
//   listSeedThread     the viewer-scoped thread (no tool calls at all); a legacy NULL author is the chat creator's; an outsider reads nothing
//   seed record        seed_source / seed_chars are written once, when the conversation row is created, never overwritten
//   listCompactions    exposes payloadFree (the reuse guard needs it)
//
// No Postgres with pgvector -> skipped.   node --test server/genieSeed.db.test.js
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')
const env = process.env
env.PGHOST ||= '127.0.0.1'
env.PGPORT ||= '55432'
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

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const A = `sh2-a-${stamp}@test.invalid` // creator of the chats
const B = `sh2-b-${stamp}@test.invalid` // member of the project
const C = `sh2-c-${stamp}@test.invalid` // outsider
const opts = (database, user = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })
const quiet = { log() {}, warn() {}, info() {}, error() {} }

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
const DBNAME = `sh2_db_${stamp}`
let raw, db
const fx = {}

if (!SKIP) {
  const su = new pg.Client(opts(ADMIN_DB))
  await su.connect()
  await su.query(`CREATE DATABASE ${DBNAME}`)
  await su.end()
  const c = new pg.Client(opts(DBNAME))
  await c.connect()
  const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
  if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
  const { migrateUp } = await import('./db/migrate.ts')
  const { applyAppGrants } = await import('./db/grants.ts')
  await migrateUp(c, { log: quiet })
  await applyAppGrants(c, { role: APP_ROLE, log: quiet })
  await c.end()
  raw = new pg.Client(opts(DBNAME))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  env.PGDATABASE = DBNAME
  env.PGUSER = APP_ROLE
}
db = await import('./db.ts')

after(async () => {
  await raw?.end().catch(() => {})
  if (SKIP) return
  env.PGDATABASE = ADMIN_DB
  const su = new pg.Client(opts(ADMIN_DB))
  await su.connect()
  await su.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [DBNAME]).catch(() => {})
  await su.query(`DROP DATABASE IF EXISTS ${DBNAME}`).catch(() => {})
  await su.end()
})

const q = async (sql, params = []) => (await raw.query(sql, params)).rows
async function addMessage(sessionId, role, content, author) {
  await raw.query('BEGIN')
  try {
    await raw.query(`SELECT set_config('app.user_email', $1, true)`, [author ?? ''])
    const r = await raw.query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, $2, $3) RETURNING id`, [sessionId, role, content])
    await raw.query(`UPDATE chat_messages SET variant_group = id WHERE id = $1`, [r.rows[0].id])
    await raw.query('COMMIT')
    return String(r.rows[0].id)
  } catch (e) {
    await raw.query('ROLLBACK')
    throw e
  }
}
const addTool = (messageId, name, status = 'ok') =>
  q(`INSERT INTO chat_tool_calls (message_id, seq, call_id, tool_name, arguments, result, status) VALUES ($1, 0, 'c1', $2, '{"question":"CANARY-ARGS"}'::jsonb, 'CANARY-RESULT', $3)`, [messageId, name, status])
const session = async (owner, projectId = null) =>
  String((await q(`INSERT INTO chat_sessions (user_email, title, model, project_id) VALUES ($1, 't', 'm', $2) RETURNING id`, [owner, projectId]))[0].id)

if (!SKIP) {
  const p = (await q(`INSERT INTO projects (name, created_by) VALUES ('sh2', $1) RETURNING id`, [A]))[0].id
  await q(`INSERT INTO project_members (project_id, kind, principal, role) VALUES ($1, 'user', $2, 'view') ON CONFLICT DO NOTHING`, [p, B])
  fx.p = p
  fx.proj = await session(A, p) // a project chat: A ran Genie, B is a member
  const m = await addMessage(fx.proj, 'assistant', 'resposta de A', A)
  await addTool(m, 'genie__sp1')
  fx.one = await session(A) // Genie One only
  await addTool(await addMessage(fx.one, 'assistant', 'one', A), 'ask_genie_one')
  fx.errored = await session(A) // a failed Genie call is not "use"
  await addTool(await addMessage(fx.errored, 'assistant', 'falhou', A), 'genie__sp1', 'error')
  fx.none = await session(A) // other tools only
  await addTool(await addMessage(fx.none, 'assistant', 'py', A), 'python_exec')
  fx.thread = await session(A)
  await addMessage(fx.thread, 'user', 'minha pergunta', A)
  await addMessage(fx.thread, 'assistant', 'resposta', A)
  await addMessage(fx.thread, 'user', 'legado', null)
}

test('hasPriorGenieUse: a completed genie / genie-one call in the chat, by anyone, in any space', { skip: SKIP }, async () => {
  assert.equal(await db.hasPriorGenieUse(A, 'tok', fx.proj), true)
  assert.equal(await db.hasPriorGenieUse(A, 'tok', fx.one), true)
  assert.equal(await db.hasPriorGenieUse(B, 'tok', fx.proj), true, 'a member counts the creator\'s call')
})

test('hasPriorGenieUse: no use, a failed call or other tools -> false', { skip: SKIP }, async () => {
  assert.equal(await db.hasPriorGenieUse(A, 'tok', fx.errored), false)
  assert.equal(await db.hasPriorGenieUse(A, 'tok', fx.none), false)
  assert.equal(await db.hasPriorGenieUse(A, 'tok', fx.thread), false)
})

test('IDOR: another user\'s chat id reads false / nothing, never its history', { skip: SKIP }, async () => {
  assert.equal(await db.hasPriorGenieUse(C, 'tok', fx.proj), false)
  assert.equal(await db.hasPriorGenieUse(B, 'tok', fx.one), false, 'a personal chat of A is not B\'s')
  assert.deepEqual(await db.listSeedThread(C, 'tok', fx.thread), [])
  assert.deepEqual(await db.listSeedThread(B, 'tok', fx.thread), [])
})

test('listSeedThread: roles, content and authors only (no tool calls); a legacy NULL author is the creator\'s', { skip: SKIP }, async () => {
  const t = await db.listSeedThread(A, 'tok', fx.thread)
  assert.deepEqual(t.map((m) => [m.role, m.content, m.sent_by]), [
    ['user', 'minha pergunta', A],
    ['assistant', 'resposta', A],
    ['user', 'legado', A],
  ])
  const withTools = await db.listSeedThread(A, 'tok', fx.proj)
  assert.ok(!JSON.stringify(withTools).includes('CANARY'), 'no tool payload in the seed thread')
  assert.ok(withTools.every((m) => !('tool_calls' in m)))
})

test('seed record: seed_source and seed_chars are written once, when the conversation row is created', { skip: SKIP }, async () => {
  const sp = `seed-${stamp}`
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'conv-1', { source: 'aux', chars: 321 })
  const row = () => q(`SELECT conversation_id, seed_source, seed_chars FROM chat_genie_conversations WHERE session_id = $1 AND space_id = $2`, [fx.thread, sp])
  assert.deepEqual(await row(), [{ conversation_id: 'conv-1', seed_source: 'aux', seed_chars: 321 }])
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'conv-2', { source: 'rejected', chars: 9 }, { replaces: 'conv-1' })
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'conv-3', null, { replaces: 'conv-2' })
  assert.deepEqual(await row(), [{ conversation_id: 'conv-3', seed_source: 'aux', seed_chars: 321 }], 'the conversation moves on, the seed record stays')
})

test('seed record: no seed -> NULLs; an unknown source is refused by the CHECK; a non-member writes nothing', { skip: SKIP }, async () => {
  const sp = `plain-${stamp}`
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'c')
  assert.deepEqual(await q(`SELECT seed_source, seed_chars FROM chat_genie_conversations WHERE session_id = $1 AND space_id = $2`, [fx.thread, sp]), [{ seed_source: null, seed_chars: null }])
  const sp2 = `idor-${stamp}`
  await db.setGenieConversationId(C, 'tok', fx.thread, sp2, 'c', { source: 'aux', chars: 5 })
  assert.deepEqual(await q(`SELECT 1 FROM chat_genie_conversations WHERE session_id = $1 AND space_id = $2`, [fx.thread, sp2]), [])
  await assert.rejects(db.setGenieConversationId(A, 'tok', fx.thread, `bad-${stamp}`, 'c', { source: 'nope', chars: 1 }))
})

test('listCompactions exposes payloadFree', { skip: SKIP }, async () => {
  const s = await session(A)
  const m = await addMessage(s, 'assistant', 'x', A)
  await db.insertCompaction(A, 'tok', s, { uptoMessageId: m, content: 'a', model: 'm', messages: 1, payloadFree: true })
  await db.insertCompaction(A, 'tok', s, { uptoMessageId: m, content: 'b', model: 'm', messages: 1 })
  assert.deepEqual((await db.listCompactions(A, 'tok', s)).map((k) => [k.content, k.payloadFree]), [['a', true], ['b', false]])
})

// ---- the first-call claim (QA r1: two app instances must not both seed) ----------------

test('claim: exactly one of two concurrent first calls wins; the loser sees the winner\'s claim', { skip: SKIP }, async () => {
  const sp = `claim-${stamp}`
  const [a, b] = await Promise.all([db.claimGenieSeed(A, 'tok', fx.thread, sp), db.claimGenieSeed(A, 'tok', fx.thread, sp)])
  assert.deepEqual([a, b].sort(), [false, true])
  assert.equal((await q(`SELECT count(*)::int n FROM chat_genie_conversations WHERE session_id = $1 AND space_id = $2`, [fx.thread, sp]))[0].n, 1)
})

test('claim: the reserved row is not a conversation (reads skip it) and the winner\'s answer fills it, with the seed record once', { skip: SKIP }, async () => {
  const sp = `fill-${stamp}`
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp), true)
  assert.equal(await db.getGenieConversationId(A, 'tok', fx.thread, sp), null, 'a claim is not a conversation')
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp), false)
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'conv-w', { source: 'aux', chars: 40 })
  assert.deepEqual(await q(`SELECT conversation_id, seed_source, seed_chars FROM chat_genie_conversations WHERE session_id = $1 AND space_id = $2`, [fx.thread, sp]), [{ conversation_id: 'conv-w', seed_source: 'aux', seed_chars: 40 }])
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp), false, 'a real conversation is never claimed over')
  assert.equal(await db.getGenieConversationId(A, 'tok', fx.thread, sp), 'conv-w')
})

test('claim: released on failure so the next first call can seed; a release never removes a real conversation', { skip: SKIP }, async () => {
  const sp = `rel-${stamp}`
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp), true)
  await db.releaseGenieSeedClaim(A, 'tok', fx.thread, sp)
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp, { claimToken: 'R' }), true)
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'real', null, { claimToken: 'R' })
  await db.releaseGenieSeedClaim(A, 'tok', fx.thread, sp, 'R')
  await db.releaseGenieSeedClaim(A, 'tok', fx.thread, sp)
  assert.equal(await db.getGenieConversationId(A, 'tok', fx.thread, sp), 'real')
})

test('claim: a claim left by a crash is taken over once stale, not before', { skip: SKIP }, async () => {
  const sp = `stale-${stamp}`
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp), true)
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp), false, 'fresh')
  await q(`UPDATE chat_genie_conversations SET updated_at = NOW() - interval '10 minutes' WHERE session_id = $1 AND space_id = $2`, [fx.thread, sp])
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp), true, 'stale: taken over')
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp), false, 'and fresh again')
})

test('claim: per user (a member\'s claim is his own) and IDOR (another user\'s chat id reserves nothing, a release removes nothing)', { skip: SKIP }, async () => {
  const sp = `peruser-${stamp}`
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.proj, sp), true)
  assert.equal(await db.claimGenieSeed(B, 'tok', fx.proj, sp), true, 'B is a member: his own conversation')
  assert.equal((await q(`SELECT count(*)::int n FROM chat_genie_conversations WHERE session_id = $1 AND space_id = $2`, [fx.proj, sp]))[0].n, 2)
  const sp2 = `idor-claim-${stamp}`
  await db.claimGenieSeed(C, 'tok', fx.thread, sp2)
  assert.deepEqual(await q(`SELECT 1 FROM chat_genie_conversations WHERE session_id = $1 AND space_id = $2`, [fx.thread, sp2]), [], 'an outsider reserves nothing')
  await db.releaseGenieSeedClaim(C, 'tok', fx.proj, sp)
  assert.equal((await q(`SELECT count(*)::int n FROM chat_genie_conversations WHERE session_id = $1 AND space_id = $2`, [fx.proj, sp]))[0].n, 2, 'an outsider releases nothing')
})


test('claim: a stale takeover cannot steal a claim while its first ask is still live', { skip: SKIP }, async () => {
  const sp = `live-${stamp}`
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp), true)
  // Model an ask that is still in flight after the 120-second lease window.
  await q(`UPDATE chat_genie_conversations SET updated_at = NOW() - interval '3 minutes' WHERE session_id = $1 AND space_id = $2`, [fx.thread, sp])
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp), false, 'the live winner must remain the only one allowed to seed')
})

test('claim: the unseeded loser cannot replace the winning seeded conversation id', { skip: SKIP }, async () => {
  const sp = `loser-${stamp}`
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp), true, 'seeded winner')
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp), false, 'plain loser')
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'winner-seeded-conversation', { source: 'aux', chars: 40 })
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'loser-plain-conversation')
  assert.equal(await db.getGenieConversationId(A, 'tok', fx.thread, sp), 'winner-seeded-conversation')
})

test('claim token: only the holder fills the claim; another caller\'s write, a late holder after a takeover and a tokenless plain write change nothing', { skip: SKIP }, async () => {
  const sp = `token-${stamp}`
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp, { claimToken: 'T1' }), true)
  const conv = () => q(`SELECT conversation_id, seed_source FROM chat_genie_conversations WHERE session_id = $1 AND space_id = $2`, [fx.thread, sp])
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'plain-loser') // no token, no seed
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'impostor', { source: 'aux', chars: 1 }, { claimToken: 'T-other' })
  assert.deepEqual(await conv(), [{ conversation_id: 'claim:T1', seed_source: null }], 'the claim is untouched')
  // the lease ends (crash), a second caller takes over; the late first holder can no longer write
  await q(`UPDATE chat_genie_conversations SET updated_at = NOW() - interval '10 minutes' WHERE session_id = $1 AND space_id = $2`, [fx.thread, sp])
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp, { claimToken: 'T2' }), true)
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'late-first', { source: 'aux', chars: 5 }, { claimToken: 'T1' })
  assert.deepEqual(await conv(), [{ conversation_id: 'claim:T2', seed_source: null }])
  await db.releaseGenieSeedClaim(A, 'tok', fx.thread, sp, 'T1')
  assert.equal((await conv()).length, 1, 'a release with another token removes nothing')
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'winner', { source: 'aux', chars: 7 }, { claimToken: 'T2' })
  assert.deepEqual(await conv(), [{ conversation_id: 'winner', seed_source: 'aux' }])
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'loser-after') // the loser finishing last
  assert.deepEqual(await conv(), [{ conversation_id: 'winner', seed_source: 'aux' }])
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'winner-2', null, { replaces: 'winner' }) // Genie lost it: a replacement of the id that was read
  assert.deepEqual(await conv(), [{ conversation_id: 'winner-2', seed_source: 'aux' }])
})

test('claim: no token means a writer cannot fill even an empty-token claim with seed metadata', { skip: SKIP }, async () => {
  const sp = `tokenless-${stamp}`
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp), true)
  await db.setGenieConversationId(A, 'tok', fx.thread, sp, 'tokenless-conversation', { source: 'aux', chars: 12 })
  assert.equal(await db.getGenieConversationId(A, 'tok', fx.thread, sp), null)
  assert.deepEqual(
    await q(`SELECT conversation_id, seed_source FROM chat_genie_conversations WHERE session_id = $1 AND space_id = $2`, [fx.thread, sp]),
    [{ conversation_id: 'claim:', seed_source: null }],
    'a claim created without a token is not writable without one'
  )
})

test('claim: a stale lease cannot be taken over while the original request is still in its plain fallback ask', { skip: SKIP }, async () => {
  const sp = `fallback-live-${stamp}`
  let finishFallback = () => {}
  const liveFallback = new Promise((resolve) => {
    finishFallback = resolve
  })
  assert.equal(await db.claimGenieSeed(A, 'tok', fx.thread, sp, { claimToken: 'T1' }), true)
  const originalRequest = liveFallback // represents the unseeded retry after a late seeded size rejection
  await q(`UPDATE chat_genie_conversations SET updated_at = NOW() - interval '7 minutes' WHERE session_id = $1 AND space_id = $2`, [fx.thread, sp])
  const takeover = await db.claimGenieSeed(A, 'tok', fx.thread, sp, { claimToken: 'T2' })
  finishFallback()
  await originalRequest
  assert.equal(takeover, false, 'an in-flight fallback must keep the first request as the only seed claimant')
})
