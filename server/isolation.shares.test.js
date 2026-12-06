// Shares under row-level security (ui-polish-r3 SH5, migration 0027_shares), proven AT THE DATABASE: every check below is raw
// SQL sent by the app role (ai_prism_app: not the owner, no BYPASSRLS, scripts/ci/pg-roles.sql) with the transaction identity set
// exactly as server/db/pool.js withTx sets it. No app code runs, so a pass means the policies alone keep the data apart.
//
// Proven (the design's matrix, section 2 "Testability"):
//   - snapshot shares: a recipient reads the `shares` row (and only while it is valid) and NOTHING of the source chat; the roster is
//     visible to a recipient; D87: a snapshot recipient is always `view` (a trigger refuses any other role, for the owner too) and
//     only the OWNER adds or removes snapshot recipients;
//   - live shares (dormant until the admin switches `live` on): view / edit / manage read every table of the chat; edit posts
//     (message, tool call, ledger row, artifact); only manage rewrites history and the chat's settings; a share that is expired,
//     revoked, whose mode or kind is switched off, or whose recipient is not the caller opens nothing;
//   - a live share of a project chat is refused (D88; the project gate); a snapshot share of a project chat needs project manage+;
//   - artifact shares: one artifact, not its siblings; the restrictive delete gate: only the chat's owner deletes an artifact,
//     a live editor who created the row included;
//   - recipients: manage adds up to manage on a live share, edit/view add nothing, leaving is allowed, nobody un-revokes a share
//     or rewrites its snapshot / mode / token;
//   - no identity, a malformed group list and the admin flag open nothing (no implicit admin access);
//   - the live set functions are computed once per statement (a function-call count, never time).
//
//   node --test server/isolation.shares.test.js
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
const who = (n) => `sh5-${n}-${stamp}@test.invalid`
const OWNER = who('owner')
const VIEWER = who('view') // view on the live share, recipient of the snapshot
const EDITOR = who('edit')
const MANAGER = who('manage')
const GROUPIE = who('groupie') // recipient through a group
const OUTSIDER = who('outsider')
const STRANGER = who('stranger') // never a recipient of anything
const PM = who('pmanage') // project manage
const PV = who('pview') // project view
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

let DB
let raw // superuser on the scratch database: fixtures and ground truth, no RLS
let app // the app role: every assertion goes through it
const fx = {}

before(async () => {
  if (SKIP) return
  const name = `sh5_db_${stamp}`
  await superuser(`CREATE DATABASE ${name}`)
  createdDbs.push(name)
  DB = name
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
  // function calls are counted per database, so the bound app role needs no privilege
  await superuser(`ALTER DATABASE ${name} SET track_functions = 'all'`)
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
const VEC = `[${Array.from({ length: 1024 }, () => 0.1).join(',')}]`
let tokenSeq = 0
const token = () => `T${String(++tokenSeq).padStart(5, '0')}${stamp}`.padEnd(22, 'x').slice(0, 22)

async function setSharing(value) {
  await q(`INSERT INTO app_settings (key, value, updated_by_hash) VALUES ('sharing', $1::jsonb, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(value)])
}
const LIVE_ON = { live: 'on' }

async function seedChat(email, projectId, title) {
  const s = String((await q(`INSERT INTO chat_sessions (user_email, title, model, project_id) VALUES ($1, $2, 'm', $3) RETURNING id`, [email, title, projectId]))[0].id)
  const m = String((await q(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', 'oi') RETURNING id`, [s]))[0].id)
  await q(`INSERT INTO chat_tool_calls (message_id, seq, tool_name, status) VALUES ($1, 0, 't', 'ok')`, [m])
  await q(`INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id) VALUES ($1, 'sp', 'c')`, [s])
  await q(`INSERT INTO chat_compactions (session_id, upto_message_id, content) VALUES ($1, $2, 'x')`, [s, m])
  await q(`INSERT INTO chat_message_embeddings (message_id, session_id, embedding) VALUES ($1, $2, $3::vector)`, [m, s, VEC])
  const deck = String((await q(`INSERT INTO chat_decks (session_id, user_email, title) VALUES ($1, $2, 'deck') RETURNING id`, [s, email]))[0].id)
  const deck2 = String((await q(`INSERT INTO chat_decks (session_id, user_email, title) VALUES ($1, $2, 'deck2') RETURNING id`, [s, email]))[0].id)
  const sheet = String((await q(`INSERT INTO chat_spreadsheets (session_id, user_email, title) VALUES ($1, $2, 'sheet') RETURNING id`, [s, email]))[0].id)
  const doc = String((await q(`INSERT INTO chat_documents (session_id, user_email, title) VALUES ($1, $2, 'doc') RETURNING id`, [s, email]))[0].id)
  const img = String((await q(`INSERT INTO chat_images (session_id, user_email, volume_path) VALUES ($1, $2, '/v/x.png') RETURNING id`, [s, email]))[0].id)
  return { s, m, deck, deck2, sheet, doc, img }
}

/** A share row (fixture, written as the superuser); recipients = [[kind, principal, role]]. */
async function seedShare({ mode = 'live', chat, artifact = null, recipients = [], by = OWNER, expires = '30 days', revoked = false }) {
  const t = token()
  const snapshot = mode === 'snapshot' ? JSON.stringify({ v: 1, messages: [], artifacts: [], images: [] }) : null
  const id = String(
    (
      await q(
        `INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at, revoked_at, snapshot)
         VALUES ($1, $2, $3, $4, $5, $6, 't', $7, CASE WHEN $8::text IS NULL THEN NULL ELSE now() + $8::interval END, $9, $10::jsonb) RETURNING id`,
        [t, mode, artifact ? 'artifact' : 'chat', chat.s, artifact?.[0] ?? null, artifact?.[1] ?? null, by, expires, revoked ? new Date() : null, snapshot]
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
  await q(`INSERT INTO project_members (project_id, kind, principal, role) VALUES ($1, 'user', $2, 'manage'), ($1, 'user', $3, 'view')`, [fx.p, PM, PV])
  fx.chat = await seedChat(OWNER, null, 'chat')
  fx.other = await seedChat(OWNER, null, 'other chat') // shared with nobody
  fx.proj = await seedChat(OWNER, fx.p, 'project chat')
  fx.live = await seedShare({
    chat: fx.chat,
    recipients: [['user', VIEWER, 'view'], ['user', EDITOR, 'edit'], ['user', MANAGER, 'manage'], ['group', GROUP, 'view']],
  })
  fx.snap = await seedShare({ mode: 'snapshot', chat: fx.chat, recipients: [['user', VIEWER, 'view'], ['group', GROUP, 'view']] })
  fx.expired = await seedShare({ chat: fx.other, expires: '-1 hour', recipients: [['user', EDITOR, 'manage']] })
  fx.revoked = await seedShare({ chat: fx.other, revoked: true, recipients: [['user', EDITOR, 'manage']] })
}

/** fn(app) inside a transaction carrying this identity (rolled back). */
async function asIdentity(email, fn, { groups, admin = false, rawGroups } = {}) {
  await app.query('BEGIN')
  try {
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true), set_config('app.user_groups', $3, true)`, [
      email,
      admin ? 'on' : 'off',
      rawGroups ?? JSON.stringify(groups || []),
    ])
    // every statement in a savepoint: a refused one (an assert.rejects) must not abort the rest of the transaction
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
const count = async (c, sql, params = []) => Number((await c.query(`SELECT count(*)::int AS n FROM (${sql}) x`, params)).rows[0].n)

/** What of chat `chat` this transaction can read, table by table. */
async function visibleOf(c, chat) {
  return {
    chat_sessions: await count(c, `SELECT 1 FROM chat_sessions WHERE id = $1`, [chat.s]),
    chat_messages: await count(c, `SELECT 1 FROM chat_messages WHERE session_id = $1`, [chat.s]),
    chat_tool_calls: await count(c, `SELECT 1 FROM chat_tool_calls WHERE message_id = $1`, [chat.m]),
    chat_genie_conversations: await count(c, `SELECT 1 FROM chat_genie_conversations WHERE session_id = $1`, [chat.s]),
    chat_compactions: await count(c, `SELECT 1 FROM chat_compactions WHERE session_id = $1`, [chat.s]),
    chat_message_embeddings: await count(c, `SELECT 1 FROM chat_message_embeddings WHERE session_id = $1`, [chat.s]),
    chat_decks: await count(c, `SELECT 1 FROM chat_decks WHERE session_id = $1`, [chat.s]),
    chat_spreadsheets: await count(c, `SELECT 1 FROM chat_spreadsheets WHERE session_id = $1`, [chat.s]),
    chat_documents: await count(c, `SELECT 1 FROM chat_documents WHERE session_id = $1`, [chat.s]),
    chat_images: await count(c, `SELECT 1 FROM chat_images WHERE session_id = $1`, [chat.s]),
  }
}
// what a live reader sees of the chat: everything but the per-user Genie conversation (the owner's thread; D84) — 1 session,
// 1 message, 1 tool call, 0 genie rows, compaction, embedding, 2 decks, sheet, doc, image
const LIVE_READ = { chat_sessions: 1, chat_messages: 1, chat_tool_calls: 1, chat_genie_conversations: 0, chat_compactions: 1, chat_message_embeddings: 1, chat_decks: 2, chat_spreadsheets: 1, chat_documents: 1, chat_images: 1 }
const NONE = Object.fromEntries(Object.keys(LIVE_READ).map((k) => [k, 0]))
const OWN = { ...LIVE_READ, chat_genie_conversations: 1 }

// ---- the app role and the tables ---------------------------------------------------

test('the app role is bound, and the share tables exist with the design’s columns', { skip: SKIP }, async () => {
  const r = (await app.query(`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`)).rows[0]
  assert.deepEqual(r, { rolsuper: false, rolbypassrls: false })
  const cols = await q(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'ai_prism' AND table_name IN ('shares', 'share_recipients') ORDER BY 1, ordinal_position`)
  const by = (t) => cols.filter((x) => x.table_name === t).map((x) => x.column_name)
  assert.deepEqual(by('shares'), ['id', 'token', 'mode', 'kind', 'session_id', 'artifact_kind', 'artifact_id', 'title', 'created_by', 'created_at', 'expires_at', 'revoked_at', 'include_tool_payloads', 'data_sources', 'snapshot', 'snapshot_bytes'])
  assert.deepEqual(by('share_recipients'), ['share_id', 'kind', 'principal', 'role', 'added_by', 'added_at'])
})

// ---- snapshot: the share row, never the source --------------------------------------

test('snapshot: a recipient (user or group) reads the share row and its roster; a non-recipient reads neither', { skip: SKIP }, async () => {
  for (const [email, groups] of [[VIEWER, []], [GROUPIE, [GROUP]]]) {
    await asIdentity(email, async (c) => {
      assert.equal(await count(c, `SELECT 1 FROM shares WHERE token = $1`, [fx.snap.token]), 1, email)
      assert.equal(await count(c, `SELECT 1 FROM share_recipients WHERE share_id = $1`, [fx.snap.id]), 2, email)
    }, { groups })
  }
  await asIdentity(OUTSIDER, async (c) => {
    assert.equal(await count(c, `SELECT 1 FROM shares WHERE token = $1`, [fx.snap.token]), 0)
    assert.equal(await count(c, `SELECT 1 FROM share_recipients WHERE share_id = $1`, [fx.snap.id]), 0)
    assert.deepEqual(await visibleOf(c, fx.chat), NONE)
  })
})

test('snapshot alone opens nothing of the source: a snapshot recipient with no live share reads the share row only', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER, null, 'snap only')
  const s = await seedShare({ mode: 'snapshot', chat, recipients: [['user', OUTSIDER, 'view']] })
  await asIdentity(OUTSIDER, async (c) => {
    assert.equal(await count(c, `SELECT 1 FROM shares WHERE token = $1`, [s.token]), 1)
    assert.equal((await c.query(`SELECT snapshot FROM shares WHERE token = $1`, [s.token])).rows[0].snapshot.v, 1)
    assert.deepEqual(await visibleOf(c, chat), NONE)
    assert.equal(await count(c, `SELECT 1 FROM share_recipients WHERE share_id = $1`, [s.id]), 1, 'the roster is visible to a recipient')
  })
})

test('the owner reads every share of hers, expired and revoked ones included; a recipient of an expired or revoked share reads none', { skip: SKIP }, async () => {
  await asIdentity(OWNER, async (c) => {
    for (const s of [fx.live, fx.snap, fx.expired, fx.revoked]) assert.equal(await count(c, `SELECT 1 FROM shares WHERE id = $1`, [s.id]), 1)
  })
  await asIdentity(EDITOR, async (c) => {
    for (const s of [fx.expired, fx.revoked]) {
      assert.equal(await count(c, `SELECT 1 FROM shares WHERE id = $1`, [s.id]), 0)
      assert.equal(await count(c, `SELECT 1 FROM share_recipients WHERE share_id = $1`, [s.id]), 0)
    }
    assert.deepEqual(await visibleOf(c, fx.other), NONE, 'the chat behind the expired and the revoked share')
  })
})

test('no identity, a malformed group list and the admin flag open no share and no source', { skip: SKIP }, async () => {
  for (const [email, groups] of [['', [GROUP]], ['nobody-here', []]]) {
    await asIdentity(email, async (c) => {
      assert.equal(await count(c, `SELECT 1 FROM shares`), 0)
      assert.equal(await count(c, `SELECT 1 FROM share_recipients`), 0)
      assert.deepEqual(await visibleOf(c, fx.chat), NONE)
    }, { groups, admin: true })
  }
  for (const bad of ['not json', '{"a":1}', '"x"', '[1,2]', 'null']) {
    await asIdentity(GROUPIE, async (c) => {
      assert.equal(await count(c, `SELECT 1 FROM shares`), 0, bad)
      assert.deepEqual(await visibleOf(c, fx.chat), NONE, bad)
    }, { rawGroups: bad })
  }
  await asIdentity(STRANGER, async (c) => assert.equal(await count(c, `SELECT 1 FROM shares`), 0), { admin: true })
  // a group recipient needs the group in app.user_groups (SCIM failed → none)
  await asIdentity(GROUPIE, async (c) => assert.deepEqual(await visibleOf(c, fx.chat), NONE), { groups: [] })
  await asIdentity(GROUPIE, async (c) => assert.deepEqual(await visibleOf(c, fx.chat), LIVE_READ), { groups: [GROUP.toUpperCase()] })
})

// ---- live reads ----------------------------------------------------------------------

test('live: view, edit and manage (and a group) read every table of the chat; the owner reads her own; a non-recipient nothing', { skip: SKIP }, async () => {
  for (const email of [VIEWER, EDITOR, MANAGER]) await asIdentity(email, async (c) => assert.deepEqual(await visibleOf(c, fx.chat), LIVE_READ, email))
  await asIdentity(GROUPIE, async (c) => assert.deepEqual(await visibleOf(c, fx.chat), LIVE_READ), { groups: [GROUP] })
  await asIdentity(OWNER, async (c) => assert.deepEqual(await visibleOf(c, fx.chat), OWN))
  await asIdentity(OUTSIDER, async (c) => assert.deepEqual(await visibleOf(c, fx.chat), NONE))
  // another chat of the owner, not shared: nothing, even for the editor
  await asIdentity(EDITOR, async (c) => assert.deepEqual(await visibleOf(c, fx.other), NONE))
})

test('live is dormant until switched on, and closes at once when switched off, per mode and per kind', { skip: SKIP }, async () => {
  const reads = async (email, groups) => asIdentity(email, async (c) => (await visibleOf(c, fx.chat)).chat_messages, { groups })
  try {
    for (const off of [{}, { live: 'off' }, { live: 'on', chats: 'off' }, { live: 'garbage' }]) {
      await setSharing(off)
      assert.equal(await reads(EDITOR), 0, JSON.stringify(off))
    }
    await setSharing({ live: 'on' })
    assert.equal(await reads(EDITOR), 1)
    // the snapshot switch does not touch live, and the live switch does not touch the snapshot row
    await setSharing({ live: 'on', snapshot: 'off' })
    assert.equal(await reads(EDITOR), 1)
    await asIdentity(VIEWER, async (c) => assert.equal(await count(c, `SELECT 1 FROM shares WHERE id = $1`, [fx.snap.id]), 0))
    await setSharing({ live: 'off' })
    await asIdentity(VIEWER, async (c) => assert.equal(await count(c, `SELECT 1 FROM shares WHERE id = $1`, [fx.snap.id]), 1))
  } finally {
    await setSharing(LIVE_ON)
  }
})

// ---- live writes ---------------------------------------------------------------------

test('live view posts nothing; live edit posts a message, a tool call, a ledger row and an artifact under her own name', { skip: SKIP }, async () => {
  await asIdentity(VIEWER, async (c) => {
    await assert.rejects(c.query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', 'x')`, [fx.chat.s]), /row-level security/)
  })
  await asIdentity(VIEWER, async (c) => {
    await assert.rejects(c.query(`INSERT INTO usage_ledger (user_email, session_id, kind, model) VALUES ($1, $2, 'chat', 'm')`, [VIEWER, fx.chat.s]), /row-level security/)
  })
  for (const email of [EDITOR, MANAGER]) {
    await asIdentity(email, async (c) => {
      const m = (await c.query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', 'eu') RETURNING id`, [fx.chat.s])).rows[0].id
      await c.query(`INSERT INTO chat_tool_calls (message_id, seq, tool_name, status) VALUES ($1, 0, 't', 'ok')`, [m])
      await c.query(`INSERT INTO usage_ledger (user_email, session_id, kind, model, cost_usd) VALUES ($1, $2, 'chat', 'm', 1)`, [email, fx.chat.s])
      await c.query(`INSERT INTO chat_documents (session_id, user_email, title, markdown) VALUES ($1, $2, 'd', 'x')`, [fx.chat.s, email])
      await c.query(`INSERT INTO chat_genie_conversations (session_id, space_id, conversation_id, user_email) VALUES ($1, 'sp2', 'c', $2)`, [fx.chat.s, email])
      // never under someone else's name
      await assert.rejects(c.query(`INSERT INTO usage_ledger (user_email, session_id, kind, model) VALUES ($1, $2, 'chat', 'm')`, [OWNER, fx.chat.s]), /row-level security/)
    })
  }
  // a chat that is not shared, and a share that is not valid
  await asIdentity(EDITOR, async (c) => {
    await assert.rejects(c.query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', 'x')`, [fx.other.s]), /row-level security/)
  })
  await asIdentity(OUTSIDER, async (c) => {
    await assert.rejects(c.query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', 'x')`, [fx.chat.s]), /row-level security/)
  })
})

test('live: only manage rewrites history and the chat’s settings; edit and view cannot; nobody changes project_id or user_email but the creator', { skip: SKIP }, async () => {
  for (const email of [VIEWER, EDITOR]) {
    await asIdentity(email, async (c) => {
      assert.equal((await c.query(`UPDATE chat_messages SET content = 'x' WHERE session_id = $1`, [fx.chat.s])).rowCount, 0, email)
      assert.equal((await c.query(`DELETE FROM chat_messages WHERE session_id = $1`, [fx.chat.s])).rowCount, 0, email)
    })
  }
  // 0030 (SH7, F1): a viewer's UPDATE matches no row; an editor's matches (every turn writes updated_at) but the guard refuses her title
  await asIdentity(VIEWER, async (c) => assert.equal((await c.query(`UPDATE chat_sessions SET title = 'x' WHERE id = $1`, [fx.chat.s])).rowCount, 0))
  await asIdentity(EDITOR, async (c) => {
    await assert.rejects(c.query(`UPDATE chat_sessions SET title = 'x' WHERE id = $1`, [fx.chat.s]), /may not change/)
    assert.equal((await c.query(`UPDATE chat_sessions SET updated_at = now() WHERE id = $1`, [fx.chat.s])).rowCount, 1)
  })
  await asIdentity(MANAGER, async (c) => {
    assert.equal((await c.query(`UPDATE chat_messages SET content = 'x' WHERE session_id = $1`, [fx.chat.s])).rowCount, 1)
    assert.equal((await c.query(`UPDATE chat_sessions SET title = 'x' WHERE id = $1`, [fx.chat.s])).rowCount, 1)
    await assert.rejects(c.query(`UPDATE chat_sessions SET user_email = $2 WHERE id = $1`, [fx.chat.s, MANAGER]), /user_email/)
    await assert.rejects(c.query(`UPDATE chat_sessions SET project_id = $2 WHERE id = $1`, [fx.chat.s, fx.p]), /(row-level security|creator)/)
    assert.equal((await c.query(`DELETE FROM chat_sessions WHERE id = $1`, [fx.chat.s])).rowCount, 0, 'only the owner deletes the chat')
  })
  await asIdentity(OWNER, async (c) => assert.equal((await c.query(`UPDATE chat_sessions SET title = 'dono' WHERE id = $1`, [fx.chat.s])).rowCount, 1))
})

// ---- artifacts -----------------------------------------------------------------------

test('an artifact share opens that artifact only, never its siblings or the chat; live edit updates it, view does not', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER, null, 'artifact chat')
  const one = await seedShare({ chat, artifact: ['deck', chat.deck], recipients: [['user', VIEWER, 'view'], ['user', EDITOR, 'edit']] })
  await asIdentity(VIEWER, async (c) => {
    assert.equal(await count(c, `SELECT 1 FROM chat_decks WHERE id = $1`, [chat.deck]), 1)
    assert.equal(await count(c, `SELECT 1 FROM chat_decks WHERE id = $1`, [chat.deck2]), 0, 'a sibling deck')
    assert.equal(await count(c, `SELECT 1 FROM chat_spreadsheets WHERE id = $1`, [chat.sheet]), 0, 'another kind')
    assert.equal(await count(c, `SELECT 1 FROM chat_messages WHERE session_id = $1`, [chat.s]), 0, 'the chat itself')
    assert.equal((await c.query(`UPDATE chat_decks SET title = 'x' WHERE id = $1`, [chat.deck])).rowCount, 0)
  })
  await asIdentity(EDITOR, async (c) => {
    assert.equal((await c.query(`UPDATE chat_decks SET title = 'editado' WHERE id = $1`, [chat.deck])).rowCount, 1)
    assert.equal((await c.query(`UPDATE chat_decks SET title = 'x' WHERE id = $1`, [chat.deck2])).rowCount, 0, 'a sibling')
    assert.equal((await c.query(`UPDATE chat_decks SET title = 'x' WHERE id = $1`, [chat.deck])).rowCount, 1)
    await assert.rejects(c.query(`UPDATE chat_decks SET user_email = $2 WHERE id = $1`, [chat.deck, EDITOR]), /(row-level security|cannot change)/)
    await assert.rejects(c.query(`UPDATE chat_decks SET session_id = $2 WHERE id = $1`, [chat.deck, fx.other.s]), /(row-level security|cannot change)/)
  })
  // an expired artifact share opens nothing
  const old = await seedShare({ chat, artifact: ['spreadsheet', chat.sheet], recipients: [['user', OUTSIDER, 'manage']], expires: '-1 minute' })
  await asIdentity(OUTSIDER, async (c) => assert.equal(await count(c, `SELECT 1 FROM chat_spreadsheets WHERE id = $1`, [chat.sheet]), 0))
  assert.ok(old.id)
})

test('the delete gate: only the chat’s owner deletes an artifact; a live editor who created the row cannot; the owner may update every artifact of her chat', { skip: SKIP }, async () => {
  let made
  await asIdentity(EDITOR, async (c) => {
    made = (await c.query(`INSERT INTO chat_documents (session_id, user_email, title, markdown) VALUES ($1, $2, 'mine', 'x') RETURNING id`, [fx.chat.s, EDITOR])).rows[0].id
    assert.equal((await c.query(`DELETE FROM chat_documents WHERE id = $1`, [made])).rowCount, 0, 'the creator is not the owner')
    assert.equal((await c.query(`DELETE FROM chat_decks WHERE id = $1`, [fx.chat.deck])).rowCount, 0)
  })
  const doc = String((await q(`INSERT INTO chat_documents (session_id, user_email, title) VALUES ($1, $2, 'by editor') RETURNING id`, [fx.chat.s, EDITOR]))[0].id)
  await asIdentity(OWNER, async (c) => {
    assert.equal((await c.query(`UPDATE chat_documents SET title = 'dono' WHERE id = $1`, [doc])).rowCount, 1, 'an editor’s artifact, updated by the chat’s owner')
    assert.equal((await c.query(`DELETE FROM chat_documents WHERE id = $1`, [doc])).rowCount, 1)
    for (const [t, id] of [['chat_decks', fx.chat.deck2], ['chat_spreadsheets', fx.chat.sheet], ['chat_images', fx.chat.img]]) {
      assert.equal((await c.query(`DELETE FROM ${t} WHERE id = $1`, [id])).rowCount, 1, t)
    }
  })
  // a project chat: a member who created an artifact cannot delete it either (the chat's owner does)
  const pdoc = String((await q(`INSERT INTO chat_documents (session_id, user_email, title) VALUES ($1, $2, 'by pm') RETURNING id`, [fx.proj.s, PM]))[0].id)
  await asIdentity(PM, async (c) => assert.equal((await c.query(`DELETE FROM chat_documents WHERE id = $1`, [pdoc])).rowCount, 0))
  await asIdentity(OWNER, async (c) => assert.equal((await c.query(`DELETE FROM chat_documents WHERE id = $1`, [pdoc])).rowCount, 1))
})

test('deleting an artifact deletes the shares of that artifact (snapshot and live), and deleting the chat deletes every share of it', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER, null, 'to delete')
  const a = await seedShare({ chat, artifact: ['deck', chat.deck], recipients: [['user', VIEWER, 'view']] })
  const b = await seedShare({ mode: 'snapshot', chat, artifact: ['deck', chat.deck], recipients: [['user', VIEWER, 'view']] })
  const keep = await seedShare({ chat, artifact: ['deck', chat.deck2], recipients: [['user', VIEWER, 'view']] })
  await asIdentity(OWNER, async (c) => {
    await c.query(`DELETE FROM chat_decks WHERE id = $1`, [chat.deck])
    assert.equal(await count(c, `SELECT 1 FROM shares WHERE id = ANY($1)`, [[a.id, b.id]]), 0)
    assert.equal(await count(c, `SELECT 1 FROM shares WHERE id = $1`, [keep.id]), 1)
    await c.query(`DELETE FROM chat_sessions WHERE id = $1`, [chat.s])
    assert.equal(await count(c, `SELECT 1 FROM shares WHERE id = $1`, [keep.id]), 0)
  })
})

// ---- creating shares ----------------------------------------------------------------

const insertShare = (c, { mode = 'snapshot', chat, by, artifact = null }) =>
  c.query(
    `INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at, snapshot)
     VALUES ($1, $2, $3, $4, $5, $6, 't', $7, now() + interval '7 days', $8::jsonb) RETURNING id`,
    [token(), mode, artifact ? 'artifact' : 'chat', chat.s, artifact?.[0] ?? null, artifact?.[1] ?? null, by, mode === 'snapshot' ? '{"v":1}' : null]
  )

test('creating: the owner of the source, as herself; not on another user’s chat, not under another name, not an artifact of another chat', { skip: SKIP }, async () => {
  await asIdentity(OWNER, async (c) => {
    assert.equal((await insertShare(c, { chat: fx.other, by: OWNER })).rows.length, 1)
    assert.equal((await insertShare(c, { mode: 'live', chat: fx.other, by: OWNER })).rows.length, 1)
    assert.equal((await insertShare(c, { chat: fx.chat, by: OWNER, artifact: ['deck', fx.chat.deck] })).rows.length, 1)
  })
  await asIdentity(OUTSIDER, async (c) => {
    await assert.rejects(insertShare(c, { chat: fx.other, by: OUTSIDER }), /row-level security/)
  })
  await asIdentity(OUTSIDER, async (c) => {
    await assert.rejects(insertShare(c, { chat: fx.other, by: OWNER }), /row-level security/)
  })
  // a live editor can read the chat but is not its owner: no share of it
  await asIdentity(EDITOR, async (c) => {
    await assert.rejects(insertShare(c, { chat: fx.chat, by: EDITOR }), /row-level security/)
  })
  // an artifact id that belongs to another chat of the owner
  await asIdentity(OWNER, async (c) => {
    await assert.rejects(insertShare(c, { chat: fx.chat, by: OWNER, artifact: ['deck', fx.other.deck] }), /row-level security/)
  })
})

test('creating while the mode or the kind is switched off is refused by the database too', { skip: SKIP }, async () => {
  try {
    await setSharing({ live: 'off' })
    await asIdentity(OWNER, async (c) => {
      await assert.rejects(insertShare(c, { mode: 'live', chat: fx.other, by: OWNER }), /row-level security/)
      assert.equal((await insertShare(c, { chat: fx.other, by: OWNER })).rows.length, 1)
    })
    await setSharing({ live: 'on', snapshot: 'off' })
    await asIdentity(OWNER, async (c) => {
      await assert.rejects(insertShare(c, { chat: fx.other, by: OWNER }), /row-level security/)
    })
    await setSharing({ live: 'on', artifacts: 'off' })
    await asIdentity(OWNER, async (c) => {
      await assert.rejects(insertShare(c, { chat: fx.chat, by: OWNER, artifact: ['deck', fx.chat.deck] }), /row-level security/)
    })
  } finally {
    await setSharing(LIVE_ON)
  }
})

test('D88: a live share of a project chat is refused, even by the project owner; a snapshot of it needs project manage+', { skip: SKIP }, async () => {
  await asIdentity(OWNER, async (c) => {
    // refused by the lock trigger of 0030 (use_project_membership) before the insert policy is even asked (row-level security): either is the database saying no
    await assert.rejects(insertShare(c, { mode: 'live', chat: fx.proj, by: OWNER }), /(row-level security|use_project_membership)/)
    assert.equal((await insertShare(c, { chat: fx.proj, by: OWNER })).rows.length, 1)
  })
  await asIdentity(PM, async (c) => {
    await assert.rejects(insertShare(c, { mode: 'live', chat: fx.proj, by: PM }), /(row-level security|use_project_membership)/)
    assert.equal((await insertShare(c, { chat: fx.proj, by: PM })).rows.length, 1, 'a project manager snapshots a project chat')
  })
  await asIdentity(PV, async (c) => {
    await assert.rejects(insertShare(c, { chat: fx.proj, by: PV }), /row-level security/)
  })
  await asIdentity(OUTSIDER, async (c) => {
    await assert.rejects(insertShare(c, { chat: fx.proj, by: OUTSIDER }), /row-level security/)
  })
})

// ---- guards on the share row --------------------------------------------------------

test('a share changes only its expiry and its revocation, and only by its owner; mode, snapshot, token and source never change; revoking is one way', { skip: SKIP }, async () => {
  await asIdentity(OWNER, async (c) => {
    assert.equal((await c.query(`UPDATE shares SET expires_at = now() + interval '40 days' WHERE id = $1`, [fx.live.id])).rowCount, 1)
    for (const set of [`mode = 'snapshot'`, `token = 'abcdefghijklmnopqrstuv'`, `title = 'x'`, `created_by = '${OUTSIDER}'`, `session_id = ${fx.other.s}`, `include_tool_payloads = true`, `snapshot = '{"v":1}'::jsonb`]) {
      await assert.rejects(c.query(`UPDATE shares SET ${set} WHERE id = $1`, [fx.live.id]), /(shares|share)/, set)
    }
    await assert.rejects(c.query(`UPDATE shares SET snapshot = '{"v":1,"x":1}'::jsonb WHERE id = $1`, [fx.snap.id]), /./)
    assert.equal((await c.query(`UPDATE shares SET revoked_at = now() WHERE id = $1`, [fx.live.id])).rowCount, 1)
    await assert.rejects(c.query(`UPDATE shares SET revoked_at = NULL WHERE id = $1`, [fx.live.id]), /revoke/)
  })
  for (const email of [MANAGER, EDITOR, VIEWER, OUTSIDER]) {
    await asIdentity(email, async (c) => {
      assert.equal((await c.query(`UPDATE shares SET revoked_at = now() WHERE id = $1`, [fx.live.id])).rowCount, 0, email)
      assert.equal((await c.query(`UPDATE shares SET expires_at = now() + interval '90 days' WHERE id = $1`, [fx.live.id])).rowCount, 0, email)
      assert.equal((await c.query(`DELETE FROM shares WHERE id = $1`, [fx.live.id])).rowCount, 0, email)
    })
  }
  await asIdentity(OWNER, async (c) => assert.equal((await c.query(`DELETE FROM shares WHERE id = $1`, [fx.snap.id])).rowCount, 1))
})

// ---- recipients ---------------------------------------------------------------------

const addRecipient = (c, shareId, principal, role, by) =>
  c.query(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, $3, $4)`, [shareId, principal, role, by])

test('live recipients: the owner and a manage add up to manage; edit and view add nothing; a manage cannot add on a share she cannot see', { skip: SKIP }, async () => {
  const s = await seedShare({ chat: await seedChat(OWNER, null, 'roster'), recipients: [['user', VIEWER, 'view'], ['user', EDITOR, 'edit'], ['user', MANAGER, 'manage']] })
  await asIdentity(OWNER, async (c) => {
    await addRecipient(c, s.id, who('n1'), 'edit', OWNER)
    await addRecipient(c, s.id, who('n2'), 'manage', OWNER)
  })
  await asIdentity(MANAGER, async (c) => {
    await addRecipient(c, s.id, who('n3'), 'view', MANAGER)
    await addRecipient(c, s.id, who('n4'), 'manage', MANAGER)
    await assert.rejects(addRecipient(c, s.id, who('n5'), 'owner', MANAGER), /(check|violates)/)
    await assert.rejects(addRecipient(c, s.id, who('n6'), 'view', OWNER), /row-level security/, 'added_by is the caller')
    assert.equal((await c.query(`UPDATE share_recipients SET role = 'view' WHERE share_id = $1 AND principal = $2`, [s.id, EDITOR])).rowCount, 1)
    assert.equal((await c.query(`DELETE FROM share_recipients WHERE share_id = $1 AND principal = $2`, [s.id, VIEWER])).rowCount, 1)
  })
  for (const email of [EDITOR, VIEWER]) {
    await asIdentity(email, async (c) => {
      await assert.rejects(addRecipient(c, s.id, who('n7'), 'view', email), /row-level security/, email)
      assert.equal((await c.query(`DELETE FROM share_recipients WHERE share_id = $1 AND principal = $2`, [s.id, MANAGER])).rowCount, 0, email)
      assert.equal((await c.query(`UPDATE share_recipients SET role = 'manage' WHERE share_id = $1 AND principal = $2`, [s.id, email])).rowCount, 0, email)
    })
  }
  await asIdentity(OUTSIDER, async (c) => {
    await assert.rejects(addRecipient(c, s.id, OUTSIDER, 'manage', OUTSIDER), /row-level security/)
  })
  // leaving: a recipient removes her own row, and only hers
  await asIdentity(EDITOR, async (c) => {
    assert.equal((await c.query(`DELETE FROM share_recipients WHERE share_id = $1 AND kind = 'user' AND principal = $2`, [s.id, EDITOR])).rowCount, 1)
  })
})

test('D87: a snapshot has view recipients only (a trigger, for the owner too), and only its owner adds or removes them', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER, null, 'snapshot roster')
  const s = await seedShare({ mode: 'snapshot', chat, recipients: [['user', VIEWER, 'view']] })
  await asIdentity(OWNER, async (c) => {
    await addRecipient(c, s.id, who('s1'), 'view', OWNER)
    for (const role of ['edit', 'manage']) await assert.rejects(addRecipient(c, s.id, who(`s-${role}`), role, OWNER), /snapshot/, role)
    await assert.rejects(c.query(`UPDATE share_recipients SET role = 'edit' WHERE share_id = $1 AND principal = $2`, [s.id, VIEWER]), /snapshot/)
  })
  // the owner cannot be bypassed from the superuser path either: the trigger is not a policy
  await assert.rejects(q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, 'edit', 'x')`, [s.id, who('s2')]), /snapshot/)
  await asIdentity(VIEWER, async (c) => {
    await assert.rejects(addRecipient(c, s.id, who('s3'), 'view', VIEWER), /row-level security/, 'a snapshot recipient adds nobody')
    assert.equal((await c.query(`DELETE FROM share_recipients WHERE share_id = $1 AND principal <> $2`, [s.id, VIEWER])).rowCount, 0)
  })
  await asIdentity(OWNER, async (c) => assert.equal((await c.query(`DELETE FROM share_recipients WHERE share_id = $1 AND principal = $2`, [s.id, VIEWER])).rowCount, 1))
  const again = await seedShare({ mode: 'snapshot', chat, recipients: [['user', VIEWER, 'view']] })
  await asIdentity(VIEWER, async (c) => {
    assert.equal((await c.query(`DELETE FROM share_recipients WHERE share_id = $1 AND principal = $2`, [again.id, VIEWER])).rowCount, 1, 'leaving is allowed')
  })
})

test('the role CHECK has no owner and the principal is lowercase and bounded', { skip: SKIP }, async () => {
  await assert.rejects(q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', 'x@y.z', 'owner', 'x')`, [fx.live.id]), /check/)
  await assert.rejects(q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', 'UPPER@y.z', 'view', 'x')`, [fx.live.id]), /check/)
  await assert.rejects(q(`INSERT INTO shares (token, mode, kind, session_id, title, created_by, expires_at) VALUES ('short', 'live', 'chat', $1, 't', 'a@b.c', now())`, [fx.chat.s]), /check/)
  await assert.rejects(q(`INSERT INTO shares (token, mode, kind, session_id, title, created_by, expires_at, snapshot) VALUES ($1, 'live', 'chat', $2, 't', 'a@b.c', now(), '{}')`, [token(), fx.chat.s]), /check/, 'a live share carries no snapshot')
  await assert.rejects(q(`INSERT INTO shares (token, mode, kind, session_id, title, created_by, expires_at) VALUES ($1, 'snapshot', 'chat', $2, 't', 'a@b.c', now())`, [token(), fx.chat.s]), /check/, 'a snapshot carries one')
})

// ---- the sweep ---------------------------------------------------------------------

test('retention: the maintenance identity deletes shares 7 days after expiry or revocation and nothing else', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER, null, 'sweep')
  const stale = await seedShare({ chat, expires: '-8 days', recipients: [['user', VIEWER, 'view']] })
  const fresh = await seedShare({ chat, expires: '-1 day' })
  const live = await seedShare({ chat })
  await app.query('BEGIN')
  try {
    await app.query(`SELECT set_config('app.user_email', '', true), set_config('app.maintenance', 'on', true)`)
    assert.equal((await app.query(`DELETE FROM shares WHERE id = ANY($1)`, [[stale.id, fresh.id, live.id]])).rowCount, 1)
    assert.equal((await app.query(`DELETE FROM chat_messages WHERE session_id = $1`, [chat.s])).rowCount, 0)
  } finally {
    await app.query('ROLLBACK')
  }
  await asIdentity(OWNER, async (c) => assert.equal((await c.query(`DELETE FROM shares WHERE id = $1`, [stale.id])).rowCount, 1))
})

// ---- the set form (ADR 0016) -------------------------------------------------------

test('the live set functions are computed once per statement, whatever the number of rows', { skip: SKIP }, async () => {
  const calls = async (n) => {
    const chat = await seedChat(OWNER, null, `many ${n}`)
    await seedShare({ chat, recipients: [['user', EDITOR, 'edit']] })
    for (let i = 0; i < n; i++) await q(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', 'm')`, [chat.s])
    const read = async (c) => {
      await c.query(`SELECT pg_stat_clear_snapshot()`)
      // aip_share_valid runs once per SHARE inside the set function (it grows with the shares, not with the rows read): not compared
      const r = await c.query(`SELECT funcname, calls::int AS calls FROM pg_stat_xact_user_functions WHERE funcname IN ('aip_my_live_session_ids', 'aip_share_rank')`)
      return Object.fromEntries(r.rows.map((x) => [x.funcname, x.calls]))
    }
    return asIdentity(EDITOR, async (c) => {
      const before = await read(c)
      await c.query(`SELECT id FROM chat_messages WHERE session_id = $1 ORDER BY id`, [chat.s])
      const after = await read(c)
      return { set: (after.aip_my_live_session_ids || 0) - (before.aip_my_live_session_ids || 0), rank: (after.aip_share_rank || 0) - (before.aip_share_rank || 0) }
    })
  }
  const few = await calls(5)
  const many = await calls(60)
  assert.deepEqual(few, { set: 1, rank: 0 }, 'the set function ran once for the statement and no per-row rank call')
  assert.deepEqual(many, few, 'the same calls at 5 and at 60 messages')
})

// ---- never expires (w1-share, migration 0031: expires_at NULL) -------------------------

test('a share with expires_at NULL never expires: its recipient reads it and the chat, a non-recipient nothing, a revoked one is dead, retention keeps it', { skip: SKIP }, async () => {
  const chat = await seedChat(OWNER, null, 'never')
  const live = await seedShare({ chat, expires: null, recipients: [['user', EDITOR, 'edit'], ['group', GROUP, 'view']] })
  const snap = await seedShare({ mode: 'snapshot', chat, expires: null, recipients: [['user', VIEWER, 'view']] })
  const dead = await seedShare({ chat: await seedChat(OWNER, null, 'never revoked'), expires: null, revoked: true, recipients: [['user', EDITOR, 'manage']] })
  await asIdentity(EDITOR, async (c) => {
    assert.equal(await count(c, `SELECT 1 FROM shares WHERE id = $1`, [live.id]), 1)
    assert.deepEqual(await visibleOf(c, chat), LIVE_READ, 'a live NULL-expiry share opens the chat')
    assert.equal(await count(c, `SELECT 1 FROM shares WHERE id = $1`, [dead.id]), 0, 'revoked: dead whatever its expiry')
  })
  await asIdentity(GROUPIE, async (c) => assert.deepEqual(await visibleOf(c, chat), LIVE_READ), { groups: [GROUP] })
  await asIdentity(VIEWER, async (c) => {
    assert.equal(await count(c, `SELECT 1 FROM shares WHERE id = $1`, [snap.id]), 1)
    assert.deepEqual(await visibleOf(c, chat), NONE, 'a snapshot opens the share row only')
  })
  await asIdentity(STRANGER, async (c) => {
    for (const s of [live, snap, dead]) assert.equal(await count(c, `SELECT 1 FROM shares WHERE id = $1`, [s.id]), 0)
    assert.deepEqual(await visibleOf(c, chat), NONE)
  })
  await asIdentity(OWNER, async (c) => {
    for (const s of [live, snap, dead]) assert.equal(await count(c, `SELECT 1 FROM shares WHERE id = $1`, [s.id]), 1)
  })
  // a live NULL-expiry share keeps a chat out of a project, like any live share (F2 trigger)
  const pn = String((await q(`INSERT INTO projects (name, created_by) VALUES ('Pn', $1) RETURNING id`, [OWNER]))[0].id)
  await asIdentity(OWNER, async (c) => {
    const p = pn
    await assert.rejects(c.query(`UPDATE chat_sessions SET project_id = $1 WHERE id = $2`, [p, chat.s]), /live_shared|live share/)
  })
  // the retention sweep never takes a share that has no expiry and is not revoked
  await app.query('BEGIN')
  try {
    await app.query(`SELECT set_config('app.user_email', '', true), set_config('app.maintenance', 'on', true)`)
    assert.equal((await app.query(`DELETE FROM shares WHERE id = ANY($1)`, [[live.id, snap.id]])).rowCount, 0)
  } finally {
    await app.query('ROLLBACK')
  }
  // the creator may set an expiry on it and clear it again
  await asIdentity(OWNER, async (c) => {
    assert.equal((await c.query(`UPDATE shares SET expires_at = now() + interval '1 hour' WHERE id = $1`, [live.id])).rowCount, 1)
    assert.equal((await c.query(`UPDATE shares SET expires_at = NULL WHERE id = $1`, [live.id])).rowCount, 1)
  })
})
