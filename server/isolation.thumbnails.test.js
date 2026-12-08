// Artifact thumbnails AT THE DATABASE (v2-scope charts-c7, design-charts §5.6 and §7, 8 isolation tests). The real SQL of server/db/thumbnails.ts runs as the app
// role (ai_prism_app: not the owner, no BYPASSRLS) inside a transaction carrying the identity like withTx does. Every answer for "not readable" is null (the route's one 404).
//   1  B reads A's deck thumbnail (access and content)        -> null
//   2  B reads A's spreadsheet thumbnail BY VERSION           -> null
//   3  a project member reads it                              -> readable, and the content is the first slide only
//   4  a `versions` share for v3: v3 readable, v4 null, the head null
//   5  a revoked share                                        -> null
//   6  an expired share                                       -> null
//   7  an admin who is not a reader                           -> null (no admin bypass, D6)
//   8  an unknown id and a foreign id are the same answer
//
//   node --test server/isolation.thumbnails.test.js     (a local Postgres with pgvector; skipped without one)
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
const who = (n) => `c7-${n}-${stamp}@test.invalid`
const ALICE = who('alice') // owns everything, makes the shares
const BOB = who('bob') // a stranger
const CAROL = who('carol') // recipient of the `versions` shares
const DAN = who('dan') // a member of Alice's project
const ADMIN = who('admin') // an administrator who reads none of it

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
  const name = `c7_db_${stamp}_${createdDbs.length + 1}`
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
const th = await import('./db/thumbnails.ts')
const sv = await import('./db/shareVersions.ts')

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
  kind === 'deck'
    ? ['slides = $2::jsonb', JSON.stringify([`<section>${marker}</section>`, '<section>SECOND SLIDE</section>'])]
    : kind === 'spreadsheet'
      ? ['spec = $2::jsonb', JSON.stringify({ sheets: [{ name: marker, blocks: [] }] })]
      : ['markdown = $2', `# ${marker}`]
/** what a source carries of the marker, whatever the kind */
const markerOf = (src) => (src.kind === 'deck' ? String(src.slide).replace(/<\/?section>/g, '') : src.kind === 'spreadsheet' ? src.spec.sheets[0].name : String(src.markdown).replace(/^# /, ''))

const session = async (email, title, { project = null } = {}) => String((await q(`INSERT INTO chat_sessions (user_email, title, model, project_id) VALUES ($1, $2, 'm', $3) RETURNING id`, [email, title, project]))[0].id)
/** An artifact made as v1 and edited up to version `n` (its content at version k is "<title>-v<k>"). */
async function artifact(kind, email, s, title, n = 5) {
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

/** fn(app) inside a transaction carrying this identity. Rolled back unless `commit`. */
async function asIdentity(email, fn, { commit = false, admin = false } = {}) {
  await app.query('BEGIN')
  try {
    await app.query(`SELECT set_config('app.user_email', $1, true), set_config('app.is_admin', $2, true), set_config('app.user_groups', '[]', true)`, [email ?? '', admin ? 'on' : 'off'])
    const out = await fn(app)
    await app.query(commit ? 'COMMIT' : 'ROLLBACK')
    return out
  } catch (e) {
    await app.query('ROLLBACK').catch(() => {})
    throw e
  }
}

let seq = 0
/** A `versions` share, made as the create path does (one transaction as ALICE). */
async function makeVersionsShare(kind, id, nos, { expires = `now() + interval '30 days'` } = {}) {
  return asIdentity(
    ALICE,
    async (c) => {
      const prep = await sv.prepareVersionsShare(c, ALICE, kind, id, nos, null)
      assert.ok(prep.ok, JSON.stringify(prep))
      const token = `c7${stamp}${++seq}`.padEnd(22, 'x').slice(0, 22)
      const sid = String((await c.query(`SELECT session_id FROM ${TABLE[kind]} WHERE id = $1`, [id])).rows[0].session_id)
      const r = await c.query(
        `INSERT INTO shares (token, mode, kind, session_id, artifact_kind, artifact_id, title, created_by, expires_at, snapshot, snapshot_bytes)
         VALUES ($1, 'snapshot', 'artifact', $2, $3, $4, 't', lower($5::text), ${expires}, $6::jsonb, 20) RETURNING id`,
        [token, sid, kind, id, ALICE, JSON.stringify(sv.VERSIONS_MANIFEST)]
      )
      const shareId = String(r.rows[0].id)
      await c.query(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, 'view', lower($3::text))`, [shareId, CAROL, ALICE])
      await sv.attachShareVersions(c, shareId, prep.versionIds)
      return { shareId, token }
    },
    { commit: true }
  )
}

/** The whole owner read as the route does it: the access query, then the content query. null = the route's 404. */
async function readOwner(email, kind, id, versionNo = null, o = {}) {
  return asIdentity(email, async (c) => {
    const head = await th.readThumbAccess(c, email, kind, id)
    if (!head) return null
    const source = await th.readThumbSource(c, email, kind, id, { versionNo: versionNo === 1 && head.versionNo === 0 ? null : versionNo })
    return source ? { head, source } : null
  }, o)
}
/** The share read as the share route does it: open the share, then the version (or the head of a live share). */
async function readShare(email, shareToken, versionNo) {
  return asIdentity(email, async (c) => {
    const share = await th.openThumbShare(c, email, shareToken)
    if (!share) return null
    if (share.access === 'versions') return versionNo == null ? null : th.readShareThumbSource(c, share.shareId, versionNo)
    return null
  })
}

async function seed() {
  await q(`INSERT INTO app_settings (key, value, updated_by_hash) VALUES ('sharing', '{"live":"on"}'::jsonb, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`)
  fx.sA = await session(ALICE, 'alice chat')
  fx.a = {}
  for (const kind of KINDS) fx.a[kind] = await artifact(kind, ALICE, fx.sA, `A-${kind}`, 5)
  fx.project = String((await q(`INSERT INTO projects (name, created_by) VALUES ('P', $1) RETURNING id`, [ALICE]))[0].id)
  await q(`INSERT INTO project_members (project_id, kind, principal, role) VALUES ($1, 'user', $2, 'view')`, [fx.project, DAN])
  fx.sP = await session(ALICE, 'project chat', { project: fx.project })
  fx.p = {}
  for (const kind of KINDS) fx.p[kind] = await artifact(kind, ALICE, fx.sP, `P-${kind}`, 2)
}

test('1 B reads A\'s deck thumbnail (the access query and the content query) -> null; the owner reads it', { skip: SKIP }, async () => {
  assert.equal(await readOwner(BOB, 'deck', fx.a.deck), null)
  assert.equal(await asIdentity(BOB, (c) => th.readThumbAccess(c, BOB, 'deck', fx.a.deck)), null)
  assert.equal(await asIdentity(BOB, (c) => th.readThumbSource(c, BOB, 'deck', fx.a.deck, { versionNo: null })), null, 'the content query repeats the read rule on its own')
  const mine = await readOwner(ALICE, 'deck', fx.a.deck)
  assert.equal(markerOf(mine.source), 'A-deck-v5')
  assert.equal(mine.head.revision >= 5, true)
  assert.equal(mine.source.revision, mine.head.revision, 'the head content carries the revision of the row it was read from (one statement)')
  assert.equal((await readOwner(ALICE, 'deck', fx.a.deck, 3)).source.revision, undefined, 'a sealed version has no revision to carry')
})

test('2 B reads A\'s spreadsheet thumbnail BY VERSION -> null, for every version and every kind', { skip: SKIP }, async () => {
  for (const kind of KINDS) for (const n of [1, 3, 5]) assert.equal(await readOwner(BOB, kind, fx.a[kind], n), null, `${kind} v${n}`)
  assert.equal(markerOf((await readOwner(ALICE, 'spreadsheet', fx.a.spreadsheet, 3)).source), 'A-spreadsheet-v3', 'the owner reads THAT version')
})

test('3 a project member reads it (access and content); the deck content is the first slide only', { skip: SKIP }, async () => {
  for (const kind of KINDS) {
    const r = await readOwner(DAN, kind, fx.p[kind])
    assert.ok(r, kind)
    assert.equal(markerOf(r.source), `P-${kind}-v2`)
  }
  const deck = await readOwner(DAN, 'deck', fx.p.deck)
  assert.equal(deck.source.slide.includes('SECOND SLIDE'), false, 'only slides->0 leaves the database')
  assert.equal(JSON.stringify(deck).includes('SECOND SLIDE'), false)
  const v = await readOwner(DAN, 'deck', fx.p.deck, 1)
  assert.equal(JSON.stringify(v).includes('SECOND SLIDE'), false, 'a version too')
  // a non-member of the project reads nothing
  assert.equal(await readOwner(BOB, 'deck', fx.p.deck), null)
})

test('4 a `versions` share for v3: v3 is readable, v4 is null, the head is null (no route of the artifact answers either)', { skip: SKIP }, async () => {
  for (const kind of KINDS) {
    const { token } = await makeVersionsShare(kind, fx.a[kind], [3])
    assert.equal(markerOf(await readShare(CAROL, token, 3)), `A-${kind}-v3`, `${kind} v3`)
    assert.equal(await readShare(CAROL, token, 4), null, `${kind} v4`)
    assert.equal(await readShare(CAROL, token, null), null, `${kind} head`)
    assert.equal(await readOwner(CAROL, kind, fx.a[kind]), null, `${kind}: the artifact route cannot read the head`)
    assert.equal(await readOwner(CAROL, kind, fx.a[kind], 3), null, `${kind}: nor the version`)
    assert.equal(await readShare(BOB, token, 3), null, `${kind}: a stranger with the token`)
  }
})

test('5 a revoked share -> null (revalidation finds it gone)', { skip: SKIP }, async () => {
  const { shareId, token } = await makeVersionsShare('deck', fx.a.deck, [3])
  assert.notEqual(await readShare(CAROL, token, 3), null)
  await q(`UPDATE shares SET revoked_at = now() WHERE id = $1`, [shareId])
  assert.equal(await readShare(CAROL, token, 3), null)
})

test('6 an expired share -> null; one that never expires keeps working', { skip: SKIP }, async () => {
  const expired = await makeVersionsShare('document', fx.a.document, [3], { expires: `now() - interval '1 minute'` })
  assert.equal(await readShare(CAROL, expired.token, 3), null)
  const never = await makeVersionsShare('document', fx.a.document, [3], { expires: 'NULL' })
  assert.equal(markerOf(await readShare(CAROL, never.token, 3)), 'A-document-v3')
})

test('7 an admin who is not a reader -> null (the thumbnail routes have no admin bypass, D6)', { skip: SKIP }, async () => {
  for (const kind of KINDS) {
    assert.equal(await readOwner(ADMIN, kind, fx.a[kind], null, { admin: true }), null, `${kind} head`)
    assert.equal(await readOwner(ADMIN, kind, fx.a[kind], 2, { admin: true }), null, `${kind} v2`)
  }
})

test('8 an unknown id and a foreign id are the same answer (null), for access, content and shares', { skip: SKIP }, async () => {
  for (const kind of KINDS) {
    const unknown = await readOwner(BOB, kind, '987654321')
    const foreign = await readOwner(BOB, kind, fx.a[kind])
    assert.deepEqual([unknown, foreign], [null, null])
  }
  assert.equal(await readShare(CAROL, 'z'.repeat(22), 3), null)
  assert.equal(await asIdentity(BOB, (c) => th.readShareThumbSource(c, '999999', 3)), null)
})
