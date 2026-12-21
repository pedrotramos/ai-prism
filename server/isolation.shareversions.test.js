// Version-scoped shares AT THE DATABASE (v2-scope versioning-v5, design-versioning.md §4.5, §6, §7 isolation tests 9-11, §12 deltas m-p). The real SQL of
// server/db/shareVersions.ts runs as the app role (ai_prism_app: not the owner, no BYPASSRLS) inside a transaction carrying the identity like withTx does.
//   9   a `versions` share of v3 and v7 reads v3 and v7 only (v5 → null, every other version → null, the head → null, never the head's rows in SQL)
//   10  a revoked share reads nothing                    11 an expired share reads nothing; a NULL-expiry one keeps working
//   +   the deck POST export of an unlisted version has nothing to render (getSharedVersion → null; the HTTP 404 is in tests/routes/shares.versions.test.mjs)
//   +   the selection: sealed versions of THIS artifact only, 1..20 distinct; a stranger cannot attach versions; a version set is immutable after the share's own tx
//   +   a legacy artifact (version_no 0) gets its v1 row in the share's transaction, with the refusals of any other write (busy, conflict, read only)
//   +   aip_share_access (SQL) and shareAccessOf (JS) say the same thing
//
//   node --test server/isolation.shareversions.test.js     (a local Postgres with pgvector; skipped without one)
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
const who = (n) => `v5-${n}-${stamp}@test.invalid`
const ALICE = who('alice') // owns everything, makes the shares
const BOB = who('bob') // a stranger
const CAROL = who('carol') // recipient of the `versions` shares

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
  const name = `v5_db_${stamp}_${createdDbs.length + 1}`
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
const sv = await import('./db/shareVersions.ts')
const { shareAccessOf } = await import('./domains/artifacts/shareAccess.ts')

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
const content = (kind, marker) =>
  kind === 'deck' ? ['slides = $2::jsonb', JSON.stringify([`<section>${marker}</section>`])] : kind === 'spreadsheet' ? ['spec = $2::jsonb', JSON.stringify({ sheets: [{ name: marker, rows: [] }] })] : ['markdown = $2', `# ${marker}`]
const markerOf = (kind, c) => (kind === 'deck' ? String(c.slides[0]).replace(/<\/?section>/g, '') : kind === 'spreadsheet' ? c.spec.sheets[0].name : c.markdown.replace(/^# /, ''))

const session = async (email, title) => String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, $2, 'm') RETURNING id`, [email, title]))[0].id)
/** An artifact made as v1 and edited up to version `n` (its content at version k is "<title>-v<k>"). */
async function artifact(kind, email, s, title, n = 8) {
  const [set, p] = content(kind, `${title}-v1`)
  const col = set.split(' ')[0]
  const cast = set.includes('::jsonb') ? '::jsonb' : ''
  const id = String((await q(`INSERT INTO ${TABLE[kind]} (session_id, user_email, title, ${col}) VALUES ($1, $2, $3, $4${cast}) RETURNING id`, [s, email, title, p]))[0].id)
  for (let k = 2; k <= n; k++) {
    const [set2, p2] = content(kind, `${title}-v${k}`)
    await q(`UPDATE ${TABLE[kind]} SET ${set2}, version_no = version_no + 1, revision = revision + 1 WHERE id = $1`, [id, p2])
  }
  return id
}
async function legacyArtifact(kind, email, s, title) {
  await raw.query('BEGIN')
  await raw.query(`SET LOCAL session_replication_role = replica`)
  const col = kind === 'deck' ? 'slides' : kind === 'spreadsheet' ? 'spec' : 'markdown'
  const val = kind === 'deck' ? '["<section>old</section>"]' : kind === 'spreadsheet' ? '{"sheets":[{"name":"old","rows":[]}]}' : '# old'
  const cast = kind === 'document' ? '' : '::jsonb'
  const id = String((await raw.query(`INSERT INTO ${TABLE[kind]} (session_id, user_email, title, ${col}, version_no) VALUES ($1, $2, $3, $4${cast}, 0) RETURNING id`, [s, email, title, val])).rows[0].id)
  await raw.query('COMMIT')
  return id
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

let seq = 0
/**
 * The create path of a `versions` share, as server/db/shares.ts createShare runs it: prepare (the legacy v1, the selection), the share row with the v2 manifest, the
 * version rows, all in ONE transaction as ALICE. Returns { refusal } or { shareId, token }.
 */
async function makeVersionsShare(kind, id, nos, { as = ALICE, base = null, expires = `now() + interval '30 days'`, recipient = CAROL, sessionId } = {}) {
  return asIdentity(
    as,
    async (c) => {
      const prep = await sv.prepareVersionsShare(c, as, kind, id, nos, base)
      if (!prep.ok) return { refusal: prep }
      const token = `v5${stamp}${++seq}`.padEnd(22, 'x').slice(0, 22)
      const sid = sessionId ?? String((await c.query(`SELECT session_id FROM ${TABLE[kind]} WHERE id = $1`, [id])).rows[0].session_id)
      const r = await c.query(
        `INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at, snapshot, snapshot_bytes)
         VALUES ($1, 'snapshot', 'artifact', $2, $3, $4, 't', lower($5::text), ${expires}, $6::jsonb, 20) RETURNING id`,
        [token, sid, kind, id, as, JSON.stringify(sv.VERSIONS_MANIFEST)]
      )
      const shareId = String(r.rows[0].id)
      await c.query(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, 'view', lower($3::text))`, [shareId, recipient, as])
      await sv.attachShareVersions(c, shareId, prep.versionIds)
      return { shareId, token }
    },
    { commit: true }
  )
}

const list = (email, shareId) => asIdentity(email, (c) => sv.listSharedVersions(c, shareId))
const get = (email, shareId, n) => asIdentity(email, (c) => sv.getSharedVersion(c, shareId, n))

async function seed() {
  fx.sA = await session(ALICE, 'alice chat')
  fx.a = {}
  fx.share = {}
  for (const kind of KINDS) {
    fx.a[kind] = await artifact(kind, ALICE, fx.sA, `A-${kind}`, 8)
    fx.share[kind] = await makeVersionsShare(kind, fx.a[kind], [3, 7])
  }
}

test('9 a `versions` share of v3 and v7 reads v3 and v7 only: every other version and the head are nothing', { skip: SKIP }, async () => {
  for (const kind of KINDS) {
    const { shareId } = fx.share[kind]
    const items = await list(CAROL, shareId)
    assert.deepEqual(items.map((v) => v.versionNo), [7, 3], `${kind}: newest first, the listed ones only`)
    assert.equal(JSON.stringify(items).includes('content'), false, 'the list is metadata only')
    for (const n of [3, 7]) assert.equal(markerOf(kind, (await get(CAROL, shareId, n)).content), `A-${kind}-v${n}`)
    for (const n of [1, 2, 4, 5, 6, 8, 9, 0]) assert.equal(await get(CAROL, shareId, n), null, `${kind} v${n} is not listed`)
    // the head: no route of the artifact (state, list, version) answers, and the SQL sees no head row and no other version row
    assert.equal(await asIdentity(CAROL, (c) => getArtifactState(c, CAROL, kind, fx.a[kind])), null, `${kind}: state`)
    assert.equal(await asIdentity(CAROL, (c) => listArtifactVersionMetas(c, CAROL, kind, fx.a[kind])), null, `${kind}: list`)
    assert.equal(await asIdentity(CAROL, (c) => getArtifactVersion(c, CAROL, kind, fx.a[kind], 3)), null, `${kind}: the artifact route cannot read a listed version`)
    assert.equal((await asIdentity(CAROL, (c) => c.query(`SELECT 1 FROM ${TABLE[kind]} WHERE id = $1`, [fx.a[kind]]))).rows.length, 0, `${kind}: no head row`)
    const seen = await asIdentity(CAROL, (c) => c.query(`SELECT version_no FROM artifact_versions WHERE artifact_kind = $1 AND artifact_id = $2 ORDER BY version_no`, [kind, fx.a[kind]]))
    assert.deepEqual(seen.rows.map((r) => r.version_no), [3, 7])
    // a stranger reads none of it, whatever the share id
    assert.deepEqual(await list(BOB, shareId), [])
    assert.equal(await get(BOB, shareId, 3), null)
  }
})

test('10 a revoked share reads nothing (the list, every version, the version rows)', { skip: SKIP }, async () => {
  const s = await session(ALICE, 'revoke chat')
  const id = await artifact('deck', ALICE, s, 'R', 4)
  const { shareId } = await makeVersionsShare('deck', id, [2, 4])
  assert.equal((await list(CAROL, shareId)).length, 2)
  await q(`UPDATE shares SET revoked_at = now() WHERE id = $1`, [shareId])
  assert.deepEqual(await list(CAROL, shareId), [])
  assert.equal(await get(CAROL, shareId, 2), null)
  assert.equal((await asIdentity(CAROL, (c) => c.query(`SELECT 1 FROM artifact_versions WHERE artifact_id = $1 AND artifact_kind = 'deck'`, [id]))).rows.length, 0)
})

test('11 an expired share reads nothing; one that never expires (NULL) keeps working', { skip: SKIP }, async () => {
  const s = await session(ALICE, 'expiry chat')
  const id = await artifact('document', ALICE, s, 'E', 3)
  const expired = await makeVersionsShare('document', id, [1, 3], { expires: `now() - interval '1 minute'` })
  assert.deepEqual(await list(CAROL, expired.shareId), [])
  assert.equal(await get(CAROL, expired.shareId, 1), null)
  const never = await makeVersionsShare('document', id, [1, 3], { expires: 'NULL' })
  assert.deepEqual((await list(CAROL, never.shareId)).map((v) => v.versionNo), [3, 1])
  assert.equal(markerOf('document', (await get(CAROL, never.shareId, 3)).content), 'E-v3')
})

test('a version that is not listed has nothing to export: the deck POST export reads it as null (the route answers 404)', { skip: SKIP }, async () => {
  const { shareId } = fx.share.deck
  assert.equal(await get(CAROL, shareId, 5), null, 'unlisted')
  assert.notEqual(await get(CAROL, shareId, 3), null, 'listed')
  // the share of ANOTHER artifact does not reach this one's versions either
  const s = await session(ALICE, 'other chat')
  const other = await artifact('deck', ALICE, s, 'O', 5)
  const o = await makeVersionsShare('deck', other, [5])
  assert.equal(await get(CAROL, o.shareId, 3), null)
  assert.equal(await get(CAROL, o.shareId, 7), null)
})

test('the selection: sealed versions of THIS artifact, 1..20 distinct; nothing else is accepted', { skip: SKIP }, async () => {
  const bad = async (nos, why) => {
    const r = await makeVersionsShare('deck', fx.a.deck, nos)
    assert.equal(r.refusal?.ok, false, why)
    assert.deepEqual([r.refusal.status, r.refusal.error], [400, 'share_versions_invalid'], why)
  }
  await bad([], 'empty')
  await bad([3, 3], 'duplicate')
  await bad([99], 'a version that does not exist')
  await bad([0], 'zero')
  await bad(Array.from({ length: 21 }, (_, i) => i + 1), 'more than 20')
  await bad([1.5], 'not an integer')
  // an OPEN version (a generation in flight) is not sealed: it cannot be shared
  const s = await session(ALICE, 'open chat')
  const id = await artifact('deck', ALICE, s, 'P', 2)
  await q(`UPDATE chat_decks SET tweak_claim = NULL WHERE id = $1`, [id])
  await q(`INSERT INTO artifact_versions (artifact_kind, artifact_id, session_id, version_no, title, content, content_bytes, content_sha256, source, created_by) VALUES ('deck', $1, $2, 3, 'P', '{"slides":[],"meta":{}}', 2, 'x', 'chat_edit', $3)`, [id, s, ALICE]).catch(() => {})
  const r = await makeVersionsShare('deck', id, [3])
  assert.equal(r.refusal?.error, 'share_versions_invalid', 'the open version')
  // a stranger's artifact is not found, not shareable
  const bob = await makeVersionsShare('deck', fx.a.deck, [3], { as: BOB })
  assert.equal(bob.refusal?.ok, false)
  assert.ok([404, 403].includes(bob.refusal.status))
})

test('a stranger cannot attach versions to a share, and a share\'s version set is immutable after its own transaction', { skip: SKIP }, async () => {
  const { shareId } = fx.share.deck
  const ids = (await q(`SELECT id FROM artifact_versions WHERE artifact_kind = 'deck' AND artifact_id = $1 AND version_no = 5`, [fx.a.deck])).map((r) => r.id)
  // Bob cannot add a version to Alice's share
  await assert.rejects(asIdentity(BOB, (c) => sv.attachShareVersions(c, shareId, ids), { commit: true }), /row-level security|violates/i)
  // Alice cannot add one LATER either (created_at = now() only holds in the share's own transaction)
  await assert.rejects(asIdentity(ALICE, (c) => sv.attachShareVersions(c, shareId, ids), { commit: true }), /row-level security|violates/i)
  assert.deepEqual((await list(CAROL, shareId)).map((v) => v.versionNo), [7, 3])
})

test('a legacy artifact gets its v1 row IN the share\'s transaction (v1 sealed `legacy`, content unchanged, same id, revision +1)', { skip: SKIP }, async () => {
  for (const kind of KINDS) {
    const s = await session(ALICE, `legacy ${kind}`)
    const id = await legacyArtifact(kind, ALICE, s, `L-${kind}`)
    const rev = Number((await q(`SELECT revision FROM ${TABLE[kind]} WHERE id = $1`, [id]))[0].revision)
    const r = await makeVersionsShare(kind, id, [1], { base: rev })
    assert.ok(r.shareId, `${kind}: ${JSON.stringify(r.refusal)}`)
    const head = (await q(`SELECT version_no, revision, head_dirty FROM ${TABLE[kind]} WHERE id = $1`, [id]))[0]
    assert.deepEqual([head.version_no, Number(head.revision), head.head_dirty], [1, rev + 1, false])
    assert.deepEqual((await q(`SELECT version_no, source, sealed_at IS NOT NULL AS sealed FROM artifact_versions WHERE artifact_kind = $1 AND artifact_id = $2`, [kind, id])).map((v) => [v.version_no, v.source, v.sealed]), [[1, 'legacy', true]])
    assert.equal((await list(CAROL, r.shareId))[0].source, 'legacy')
    // the content the recipient reads is what the head held
    const v = await get(CAROL, r.shareId, 1)
    assert.ok(v && v.content, kind)
  }
  // a legacy version 2 does not exist: only the synthetic v1 can be chosen
  const s = await session(ALICE, 'legacy v2')
  const id = await legacyArtifact('deck', ALICE, s, 'L2')
  const bad = await makeVersionsShare('deck', id, [1, 2])
  assert.equal(bad.refusal?.error, 'share_versions_invalid')
  assert.equal((await q(`SELECT version_no FROM chat_decks WHERE id = $1`, [id]))[0].version_no, 0 + 0, 'a refused share writes nothing (the rolled back v1 included)')
})

test('a legacy share is refused like any write: a live lease is busy (phase, retryAfterMs), a stale base is a conflict, a reader is read-only; nothing is written', { skip: SKIP }, async () => {
  const s = await session(ALICE, 'legacy refusals')
  const id = await legacyArtifact('deck', ALICE, s, 'LR')
  const rev = Number((await q(`SELECT revision FROM chat_decks WHERE id = $1`, [id]))[0].revision)
  const conflict = await makeVersionsShare('deck', id, [1], { base: rev + 3 })
  assert.deepEqual([conflict.refusal.status, conflict.refusal.error, conflict.refusal.extra], [409, 'deck_conflict', { revision: rev }])
  await q(`UPDATE chat_decks SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '90 seconds', version_phase = 'generating' WHERE id = $1`, [id])
  const busy = await makeVersionsShare('deck', id, [1], { base: rev })
  assert.deepEqual([busy.refusal.status, busy.refusal.error, busy.refusal.extra.phase], [409, 'deck_busy', 'generating'])
  assert.ok(busy.refusal.extra.retryAfterMs > 0)
  await q(`UPDATE chat_decks SET tweak_claim = NULL, tweak_claim_until = NULL, version_phase = 'idle' WHERE id = $1`, [id])
  const h = (await q(`SELECT version_no, revision FROM chat_decks WHERE id = $1`, [id]))[0]
  assert.deepEqual([h.version_no, Number(h.revision)], [0, rev], 'nothing written')
  assert.equal((await q(`SELECT 1 FROM artifact_versions WHERE artifact_id = $1 AND artifact_kind = 'deck'`, [id])).length, 0)
  // with no base named the share still refuses a live lease (and writes once it is free)
  const ok = await makeVersionsShare('deck', id, [1])
  assert.ok(ok.shareId)
})

test('aip_share_access (SQL) and shareAccessOf (JS) name the same grants', { skip: SKIP }, async () => {
  const cases = [
    ['chat', 'snapshot', null, 'view'],
    ['chat', 'live', null, 'edit'],
    ['artifact', 'live', null, 'view'],
    ['artifact', 'live', null, 'edit'],
    ['artifact', 'live', null, 'manage'],
    ['artifact', 'snapshot', { v: 2, versions: 'ref' }, 'view'],
    ['artifact', 'snapshot', { v: 1 }, 'view'],
    ['artifact', 'snapshot', null, 'view'],
  ]
  for (const [kind, mode, snap, role] of cases) {
    const r = await q(`SELECT ai_prism.aip_share_access($1, $2, $3::jsonb, $4) AS a`, [kind, mode, snap ? JSON.stringify(snap) : null, role])
    assert.equal(shareAccessOf({ kind, mode, snapshotVersion: snap?.v ?? null, role }), r[0].a, JSON.stringify([kind, mode, snap, role]))
  }
  assert.equal(shareAccessOf({ kind: 'artifact', mode: 'snapshot', snapshotVersion: 2, role: 'view' }), 'versions')
})


test('aip_share_access and shareAccessOf also agree for omitted and null roles', { skip: SKIP }, async () => {
  const cases = [
    ['chat', 'snapshot', null, undefined],
    ['chat', 'live', null, null],
    ['artifact', 'live', null, undefined],
    ['artifact', 'snapshot', { v: 2, versions: 'ref' }, null],
  ]
  const mismatches = []
  for (const [kind, mode, snap, role] of cases) {
    const sql = (await q(`SELECT ai_prism.aip_share_access($1, $2, $3::jsonb, $4) AS a`, [kind, mode, snap ? JSON.stringify(snap) : null, role ?? null]))[0].a
    const js = shareAccessOf({ kind, mode, snapshotVersion: snap?.v ?? null, ...(role === undefined ? {} : { role }) })
    if (js !== sql) mismatches.push({ kind, mode, role: role ?? null, js, sql })
  }
  assert.deepEqual(mismatches, [])
})

test('aip_share_access and shareAccessOf agree on EVERY kind x mode x snapshot manifest x role, null included', { skip: SKIP }, async () => {
  const snaps = [null, { v: 1 }, { v: 2, versions: 'ref' }]
  const mismatches = []
  let n = 0
  for (const kind of ['chat', 'artifact', 'image', 'bogus'])
    for (const mode of ['snapshot', 'live', 'other'])
      for (const snap of snaps)
        for (const role of ['view', 'edit', 'manage', 'owner', '', null]) {
          n++
          const sql = (await q(`SELECT ai_prism.aip_share_access($1, $2, $3::jsonb, $4) AS a`, [kind, mode, snap ? JSON.stringify(snap) : null, role]))[0].a
          const js = shareAccessOf({ kind, mode, snapshotVersion: snap?.v ?? null, role })
          if (js !== sql) mismatches.push({ kind, mode, snap, role, js, sql })
        }
  assert.equal(n, 4 * 3 * 3 * 6)
  assert.deepEqual(mismatches, [])
})
