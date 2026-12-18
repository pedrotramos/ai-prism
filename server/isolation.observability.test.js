// The Observability Center's database side, proven AT THE DATABASE (item 28, O2, migration 0047_observability; D6 metadata only).
// Raw SQL as the app role (ai_prism_app: not the owner, no BYPASSRLS), identity and admin flag set as withTx does.
//
//   1-2  the four aip_admin_* functions of 0047 need the admin flag AND an identity: without them, empty / false
//   3    the admin flag alone reads no foreign row of any table carrying aipo_definer_read
//   4    no result column of any aip_admin_* function names content
//   5    activity counts are exact on a 2-user x 2-day fixture (the fail-soft owner-transfer cases of every reader are in rls.test.js: this file's
//        schema owner is a superuser, which no ownership change can lock out)
//   6    list_shares_v2: the nine grants, version numbers, never-expiring = active, status filters, last view, no token / title / snapshot
//   7    revoke_share_v2: one notification with the reason, idempotent, a reason outside 1..500 refused in SQL
//   8    revoking the admin's own share notifies nobody
//
//   node --test server/isolation.observability.test.js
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
const who = (n) => `obs-${n}-${stamp}@test.invalid`
const U1 = who('u1')
const U2 = who('u2')
const ADMIN = who('admin')
const NONADMIN = who('plain')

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
let raw
let app
const fx = {}

before(async () => {
  if (SKIP) return
  const name = `obs_db_${stamp}`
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
let tokenSeq = 0
const token = () => `T${String(++tokenSeq).padStart(5, '0')}${stamp}`.padEnd(22, 'x').slice(0, 22)
const D1 = '2026-03-10'
const D2 = '2026-03-11'
const at = (day, hh) => `${day}T${hh}:00:00Z`

async function session(email, createdAt) {
  return String((await q(`INSERT INTO chat_sessions (user_email, title, model, created_at) VALUES ($1, 'SECRET-CHAT-TITLE', 'm', $2) RETURNING id`, [email, createdAt]))[0].id)
}
async function message(sid, role, createdAt) {
  return String((await q(`INSERT INTO chat_messages (session_id, role, content, created_at) VALUES ($1, $2, 'SECRET-MESSAGE-TEXT', $3) RETURNING id`, [sid, role, createdAt]))[0].id)
}
const toolCall = (mid, name, status, createdAt) =>
  q(`INSERT INTO chat_tool_calls (message_id, seq, tool_name, status, arguments, result, created_at) VALUES ($1, 1, $2, $3, '{"q":"SECRET-ARGS"}', 'SECRET-RESULT', $4)`, [mid, name, status, createdAt])
const ledger = (email, sid, kind, model, p, c, cost, createdAt) =>
  q(`INSERT INTO usage_ledger (user_email, session_id, kind, model, prompt_tokens, completion_tokens, cost_usd, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [email, sid, kind, model, p, c, cost, createdAt])
let artifactSeq = 0
async function version(email, kind, artifactId, no, source, sid, createdAt) {
  return String(
    (
      await q(
        `INSERT INTO artifact_versions (artifact_kind, artifact_id, session_id, version_no, title, content, content_bytes, content_sha256, source, created_by, created_at, sealed_at)
         VALUES ($1, $2, $3, $4, 'SECRET-ARTIFACT-TITLE', '{"slides":[]}'::jsonb, 2, $5, $6, $7, $8, $8) RETURNING id`,
        [kind, artifactId, sid, no, `sha-${++artifactSeq}-${stamp}`, source, email, createdAt]
      )
    )[0].id
  )
}
async function seedShare({ mode = 'snapshot', kind = 'chat', artifactKind = null, artifactId = null, sessionId, by, expires = '30 days', revoked = false, snapshot, recipients = [], at: createdAt }) {
  const snap = mode === 'snapshot' ? JSON.stringify(snapshot ?? { v: 1, messages: [{ role: 'user', content: 'SECRET-SNAPSHOT-TEXT' }] }) : null
  const id = String(
    (
      await q(
        `INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, created_at, expires_at, revoked_at, snapshot)
         VALUES ($1, $2, $3, $4, $5, $6, 'SECRET-SHARE-TITLE', $7, coalesce($8::timestamptz, now()), CASE WHEN $9::text = 'never' THEN NULL ELSE now() + $9::text::interval END, $10, $11::jsonb) RETURNING id`,
        [token(), mode, kind, sessionId, artifactKind, artifactId, by, createdAt ?? null, expires, revoked ? new Date() : null, snap]
      )
    )[0].id
  )
  for (const [rkind, principal, role] of recipients) await q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, $2, $3, $4, $5)`, [id, rkind, principal, role, by])
  return id
}

async function seed() {
  // U1, day 1: two chats, three answers, three tool calls (one failed), a deck created and saved (plus a backfill row that is not an action)
  const s1 = await session(U1, at(D1, '09'))
  const s2 = await session(U1, at(D1, '10'))
  fx.s1 = s1
  const m1 = await message(s1, 'assistant', at(D1, '09'))
  await message(s1, 'user', at(D1, '09'))
  await message(s1, 'assistant', at(D1, '11'))
  await message(s2, 'assistant', at(D1, '12'))
  await toolCall(m1, 'genie', 'ok', at(D1, '09'))
  await toolCall(m1, 'genie', 'error', at(D1, '09'))
  await toolCall(m1, 'web_search', 'ok', at(D1, '09'))
  await ledger(U1, s1, 'chat', 'm-a', 100, 50, 0.1, at(D1, '09'))
  await ledger(U1, s1, 'chat', 'm-a', 10, 5, 0.2, at(D1, '11'))
  await ledger(U1, s2, 'chat', 'm-b', 1, 1, null, at(D1, '12'))
  await ledger(U1, s1, 'image', 'img-1', null, null, 0.05, at(D1, '13'))
  await ledger(U1, s1, 'embedding', 'emb-1', 20, 0, 0.01, at(D1, '14'))
  fx.v1 = await version(U1, 'deck', 1, 1, 'chat_create', s1, at(D1, '09'))
  fx.v2 = await version(U1, 'deck', 1, 2, 'studio_save', s1, at(D1, '15'))
  await version(U1, 'deck', 1, 3, 'backfill', s1, at(D1, '16'))
  // U2, day 2: one chat, one answer, one failed tool call, a document
  const s3 = await session(U2, at(D2, '09'))
  const m3 = await message(s3, 'assistant', at(D2, '09'))
  await toolCall(m3, 'genie', 'failed', at(D2, '09'))
  await ledger(U2, s3, 'chat', 'm-a', 7, 3, 0.3, at(D2, '09'))
  await version(U2, 'document', 7, 1, 'chat_create', s3, at(D2, '10'))
  // outside the period: nothing of it may count
  const s0 = await session(U1, at('2026-03-01', '09'))
  await ledger(U1, s0, 'chat', 'm-a', 999, 999, 9, at('2026-03-01', '09'))
  fx.s3 = s3

  // shares: every grant, a never-expiring one, an expired, a revoked
  const t = (n) => at('2026-03-0' + n, '08')
  fx.chatSnap = await seedShare({ sessionId: s1, by: U1, recipients: [['user', U2, 'view']], at: t(1) })
  fx.chatLive = await seedShare({ mode: 'live', sessionId: s1, by: U1, recipients: [['user', U2, 'edit'], ['user', ADMIN, 'manage'], ['group', 'g1', 'view']], at: t(2) })
  fx.artAll = await seedShare({ mode: 'live', kind: 'artifact', artifactKind: 'deck', artifactId: 1, sessionId: s1, by: U1, expires: 'never', recipients: [['user', U2, 'view']], at: t(3) })
  fx.artEdit = await seedShare({ mode: 'live', kind: 'artifact', artifactKind: 'deck', artifactId: 1, sessionId: s1, by: U1, recipients: [['user', U2, 'edit']], at: t(4) })
  fx.artManage = await seedShare({ mode: 'live', kind: 'artifact', artifactKind: 'deck', artifactId: 1, sessionId: s1, by: U1, recipients: [['user', U2, 'manage']], at: t(5) })
  fx.versions = await seedShare({ kind: 'artifact', artifactKind: 'deck', artifactId: 1, sessionId: s1, by: U1, snapshot: { v: 2, manifest: [] }, recipients: [['user', U2, 'view']], at: t(6) })
  await q(`INSERT INTO share_versions (share_id, version_id) VALUES ($1, $2), ($1, $3)`, [fx.versions, fx.v2, fx.v1])
  fx.legacy = await seedShare({ kind: 'artifact', artifactKind: 'document', artifactId: 7, sessionId: s3, by: U2, snapshot: { v: 1, content: 'x' }, recipients: [['user', U1, 'view']], at: t(7) })
  fx.expired = await seedShare({ sessionId: s3, by: U2, expires: '-1 hour', at: t(8) })
  fx.revoked = await seedShare({ sessionId: s3, by: U2, revoked: true, at: t(9) })
  fx.many = await seedShare({ mode: 'live', sessionId: s3, by: U2, at: '2026-03-09T08:00:00Z' })
  await q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) SELECT $1, 'user', 'bulk-' || g || '@test.invalid', 'view', $2 FROM generate_series(1, 51) g`, [fx.many, U2])
  await q(`INSERT INTO admin_audit (actor_hash, action, target, at) VALUES ('h2:aaaaaaaaaaaa', 'share.view', $1, '2026-03-05T10:00:00Z'), ('h2:aaaaaaaaaaaa', 'share.view', $1, '2026-03-06T10:00:00Z')`, [`share:${fx.chatSnap}`])
}

async function asIdentity(email, fn, { admin = false, commit = false } = {}) {
  await app.query('BEGIN')
  let ok = false
  try {
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true), set_config('app.user_groups', '[]', true)`, [email, admin ? 'on' : 'off'])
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
    const out = await fn(guarded)
    ok = true
    return out
  } finally {
    await app.query(commit && ok ? 'COMMIT' : 'ROLLBACK')
  }
}
const asAdmin = (fn, o = {}) => asIdentity(ADMIN, fn, { admin: true, ...o })
const DAYS = `$1::date, $2::date`
const ACT = `SELECT * FROM aip_admin_activity_days(${DAYS}, $3)`
const brk = (c, dim, user = null) => c.query(`SELECT * FROM aip_admin_activity_breakdown($1::date, $2::date, $3, $4)`, [D1, D2, dim, user]).then((r) => r.rows)
const SHARES = `SELECT * FROM aip_admin_list_shares_v2($1, $2::timestamptz, $3::bigint, $4, $5)`
const ids = (rows) => rows.map((x) => String(x.id)).sort()

// ---- 1-2: the flag and the identity ---------------------------------------------------------------------------------------

async function everyFunctionIsEmpty(c) {
  assert.deepEqual((await c.query(ACT, [D1, D2, null])).rows, [])
  for (const dim of ['kind', 'model', 'tool', 'artifact_kind']) assert.deepEqual(await brk(c, dim), [], dim)
  assert.deepEqual((await c.query(SHARES, [50, null, null, 'all', null])).rows, [])
  const r = (await c.query(`SELECT * FROM aip_admin_revoke_share_v2($1, 'because')`, [fx.chatSnap])).rows
  assert.deepEqual(r.map((x) => x.revoked), [false])
}

test('1: with the admin flag OFF every aip_admin_* of 0047 returns empty / false (an identity alone, even the share creator’s, gets nothing)', { skip: SKIP }, async () => {
  for (const email of [NONADMIN, ADMIN, U1]) await asIdentity(email, everyFunctionIsEmpty, { admin: false })
  assert.equal((await q(`SELECT revoked_at FROM shares WHERE id = $1`, [fx.chatSnap]))[0].revoked_at, null, 'nothing was revoked')
})

test('2: with the flag ON and NO identity every aip_admin_* of 0047 returns empty / false', { skip: SKIP }, async () => {
  await asIdentity('', everyFunctionIsEmpty, { admin: true })
})

// ---- 3: the flag alone reads nothing raw ----------------------------------------------------------------------------------

test('3: the admin flag outside a definer function reads only the caller’s OWN rows of every aipo_definer_read table (none of admin_audit)', { skip: SKIP }, async () => {
  const pol = (await q(`SELECT k.relname FROM pg_policy p JOIN pg_class k ON k.oid = p.polrelid WHERE k.relnamespace = 'ai_prism'::regnamespace AND p.polname = 'aipo_definer_read' ORDER BY 1`)).map((x) => x.relname)
  assert.deepEqual(pol, ['admin_audit', 'artifact_versions', 'chat_messages', 'chat_sessions', 'chat_tool_calls', 'share_versions', 'usage_ledger'])
  const counts = (c) =>
    Promise.all(
      [
        ['chat_sessions', 'user_email'],
        ['usage_ledger', 'user_email'],
        ['artifact_versions', 'created_by'],
      ].map(async ([t, col]) => [t, (await c.query(`SELECT count(*) FILTER (WHERE ${col} = current_setting('app.user_email'))::int AS own, count(*)::int AS n FROM ${t}`)).rows[0]])
    )
  // ADMIN owns nothing: the flag opens no foreign row
  await asAdmin(async (c) => {
    for (const [t, r] of await counts(c)) assert.deepEqual(r, { own: 0, n: 0 }, `${t}: nothing foreign`)
    for (const t of ['chat_messages', 'chat_tool_calls', 'share_versions', 'admin_audit']) assert.equal((await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n, 0, t)
  })
  // U1 with the flag sees her own session and her own rows only (and never U2's)
  await asIdentity(U1, async (c) => {
    for (const [t, r] of await counts(c)) assert.equal(r.own, r.n, `${t}: own rows only`)
    assert.equal((await c.query(`SELECT count(*)::int AS n FROM admin_audit`)).rows[0].n, 0)
  }, { admin: true })
})

// ---- 4: no content column --------------------------------------------------------------------------------------------------

test('4: no result column of any aip_admin_* function names content (D6); each reader is a pinned SECURITY DEFINER', { skip: SKIP }, async () => {
  const f = await q(`SELECT p.proname, p.prosecdef, p.proconfig, p.proargnames, p.proargmodes FROM pg_proc p WHERE p.pronamespace = 'ai_prism'::regnamespace AND p.proname LIKE 'aip\\_admin\\_%' ORDER BY 1`)
  const names = f.map((x) => x.proname)
  for (const n of ['aip_admin_activity_days', 'aip_admin_activity_breakdown', 'aip_admin_list_shares_v2', 'aip_admin_revoke_share_v2']) assert.ok(names.includes(n), n)
  for (const old of ['aip_admin_list_shares', 'aip_admin_revoke_share']) assert.ok(!names.includes(old), `${old} (0029) is dropped`)
  const DENY = /^(title|content|system_prompt|arguments|result|snapshot|token|data_sources|tool_label|reasoning|message|body)$/
  for (const x of f) {
    const cols = (x.proargnames || []).filter((_, i) => ['t', 'o'].includes((x.proargmodes || [])[i]))
    for (const col of cols) assert.ok(!DENY.test(col), `${x.proname} returns ${col}`)
    if (x.proname.startsWith('aip_admin_') && /0047|activity|_v2/.test(x.proname)) {
      assert.equal(x.prosecdef, true, `${x.proname}: SECURITY DEFINER`)
      assert.ok(x.proconfig.includes('search_path=ai_prism, pg_temp'), `${x.proname}: pinned search_path`)
    }
  }
  for (const n of ['aip_admin_activity_days', 'aip_admin_activity_breakdown', 'aip_admin_list_shares_v2']) {
    assert.ok(f.find((x) => x.proname === n).proconfig.includes('statement_timeout=10s'), `${n}: statement_timeout`)
  }
})

// ---- 5: activity -----------------------------------------------------------------------------------------------------------

test('5: activity counts are exact on a 2-user x 2-day fixture; the period and the dimensions are bounded', { skip: SKIP }, async () => {
  await asAdmin(async (c) => {
    const rows = (await c.query(ACT, [D1, D2, null])).rows
    assert.equal(rows.length, 2, 'one row per (day, user) that did something; the day outside the period is absent')
    const [a, b] = rows
    assert.deepEqual([a.day.toISOString().slice(0, 10), a.user_email], [D1, U1])
    assert.deepEqual(
      { cc: a.chats_created, ca: a.chats_active, t: a.turns, ac: a.artifacts_created, ae: a.artifact_edits, im: a.images, tc: a.tool_calls, te: a.tool_errors, mc: a.model_calls, p: String(a.prompt_tokens), c: String(a.completion_tokens), cost: Number(a.cost_usd), un: a.unpriced },
      { cc: 2, ca: 2, t: 3, ac: 1, ae: 1, im: 1, tc: 3, te: 1, mc: 4, p: '131', c: '56', cost: 0.36, un: 1 }
    )
    assert.equal(new Date(a.last_at).toISOString(), at(D1, '15').replace(':00:00Z', ':00:00.000Z'), 'the latest event of that day')
    assert.deepEqual([b.day.toISOString().slice(0, 10), b.user_email], [D2, U2])
    assert.deepEqual(
      { cc: b.chats_created, ca: b.chats_active, t: b.turns, ac: b.artifacts_created, ae: b.artifact_edits, im: b.images, tc: b.tool_calls, te: b.tool_errors, mc: b.model_calls, cost: Number(b.cost_usd), un: b.unpriced },
      { cc: 1, ca: 1, t: 1, ac: 1, ae: 0, im: 0, tc: 1, te: 1, mc: 1, cost: 0.3, un: 0 }
    )
    // the user filter is an exact e-mail
    assert.deepEqual((await c.query(ACT, [D1, D2, U2])).rows.map((x) => x.user_email), [U2])
    assert.deepEqual((await c.query(ACT, [D1, D2, U2.toUpperCase()])).rows, [])
    assert.deepEqual((await c.query(ACT, [D1, D2, `${U1}%`])).rows, [], 'no wildcard')
    // bounded: from > to, and more than 90 days
    assert.deepEqual((await c.query(ACT, [D2, D1, null])).rows, [])
    assert.deepEqual((await c.query(ACT, ['2025-12-01', D2, null])).rows, [])
    assert.equal((await c.query(ACT, ['2026-01-01', D2, null])).rows.length, 3, '70 days is fine (and now sees the 1 March row)')

    const by = (rows) => Object.fromEntries(rows.map((x) => [x.key, [x.calls, x.errors, Number(x.cost_usd), x.unpriced, x.users]]))
    assert.deepEqual(by(await brk(c, 'kind')), { chat: [4, 0, 0.6, 1, 2], image: [1, 0, 0.05, 0, 1], embedding: [1, 0, 0.01, 0, 1] })
    assert.deepEqual(by(await brk(c, 'model')), { 'm-a': [3, 0, 0.6, 0, 2], 'm-b': [1, 0, 0, 1, 1], 'img-1': [1, 0, 0.05, 0, 1], 'emb-1': [1, 0, 0.01, 0, 1] })
    assert.deepEqual(by(await brk(c, 'tool')), { genie: [3, 2, 0, 0, 2], web_search: [1, 0, 0, 0, 1] })
    assert.deepEqual(by(await brk(c, 'artifact_kind')), { deck: [2, 0, 0, 0, 1], document: [1, 0, 0, 0, 1] })
    assert.deepEqual(by(await brk(c, 'tool', U1)), { genie: [2, 1, 0, 0, 1], web_search: [1, 0, 0, 0, 1] })
    assert.deepEqual(await brk(c, 'password'), [], 'an unknown dimension returns nothing')
  })
})

// ---- 6: the share list -----------------------------------------------------------------------------------------------------

test('6: list_shares_v2 names the nine grants, the versions, never-expiring as active, filters by status and owner, pages, and returns no token / title / snapshot', { skip: SKIP }, async () => {
  await asAdmin(async (c) => {
    const all = (await c.query(SHARES, [101, null, null, 'all', null])).rows
    const byId = Object.fromEntries(all.map((x) => [String(x.id), x]))
    const access = (id) => byId[id].recipients.map((r) => r.access)
    assert.deepEqual(access(fx.chatSnap), ['chat_snapshot'])
    assert.deepEqual(access(fx.chatLive).sort(), ['chat_live_edit', 'chat_live_manage', 'chat_live_view'])
    assert.deepEqual(access(fx.artAll), ['all_versions'])
    assert.deepEqual(access(fx.artEdit), ['edit'])
    assert.deepEqual(access(fx.artManage), ['manage'])
    assert.deepEqual(access(fx.versions), ['versions'])
    assert.deepEqual(access(fx.legacy), ['legacy_snapshot'])
    assert.deepEqual(byId[fx.versions].version_nos, [1, 2])
    assert.equal(byId[fx.legacy].version_nos, null)
    assert.equal(byId[fx.chatSnap].version_nos, null)
    assert.equal(byId[fx.artAll].expires_at, null)
    assert.equal(byId[fx.artAll].status, 'active', 'a NULL expiry never expires')
    assert.equal(byId[fx.expired].status, 'expired')
    assert.equal(byId[fx.revoked].status, 'revoked')
    assert.equal(byId[fx.many].recipients.length, 50, 'at most 50 recipients listed')
    assert.equal(byId[fx.many].recipients_total, 51)
    assert.deepEqual(byId[fx.chatLive].recipients.map((r) => r.kind), ['group', 'user', 'user'], 'ordered by kind then principal')
    assert.equal(new Date(byId[fx.chatSnap].last_viewed_at).toISOString(), '2026-03-06T10:00:00.000Z', 'the newest share.view row')
    assert.equal(byId[fx.chatLive].last_viewed_at, null)
    assert.equal(byId[fx.artAll].created_by, U1)
    assert.equal(byId[fx.artAll].artifact_kind, 'deck')
    // D6: no token, title, snapshot (by name and by value)
    for (const col of Object.keys(all[0])) assert.ok(!/^(token|title|snapshot|data_sources|content)$/.test(col), col)
    const text = JSON.stringify(all)
    for (const leak of ['SECRET-SHARE-TITLE', 'SECRET-SNAPSHOT-TEXT', 'SECRET-CHAT-TITLE', 'SECRET-MESSAGE-TEXT']) assert.ok(!text.includes(leak), leak)
    // filters
    const st = async (s) => ids((await c.query(SHARES, [101, null, null, s, null])).rows)
    assert.deepEqual(await st('expired'), [fx.expired])
    assert.deepEqual(await st('revoked'), [fx.revoked])
    assert.ok(!(await st('active')).includes(fx.expired) && !(await st('active')).includes(fx.revoked))
    assert.deepEqual(await st(null), await st('active'), 'the default is active')
    assert.deepEqual(await st('nonsense'), [], 'an unknown status returns nothing')
    assert.equal((await st('all')).length, 10)
    assert.deepEqual(ids((await c.query(SHARES, [101, null, null, 'all', U2])).rows), [fx.legacy, fx.expired, fx.revoked, fx.many].sort())
    assert.deepEqual((await c.query(SHARES, [101, null, null, 'all', U2.toUpperCase()])).rows, [], 'exact owner')
    // keyset: newest first, 1 per page, no row twice
    const seen = []
    let before = [null, null]
    for (let i = 0; i < 20; i++) {
      const page = (await c.query(SHARES, [1, before[0], before[1], 'all', null])).rows
      if (!page.length) break
      seen.push(String(page[0].id))
      before = [page[0].created_at.toISOString(), String(page[0].id)]
    }
    assert.deepEqual(seen, all.map((x) => String(x.id)), 'paging walks the same order')
    assert.ok(new Date(all[0].created_at) >= new Date(all[1].created_at))
  })
})

// ---- 7-8: the revoke -------------------------------------------------------------------------------------------------------

test('7: revoke_share_v2 revokes once, notifies the owner once with the reason, is idempotent, refuses a reason outside 1..500 in SQL, and ignores an inactive share', { skip: SKIP }, async () => {
  const sid = await seedShare({ mode: 'live', sessionId: fx.s1, by: U1, recipients: [['user', U2, 'view']] })
  const rev = (c, id, reason) => c.query(`SELECT * FROM aip_admin_revoke_share_v2($1, $2)`, [id, reason])
  await asAdmin(async (c) => {
    for (const bad of ['', '   ', 'x'.repeat(501)]) await assert.rejects(rev(c, sid, bad), (e) => e.code === '22023', `reason ${JSON.stringify(bad.slice(0, 6))}…`)
    assert.equal((await q(`SELECT revoked_at FROM shares WHERE id = $1`, [sid]))[0].revoked_at, null, 'a refused reason revokes nothing')
    assert.deepEqual((await rev(c, fx.expired, 'late')).rows.map((x) => x.revoked), [false], 'an expired share is not active')
    assert.deepEqual((await rev(c, '999999999', 'who')).rows.map((x) => x.revoked), [false])
    const r = (await rev(c, sid, '  <img src=x onerror=alert(1)> too broad  ')).rows[0]
    assert.deepEqual([r.revoked, r.owner, r.kind, r.artifact_kind, r.artifact_id], [true, U1, 'chat', null, null])
    assert.deepEqual((await rev(c, sid, 'again')).rows.map((x) => x.revoked), [false], 'idempotent: the second caller gets false')
  }, { commit: true })
  assert.ok((await q(`SELECT revoked_at FROM shares WHERE id = $1`, [sid]))[0].revoked_at)
  const notes = await q(`SELECT recipient_email, kind, payload, read_at FROM user_notifications WHERE payload ->> 'shareId' = $1`, [sid])
  assert.equal(notes.length, 1, 'one notification, none for the second call')
  assert.deepEqual([notes[0].recipient_email, notes[0].kind, notes[0].read_at], [U1, 'share.revoked', null])
  assert.equal(notes[0].payload.reason, '<img src=x onerror=alert(1)> too broad', 'trimmed, kept as text')
  assert.deepEqual([notes[0].payload.kind, notes[0].payload.artifactKind, notes[0].payload.artifactId], ['chat', null, null])
  assert.ok(notes[0].payload.at)

  // an artifact share carries its kind and id; a 500-character reason of 4-byte characters still fits the notification cap
  const art = await seedShare({ mode: 'live', kind: 'artifact', artifactKind: 'deck', artifactId: 1, sessionId: fx.s1, by: U1, recipients: [['user', U2, 'view']] })
  await asAdmin(async (c) => assert.equal((await rev(c, art, '😀'.repeat(500))).rows[0].revoked, true), { commit: true })
  const n2 = (await q(`SELECT payload FROM user_notifications WHERE payload ->> 'shareId' = $1`, [art]))[0].payload
  assert.deepEqual([n2.kind, n2.artifactKind, n2.artifactId], ['artifact', 'deck', '1'])
  assert.ok(n2.reason.length >= 300)

  // the transitional NULL reason (the DELETE route until O4) still revokes and notifies
  const nul = await seedShare({ mode: 'live', sessionId: fx.s1, by: U1 })
  await asAdmin(async (c) => assert.equal((await rev(c, nul, null)).rows[0].revoked, true), { commit: true })
  assert.equal((await q(`SELECT payload FROM user_notifications WHERE payload ->> 'shareId' = $1`, [nul]))[0].payload.reason, null)

  // the CHECK of user_notifications knows the kind (agents' kinds stay)
  const chk = (await q(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'ai_prism.user_notifications'::regclass AND conname = 'user_notifications_kind_check'`))[0].d
  for (const k of ['share.revoked', 'agent.share.approved', 'agent.share.rejected', 'agent.share.revoked']) assert.ok(chk.includes(k), k)
})

test('8: the admin revoking her OWN share notifies nobody', { skip: SKIP }, async () => {
  const mine = await seedShare({ mode: 'live', sessionId: fx.s1, by: ADMIN, recipients: [['user', U2, 'view']] })
  await asAdmin(async (c) => {
    const r = (await c.query(`SELECT * FROM aip_admin_revoke_share_v2($1, 'cleanup')`, [mine])).rows[0]
    assert.deepEqual([r.revoked, r.owner], [true, ADMIN])
  }, { commit: true })
  assert.ok((await q(`SELECT revoked_at FROM shares WHERE id = $1`, [mine]))[0].revoked_at)
  assert.equal((await q(`SELECT count(*)::int AS n FROM user_notifications WHERE payload ->> 'shareId' = $1 OR recipient_email = $2`, [mine, ADMIN]))[0].n, 0)
})

test('9: a revoke through the definer function ALWAYS leaves exactly one audit row (the wrapper cannot be skipped); a refused one leaves none', { skip: SKIP }, async () => {
  const sid = await seedShare({ mode: 'live', sessionId: fx.s1, by: U1 })
  const audits = () => q(`SELECT actor_hash, action, details FROM admin_audit WHERE target = $1`, [`share:${sid}`])
  // no wrapper: the SQL function alone, with and without an actor hash
  await asAdmin(async (c) => assert.equal((await c.query(`SELECT revoked FROM aip_admin_revoke_share_v2($1, 'direct call')`, [sid])).rows[0].revoked, true), { commit: true })
  let rows = await audits()
  assert.equal(rows.length, 1, 'one audit row')
  assert.deepEqual([rows[0].action, rows[0].details.by, rows[0].details.reason], ['share.revoke', 'admin', 'direct call'])
  assert.ok(rows[0].actor_hash && !rows[0].actor_hash.includes('@'), 'a hash, never the address')
  await asAdmin(async (c) => assert.equal((await c.query(`SELECT revoked FROM aip_admin_revoke_share_v2($1, 'again')`, [sid])).rows[0].revoked, false), { commit: true })
  assert.equal((await audits()).length, 1, 'a second call writes nothing more')
  // the caller's own hash and details are kept (the route passes them)
  const sid2 = await seedShare({ mode: 'live', sessionId: fx.s1, by: U1 })
  await asAdmin(async (c) => c.query(`SELECT * FROM aip_admin_revoke_share_v2($1, 'with hash', 'h2:abcdef012345', '{"by":"admin","reason":"with hash"}'::jsonb)`, [sid2]), { commit: true })
  rows = await q(`SELECT actor_hash, details FROM admin_audit WHERE target = $1`, [`share:${sid2}`])
  assert.deepEqual([rows.length, rows[0].actor_hash, rows[0].details], [1, 'h2:abcdef012345', { by: 'admin', reason: 'with hash' }])
  // a refused audit insert rolls the revoke back
  const sid3 = await seedShare({ mode: 'live', sessionId: fx.s1, by: U1 })
  await q(`CREATE FUNCTION ai_prism.obs9_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit refused'; END $$`)
  await q(`CREATE TRIGGER obs9_refuse BEFORE INSERT ON ai_prism.admin_audit FOR EACH ROW WHEN (NEW.action = 'share.revoke') EXECUTE FUNCTION ai_prism.obs9_refuse()`)
  try {
    await assert.rejects(asAdmin((c) => c.query(`SELECT * FROM aip_admin_revoke_share_v2($1, 'x')`, [sid3]), { commit: true }), /audit refused/)
  } finally {
    await q(`DROP TRIGGER obs9_refuse ON ai_prism.admin_audit`)
    await q(`DROP FUNCTION ai_prism.obs9_refuse()`)
  }
  assert.equal((await q(`SELECT revoked_at FROM shares WHERE id = $1`, [sid3]))[0].revoked_at, null)
  assert.equal((await q(`SELECT count(*)::int AS n FROM user_notifications WHERE payload ->> 'shareId' = $1`, [sid3]))[0].n, 0)
})
