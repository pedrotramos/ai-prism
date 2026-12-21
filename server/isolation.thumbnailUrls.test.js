// thumbnailUrl on the artifact LISTING AT THE DATABASE (v2-scope charts-c7): the real SQL of server/domains/artifacts/thumbnails/urls.ts attachThumbnailUrls runs as the app role (ai_prism_app,
// no BYPASSRLS) inside a transaction carrying the identity like withTx does. What is proven: one URL per READABLE head with its revision, none for a head the caller cannot read,
// the share route for an item reached only by a `versions` share, and nothing at all when ARTIFACT_THUMBNAILS is off.
//
//   node --test server/isolation.thumbnailUrls.test.js     (a local Postgres with pgvector; skipped without one)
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
const urls = await import('./domains/artifacts/thumbnails/urls.ts')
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


async function seed() {
  await q(`INSERT INTO app_settings (key, value, updated_by_hash) VALUES ('sharing', '{"live":"on"}'::jsonb, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`)
  fx.sA = await session(ALICE, 'alice chat')
  fx.a = {}
  for (const kind of KINDS) fx.a[kind] = await artifact(kind, ALICE, fx.sA, `A-${kind}`, 3)
  fx.share = await makeVersionsShare('deck', fx.a.deck, [2, 3])
}

const item = (kind, id, extra = {}) => ({ kind, id, share: null, ...extra })

test('the owner gets one URL per head with its revision and the template key; an image and a head she cannot read get null', { skip: SKIP }, async () => {
  const items = KINDS.map((k) => item(k, fx.a[k])).concat([item('image', '1')])
  await asIdentity(ALICE, (c) => urls.attachThumbnailUrls(c, ALICE, items, { templateKey: 'k9', flag: undefined }))
  for (const kind of KINDS) {
    const rev = Number((await q(`SELECT revision FROM ${TABLE[kind]} WHERE id = $1`, [fx.a[kind]]))[0].revision)
    assert.equal(items.find((i) => i.kind === kind).thumbnailUrl, `/api/artifacts/${kind}/${fx.a[kind]}/thumbnail?r=${rev}&t=k9`)
  }
  assert.equal(items.find((i) => i.kind === 'image').thumbnailUrl, null)
  // BOB reads none of Alice's heads: the same ids give null, never a URL (a URL would confirm the id exists)
  const bobs = KINDS.map((k) => item(k, fx.a[k]))
  await asIdentity(BOB, (c) => urls.attachThumbnailUrls(c, BOB, bobs, { flag: undefined }))
  assert.deepEqual(bobs.map((i) => i.thumbnailUrl), [null, null, null])
})

test('an item reached only by a `versions` share points at the share route with the newest listed version; a head she cannot read gets no owner URL', { skip: SKIP }, async () => {
  const it = item('deck', fx.a.deck, { access: 'versions', sharedVersionNos: [2, 3], share: { token: fx.share.token } })
  await asIdentity(CAROL, (c) => urls.attachThumbnailUrls(c, CAROL, [it], { flag: undefined }))
  assert.equal(it.thumbnailUrl, `/api/shares/${fx.share.token}/thumbnail?v=3`)
  const bare = item('deck', fx.a.deck)
  await asIdentity(CAROL, (c) => urls.attachThumbnailUrls(c, CAROL, [bare], { flag: undefined }))
  assert.equal(bare.thumbnailUrl, null)
})

test('ARTIFACT_THUMBNAILS=off gives thumbnailUrl null for every item', { skip: SKIP }, async () => {
  const items = KINDS.map((k) => item(k, fx.a[k]))
  await asIdentity(ALICE, (c) => urls.attachThumbnailUrls(c, ALICE, items, { flag: 'off' }))
  assert.deepEqual(items.map((i) => i.thumbnailUrl), [null, null, null])
})
