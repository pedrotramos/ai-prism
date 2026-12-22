// Live sharing under row-level security (ui-polish-r3 SH7, migration 0030_live_sharing), proven AT THE DATABASE: raw SQL sent by the app
// role (ai_prism_app: not the owner, no BYPASSRLS, scripts/ci/pg-roles.sql) with the transaction identity set exactly as
// server/db/pool.js withTx sets it. The shares core (0027) is isolation.shares.test.js; this file is what SH7 adds on top of it:
//
//   F1 (SH5 architect review): every turn writes through the post path, so a rank-2 poster needs UPDATE on her own message row
//      (variant_group), on the chat's updated_at and on chart_candidates. 0030 adds UPDATE live(2) on chat_sessions and on the
//      chat_messages rows with sent_by = me, and a per-rank COLUMN allowlist in aipj_session_guard for a non-creator:
//        rank 2   updated_at, chart_candidates
//        rank 3   + title, system_prompt, model, enabled_tools
//        creator  everything but user_email;  nobody else: user_email, project_id, ephemeral, embedding
//   F2: moving a chat that has a valid live share into a project is refused in the database too (the route answers 409 live_shared).
//   maxRole: sharing.maxRole caps every rank the database computes (a recipient never acts above it), not only the writes of the routes.
//   A full rank-2 turn (the real writers of server/ownerScopedWrites.ts) commits with variant_group, updated_at and chart_candidates.
//   The matrix runs for ranks 1..4 and for strangers, always with another user's ids (IDOR).
//
//   node --test server/isolation.live.test.js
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
const who = (n) => `sh7-${n}-${stamp}@test.invalid`
const OWNER = who('owner')
const VIEWER = who('view')
const EDITOR = who('edit')
const MANAGER = who('manage')
const GROUPIE = who('groupie') // edit through a group, view directly: the highest wins
const OUTSIDER = who('outsider') // a recipient of ANOTHER chat only
const STRANGER = who('stranger')
const PM = who('pmanage') // manage of the project
const GROUP = `analysts ${stamp}`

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

let raw // superuser on the scratch database: fixtures and ground truth, no RLS
let app // the app role: every assertion goes through it
const fx = {}
const { fetchActiveMessages } = await import('./db/messages.ts')

before(async () => {
  if (SKIP) return
  const name = `sh7_db_${stamp}`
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
  await superuser(`ALTER DATABASE ${name} SET track_functions = 'all'`)
  raw = new pg.Client(opts(name))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  app = new pg.Client(opts(name, APP_ROLE))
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
let tokenSeq = 0
const token = () => `L${String(++tokenSeq).padStart(5, '0')}${stamp}`.padEnd(22, 'x').slice(0, 22)

async function setSharing(value) {
  await q(`INSERT INTO app_settings (key, value, updated_by_hash) VALUES ('sharing', $1::jsonb, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(value)])
}
const LIVE_ON = { live: 'on' }

async function seedChat(email, projectId, title) {
  const s = String((await q(`INSERT INTO chat_sessions (user_email, title, model, system_prompt, project_id) VALUES ($1, $2, 'm', 'sp', $3) RETURNING id`, [email, title, projectId]))[0].id)
  const m = String((await q(`INSERT INTO chat_messages (session_id, role, content, sent_by) VALUES ($1, 'user', 'oi', $2) RETURNING id`, [s, email]))[0].id)
  await q(`UPDATE chat_messages SET variant_group = id WHERE id = $1`, [m])
  const deck = String((await q(`INSERT INTO chat_decks (session_id, user_email, title) VALUES ($1, $2, 'deck') RETURNING id`, [s, email]))[0].id)
  return { s, m, deck }
}

async function seedShare({ mode = 'live', chat, recipients = [], by = OWNER, expires = '30 days', revoked = false }) {
  const t = token()
  const snapshot = mode === 'snapshot' ? JSON.stringify({ v: 1, messages: [], artifacts: [], images: [] }) : null
  const id = String(
    (
      await q(
        `INSERT INTO shares (token, mode, kind, session_id, title, created_by, expires_at, revoked_at, snapshot)
         VALUES ($1, $2, 'chat', $3, 't', $4, now() + $5::interval, $6, $7::jsonb) RETURNING id`,
        [t, mode, chat.s, by, expires, revoked ? new Date() : null, snapshot]
      )
    )[0].id
  )
  for (const [kind, principal, role] of recipients) {
    await q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, $2, $3, $4, $5)`, [id, kind, principal, role, by])
  }
  return { id, token: t }
}

async function seed() {
  await setSharing(LIVE_ON)
  fx.p = String((await q(`INSERT INTO projects (name, created_by) VALUES ('P', $1) RETURNING id`, [OWNER]))[0].id)
  await q(`INSERT INTO project_members (project_id, kind, principal, role) VALUES ($1, 'user', $2, 'manage')`, [fx.p, PM])
  fx.chat = await seedChat(OWNER, null, 'chat')
  fx.other = await seedChat(OWNER, null, 'other chat') // shared with nobody (the IDOR target)
  fx.proj = await seedChat(OWNER, fx.p, 'project chat')
  fx.theirs = await seedChat(STRANGER, null, 'the stranger chat')
  fx.live = await seedShare({
    chat: fx.chat,
    recipients: [['user', VIEWER, 'view'], ['user', EDITOR, 'edit'], ['user', MANAGER, 'manage'], ['group', GROUP, 'edit'], ['user', GROUPIE, 'view']],
  })
  fx.otherShare = await seedShare({ chat: fx.theirs, recipients: [['user', OUTSIDER, 'manage']] })
}

/** fn(guarded) inside a transaction carrying this identity (rolled back); every statement in a savepoint so a refusal does not abort the rest. */
async function asIdentity(email, fn, { groups = [] } = {}) {
  await app.query('BEGIN')
  try {
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.user_groups', $2, true)`, [email, JSON.stringify(groups)])
    const guarded = {
      async query(sql, params) {
        await app.query('SAVEPOINT sp')
        try {
          const r = await app.query(sql, params)
          await app.query('RELEASE sp')
          return r
        } catch (e) {
          await app.query('ROLLBACK TO sp')
          throw e
        }
      },
    }
    return await fn(guarded)
  } finally {
    await app.query('ROLLBACK')
  }
}

/** 'done' (a row changed), 'none' (0 rows: the policy hides it), 'refused' (the database raised). */
async function attempt(c, sql, params) {
  try {
    return (await c.query(sql, params)).rowCount > 0 ? 'done' : 'none'
  } catch (e) {
    assert.match(String(e.code), /^(42501|23514)$/, `an expected refusal, got ${e.code} ${e.message}`)
    return 'refused'
  }
}

test('model_route disclosure: a live-share viewer does not receive the owner routing record', { skip: SKIP }, async () => {
  const record = { v: 1, mode: 'on', questions: 'r1', route: 'chat', applied: true, decision: { tier: 'complex', model: 'm' }, router: { endpoint: 'ep', status: 'ok', ms: 10 }, usage: null }
  const id = String((await q(
    `INSERT INTO chat_messages (session_id, role, content, model, sent_by, model_route)
     VALUES ($1, 'assistant', 'answer', 'm', $2, $3::jsonb) RETURNING id`,
    [fx.chat.s, OWNER, JSON.stringify(record)]
  ))[0].id)
  const mine = await asIdentity(OWNER, (c) => fetchActiveMessages(c, fx.chat.s, OWNER))
  const viewed = await asIdentity(VIEWER, (c) => fetchActiveMessages(c, fx.chat.s, VIEWER))
  assert.deepEqual(mine.find((m) => String(m.id) === id)?.model_route, record)
  assert.equal(viewed.find((m) => String(m.id) === id)?.model_route ?? null, null, 'routing metadata is owner-only')
})

// ---- F1: the column allowlist, rank by rank ----------------------------------------------------------------------

const COLUMN_SQL = {
  updated_at: `UPDATE chat_sessions SET updated_at = now() WHERE id = $1`,
  chart_candidates: `UPDATE chat_sessions SET chart_candidates = '{"items":[],"nextId":7}'::jsonb WHERE id = $1`,
  title: `UPDATE chat_sessions SET title = 'novo' WHERE id = $1`,
  system_prompt: `UPDATE chat_sessions SET system_prompt = 'novo' WHERE id = $1`,
  model: `UPDATE chat_sessions SET model = 'm2' WHERE id = $1`,
  enabled_tools: `UPDATE chat_sessions SET enabled_tools = '["x"]'::jsonb WHERE id = $1`,
  embedding: `UPDATE chat_sessions SET embedding = ARRAY[0.5]::float8[] WHERE id = $1`,
  ephemeral: `UPDATE chat_sessions SET ephemeral = true WHERE id = $1`,
  project_id: `UPDATE chat_sessions SET project_id = ${'$2'} WHERE id = $1`,
  user_email: `UPDATE chat_sessions SET user_email = $2 WHERE id = $1`,
}
// the verdict per column for each rank of the matrix (4 = the creator). 'done' or, where the row is not even visible/updatable, 'none'.
// A column the rank may not change is 'refused' by the guard once the policy lets the row through (rank 2/3), 'none' below rank 2.
const MATRIX = {
  view: { updated_at: 'none', chart_candidates: 'none', title: 'none', system_prompt: 'none', model: 'none', enabled_tools: 'none', embedding: 'none', ephemeral: 'none', project_id: 'none', user_email: 'none' },
  edit: { updated_at: 'done', chart_candidates: 'done', title: 'refused', system_prompt: 'refused', model: 'refused', enabled_tools: 'refused', embedding: 'refused', ephemeral: 'refused', project_id: 'refused', user_email: 'refused' },
  manage: { updated_at: 'done', chart_candidates: 'done', title: 'done', system_prompt: 'done', model: 'done', enabled_tools: 'done', embedding: 'refused', ephemeral: 'refused', project_id: 'refused', user_email: 'refused' },
  // the creator moves a chat into a project, except while a valid live share of it exists (F2, below)
  owner: { updated_at: 'done', chart_candidates: 'done', title: 'done', system_prompt: 'done', model: 'done', enabled_tools: 'done', embedding: 'done', ephemeral: 'refused', project_id: 'refused', user_email: 'refused' },
}
const WHO = { view: [VIEWER, []], edit: [EDITOR, []], manage: [MANAGER, []], owner: [OWNER, []] }

for (const rank of ['view', 'edit', 'manage', 'owner']) {
  test(`F1: the chat_sessions columns rank ${rank} may change, and only those (the rest is refused by the guard, or invisible below rank 2)`, { skip: SKIP }, async () => {
    const [email, groups] = WHO[rank]
    for (const [col, want] of Object.entries(MATRIX[rank])) {
      const got = await asIdentity(email, (c) => attempt(c, COLUMN_SQL[col], col === 'project_id' || col === 'user_email' ? [fx.chat.s, col === 'project_id' ? fx.p : `not-${email}`] : [fx.chat.s]), { groups })
      assert.equal(got, want, `${rank} → ${col}`)
    }
  })
}

test('F1: the highest rank wins across a direct row and a group row (a view user who is also in an edit group acts as edit)', { skip: SKIP }, async () => {
  await asIdentity(GROUPIE, async (c) => {
    assert.equal(await attempt(c, COLUMN_SQL.chart_candidates, [fx.chat.s]), 'done')
    assert.equal(await attempt(c, COLUMN_SQL.title, [fx.chat.s]), 'refused')
  }, { groups: [GROUP] })
  // without the group (SCIM failed → none) she is a plain viewer again
  await asIdentity(GROUPIE, async (c) => assert.equal(await attempt(c, COLUMN_SQL.chart_candidates, [fx.chat.s]), 'none'), { groups: [] })
})

test('F1 matrix, IDOR: strangers and recipients of ANOTHER chat change nothing of this chat or of the owner’s unshared chat, by any column', { skip: SKIP }, async () => {
  for (const [email, groups] of [[STRANGER, []], [OUTSIDER, []], ['', [GROUP]]]) {
    for (const chat of [fx.chat, fx.other, fx.proj]) {
      for (const [col, sql] of Object.entries(COLUMN_SQL)) {
        const got = await asIdentity(email, (c) => attempt(c, sql, col === 'project_id' || col === 'user_email' ? [chat.s, col === 'project_id' ? fx.p : `not-${email || OWNER}`] : [chat.s]), { groups: email ? [] : groups })
        assert.notEqual(got, 'done', `${email || '(no identity)'} → ${col} on ${chat.s}`)
      }
      // and the messages of the chat
      await asIdentity(email, async (c) => assert.equal(await attempt(c, `UPDATE chat_messages SET variant_group = 1 WHERE session_id = $1`, [chat.s]), 'none'), { groups })
    }
  }
  // the editor of fx.chat reaches NOTHING of the owner's other chat
  await asIdentity(EDITOR, async (c) => {
    for (const col of ['updated_at', 'chart_candidates']) assert.equal(await attempt(c, COLUMN_SQL[col], [fx.other.s]), 'none', col)
    assert.equal(await attempt(c, `UPDATE chat_messages SET variant_group = 1 WHERE session_id = $1`, [fx.other.s]), 'none')
  })
  const after = (await q(`SELECT title, model, system_prompt, project_id, ephemeral, user_email FROM chat_sessions WHERE id = ANY($1)`, [[fx.chat.s, fx.other.s, fx.proj.s]]))
  assert.ok(after.every((r) => r.title !== 'novo' && r.model === 'm' && r.system_prompt === 'sp' && r.ephemeral === false && r.user_email === OWNER), 'nothing changed on the ground truth')
})

test('F1: a project chat is untouched by the allowlist: a project manager (not the creator) still edits it, as 0005 allows', { skip: SKIP }, async () => {
  await asIdentity(PM, async (c) => {
    assert.equal(await attempt(c, COLUMN_SQL.title, [fx.proj.s]), 'done')
    assert.equal(await attempt(c, COLUMN_SQL.chart_candidates, [fx.proj.s]), 'done')
    assert.equal(await attempt(c, COLUMN_SQL.user_email, [fx.proj.s, `not-${PM}`]), 'refused', 'user_email never changes')
  })
})

// ---- F1: chat_messages UPDATE at live(2) only on the poster's own rows -----------------------------------------------

test('F1: rank 2 updates only the messages SHE sent; rank 3 any; rank 1 none; a stranger none', { skip: SKIP }, async () => {
  await asIdentity(EDITOR, async (c) => {
    const mine = (await c.query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', 'eu') RETURNING id`, [fx.chat.s])).rows[0].id
    assert.equal(await attempt(c, `UPDATE chat_messages SET variant_group = id WHERE id = $1`, [mine]), 'done', 'her own new row (the turn does this)')
    assert.equal((await c.query(`SELECT sent_by FROM chat_messages WHERE id = $1`, [mine])).rows[0].sent_by, EDITOR, 'stamped from her identity')
    assert.equal(await attempt(c, `UPDATE chat_messages SET variant_group = 99 WHERE id = $1`, [fx.chat.m]), 'none', 'the owner’s message')
    assert.equal(await attempt(c, `UPDATE chat_messages SET active = false WHERE session_id = $1`, [fx.chat.s]), 'done', 'only her own rows match, and they do')
    assert.equal((await c.query(`SELECT count(*)::int AS n FROM chat_messages WHERE session_id = $1 AND NOT active`, [fx.chat.s])).rows[0].n, 1, 'exactly her row')
  })
  await asIdentity(MANAGER, async (c) => assert.equal(await attempt(c, `UPDATE chat_messages SET variant_group = variant_group WHERE id = $1`, [fx.chat.m]), 'done', 'rank 3 rewrites history'))
  for (const email of [VIEWER, STRANGER, OUTSIDER]) {
    await asIdentity(email, async (c) => assert.equal(await attempt(c, `UPDATE chat_messages SET variant_group = variant_group WHERE id = $1`, [fx.chat.m]), 'none', email))
  }
})

// ---- F1: a full rank-2 turn commits ---------------------------------------------------------------------------------------

test('F1: a full rank-2 turn through the real writers commits with variant_group, updated_at and chart_candidates written; at rank 1 nothing is written', { skip: SKIP }, async () => {
  const { insertOwnedMessage, updateOwnedChartCandidates, insertOwnedToolCalls, insertOwnedDeck } = await import('./ownerScopedWrites.ts')
  await q(`UPDATE chat_sessions SET updated_at = now() - interval '1 day' WHERE id = $1`, [fx.chat.s])
  await asIdentity(EDITOR, async (c) => {
    const before = (await c.query(`SELECT updated_at FROM chat_sessions WHERE id = $1`, [fx.chat.s])).rows[0].updated_at
    const user = await insertOwnedMessage(c, EDITOR, { sessionId: fx.chat.s, role: 'user', content: 'minha pergunta' })
    const answer = await insertOwnedMessage(c, EDITOR, { sessionId: fx.chat.s, role: 'assistant', content: 'resposta' })
    await insertOwnedToolCalls(c, EDITOR, answer.id, [{ id: 'c1', name: 'ask_genie_one', status: 'ok', args: { a: 1 }, result: 'r' }])
    await updateOwnedChartCandidates(c, EDITOR, fx.chat.s, { nextId: 3, items: [{ id: 'cand_1' }] })
    await insertOwnedDeck(c, EDITOR, fx.chat.s, 'meu deck', ['<section>x</section>'])
    const rows = (await c.query(`SELECT id, role, sent_by, variant_group FROM chat_messages WHERE id = ANY($1) ORDER BY id`, [[user.id, answer.id]])).rows
    assert.equal(rows.length, 2)
    for (const r of rows) {
      assert.equal(r.sent_by, EDITOR)
      assert.equal(String(r.variant_group), String(r.id), 'variant_group written: the row is its own group')
    }
    const s = (await c.query(`SELECT updated_at, chart_candidates FROM chat_sessions WHERE id = $1`, [fx.chat.s])).rows[0]
    assert.ok(new Date(s.updated_at) > new Date(before), 'updated_at moved')
    assert.deepEqual(s.chart_candidates, { nextId: 3, items: [{ id: 'cand_1' }] })
    assert.equal((await c.query(`SELECT count(*)::int AS n FROM chat_tool_calls WHERE message_id = $1`, [answer.id])).rows[0].n, 1)
  })
  // a viewer posts nothing through the same writers
  await asIdentity(VIEWER, async (c) => {
    await assert.rejects(insertOwnedMessage(c, VIEWER, { sessionId: fx.chat.s, role: 'user', content: 'x' }), (e) => e.status === 404)
    await assert.rejects(updateOwnedChartCandidates(c, VIEWER, fx.chat.s, { nextId: 1, items: [] }), (e) => e.status === 404)
    await assert.rejects(insertOwnedDeck(c, VIEWER, fx.chat.s, 'x', []), (e) => e.status === 404)
  })
  // a stranger, with the owner's other chat id
  await asIdentity(STRANGER, async (c) => {
    await assert.rejects(insertOwnedMessage(c, STRANGER, { sessionId: fx.other.s, role: 'user', content: 'x' }), (e) => e.status === 404)
  })
})

test('rank 3 rewrites history through the real writers (a regenerated variant), rank 2 does not', { skip: SKIP }, async () => {
  const { insertOwnedMessage, activateOwnedVariantGroup } = await import('./ownerScopedWrites.ts')
  await asIdentity(MANAGER, async (c) => {
    const v = await insertOwnedMessage(c, MANAGER, { sessionId: fx.chat.s, role: 'user', content: 'variante', variantGroup: fx.chat.m })
    assert.ok(v.id)
    assert.equal(await activateOwnedVariantGroup(c, MANAGER, fx.chat.m, fx.chat.m), 2, 'both variants of the slot are touched')
  })
  await asIdentity(EDITOR, async (c) => {
    await assert.rejects(insertOwnedMessage(c, EDITOR, { sessionId: fx.chat.s, role: 'user', content: 'variante', variantGroup: fx.chat.m }), (e) => e.status === 404)
    assert.equal(await activateOwnedVariantGroup(c, EDITOR, fx.chat.m, fx.chat.m), 0)
  })
})

// ---- F2: the live share and the project --------------------------------------------------------------------------------

test('F2: the creator cannot move a chat with a valid live share into a project (the database says so too); once the share is revoked or expired she can', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER, null, 'to move')
  await q(`INSERT INTO project_members (project_id, kind, principal, role) VALUES ($1, 'user', $2, 'manage') ON CONFLICT DO NOTHING`, [fx.p, OWNER])
  const live = await seedShare({ chat, recipients: [['user', EDITOR, 'edit']] })
  const move = (c) => attempt(c, `UPDATE chat_sessions SET project_id = $2 WHERE id = $1`, [chat.s, fx.p])
  assert.equal(await asIdentity(OWNER, move), 'refused')
  assert.equal((await q(`SELECT project_id FROM chat_sessions WHERE id = $1`, [chat.s]))[0].project_id, null)
  // a snapshot share does not block it
  const snap = await seedShare({ mode: 'snapshot', chat: await seedChat(OWNER, null, 'snap'), recipients: [['user', EDITOR, 'view']] })
  assert.equal(await asIdentity(OWNER, (c) => attempt(c, `UPDATE chat_sessions SET project_id = $2 WHERE id = (SELECT session_id FROM shares WHERE id = $1)`, [snap.id, fx.p])), 'done')
  await q(`UPDATE shares SET revoked_at = now() WHERE id = $1`, [live.id])
  assert.equal(await asIdentity(OWNER, move), 'done', 'revoked')
  const gone = await seedChat(OWNER, null, 'to move, expired share')
  await seedShare({ chat: gone, recipients: [['user', EDITOR, 'edit']], expires: '-1 minute' })
  assert.equal(await asIdentity(OWNER, (c) => attempt(c, `UPDATE chat_sessions SET project_id = $2 WHERE id = $1`, [gone.s, fx.p])), 'done', 'expired')
})

// ---- maxRole -------------------------------------------------------------------------------------------------------------

test('maxRole caps every rank the database computes: with edit nobody manages, with view nobody posts, and the owner is not capped', { skip: SKIP }, async () => {
  try {
    await setSharing({ live: 'on', maxRole: 'edit' })
    await asIdentity(MANAGER, async (c) => {
      assert.equal(await attempt(c, COLUMN_SQL.chart_candidates, [fx.chat.s]), 'done', 'still posts')
      assert.equal(await attempt(c, COLUMN_SQL.title, [fx.chat.s]), 'refused', 'no longer manages')
      assert.equal(await attempt(c, `UPDATE chat_messages SET variant_group = variant_group WHERE id = $1`, [fx.chat.m]), 'none', 'no history rewrite')
      assert.equal(await attempt(c, `INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES (${fx.live.id}, 'user', 'x@test.invalid', 'view', '${MANAGER}')`, []), 'refused', 'a capped manager adds nobody')
    })
    await setSharing({ live: 'on', maxRole: 'view' })
    await asIdentity(EDITOR, async (c) => {
      assert.equal(await attempt(c, COLUMN_SQL.chart_candidates, [fx.chat.s]), 'none')
      assert.equal(await attempt(c, `INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', 'x')`, [fx.chat.s]), 'refused')
      assert.equal((await c.query(`SELECT count(*)::int AS n FROM chat_messages WHERE session_id = $1`, [fx.chat.s])).rows[0].n > 0, true, 'but still reads')
    })
    await asIdentity(OWNER, async (c) => assert.equal(await attempt(c, COLUMN_SQL.title, [fx.chat.s]), 'done'))
    // a wrong type or an unknown word reads as the default (manage), like normalizeSharing
    for (const bad of [{ live: 'on', maxRole: 'owner' }, { live: 'on', maxRole: 5 }, { live: 'on', maxRole: null }]) {
      await setSharing(bad)
      await asIdentity(MANAGER, async (c) => assert.equal(await attempt(c, COLUMN_SQL.title, [fx.chat.s]), 'done', JSON.stringify(bad)))
    }
  } finally {
    await setSharing(LIVE_ON)
  }
})

// ---- every rank, every verb, with another user's ids --------------------------------------------------------------------

test('DELETE: nobody but the owner deletes the chat, its messages or its artifacts, at any rank (IDOR with the owner’s ids)', { skip: SKIP }, async () => {
  for (const email of [VIEWER, EDITOR, MANAGER, STRANGER, OUTSIDER]) {
    await asIdentity(email, async (c) => {
      assert.equal(await attempt(c, `DELETE FROM chat_sessions WHERE id = $1`, [fx.chat.s]), 'none', email)
      assert.equal(await attempt(c, `DELETE FROM chat_messages WHERE session_id = $1`, [fx.chat.s]), 'none', email)
      assert.equal(await attempt(c, `DELETE FROM chat_decks WHERE session_id = $1`, [fx.chat.s]), 'none', email)
    })
  }
})

test('the live set functions are computed once per statement however many rows the statement touches (an operation count, not time)', { skip: SKIP }, async () => {
  const calls = async (n) => {
    await app.query('BEGIN')
    try {
      await app.query(`SELECT pg_stat_clear_snapshot()`)
      await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', 'off', true), set_config('app.user_groups', '[]', true)`, [EDITOR])
      for (let i = 0; i < n; i++) await app.query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', 'bulk')`, [fx.chat.s])
      const before = (await app.query(`SELECT coalesce(sum(calls), 0)::int AS n FROM pg_stat_xact_user_functions WHERE funcname = 'aip_my_live_session_ids'`)).rows[0].n
      await app.query(`UPDATE chat_messages SET variant_group = id WHERE session_id = $1 AND sent_by = $2`, [fx.chat.s, EDITOR])
      const afterN = (await app.query(`SELECT coalesce(sum(calls), 0)::int AS n FROM pg_stat_xact_user_functions WHERE funcname = 'aip_my_live_session_ids'`)).rows[0].n
      return afterN - before
    } finally {
      await app.query('ROLLBACK')
    }
  }
  const few = await calls(3)
  const many = await calls(40)
  assert.ok(few >= 1, 'the policy asked')
  assert.ok(many <= few + 1, `the update of 40 rows asks as often as the update of 3 (${few} vs ${many}): one InitPlan per statement`)
})
