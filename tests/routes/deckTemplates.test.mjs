// Design-system write routes (ui-polish-r3 P4): who may change a DS's assets and
// logo marks. The rule, enforced on the SERVER for every write route: the OWNER
// of a personal DS; on an org-wide (global) DS also an app admin (the existing
// DS edit rule, unchanged). Anyone else gets 403 and the row stays untouched.
// The list's `canEdit` flag (what the client uses to hide the controls) follows
// the same rule.
//
// The real Express app (server/index.js) on an ephemeral port, the fake AI
// Gateway, and a scratch database of the local test server with db.js
// connected as the NON-OWNER app role (scripts/ci/pg-roles.sql): every request
// runs under row-level security, like production. No Postgres with pgvector →
// skipped (CI runs with --fail-on-skip).
//
//   node --test tests/routes/projects.test.mjs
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
env.PGPORT ||= '55432'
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
const who = (n) => `p4ds-${n}-${stamp}@test.invalid`
const OWNER = who('owner')
const OUTSIDER = who('outsider')
const ADMIN = who('admin') // the app owner: an app admin
env.APP_OWNER_EMAIL = ADMIN

function opts(database, user = SUPERUSER) {
  return { host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 }
}

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST) && env.ISOLATION_TEST_ANY_HOST !== '1') {
    return `PGHOST=${env.PGHOST} is not local (set ISOLATION_TEST_ANY_HOST=1 to use another test server)`
  }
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
const DBNAME = `p4ds_db_${stamp}`

async function superuser(sql, params = [], database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}

let raw, gw, server, base, pool

before(async () => {
  if (SKIP) return
  await superuser(`CREATE DATABASE ${DBNAME}`)
  const c = new pg.Client(opts(DBNAME))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') {
      await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    }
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
  const { startFakeGateway } = await import('../../scripts/fake-gateway.mjs')
  gw = await startFakeGateway({ port: 0 })
  env.DATABRICKS_HOST = gw.url
  pool = await import('../../server/db/pool.ts')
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

async function call(method, p, email, body) {
  const init = { method, headers: { 'x-forwarded-email': email } }
  if (body instanceof FormData) init.body = body
  else if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers['content-type'] = 'application/json'
  }
  const res = await fetch(`${base}${p}`, init)
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, body: json, text }
}


const D = (n) => `data:image/png;base64,${n}`
const ASSETS = [
  { id: 'a1', kind: 'icon', label: 'cor', dataUrl: D('COLOR') },
  { id: 'a2', kind: 'image', label: 'branco', dataUrl: D('WHITE') },
]

async function newDs(email, tag) {
  const r = await call('POST', '/api/deck-templates', email, { name: `DS ${tag} ${stamp}`, iconAssets: ASSETS })
  assert.equal(r.status, 200, r.text)
  return String(r.body.template.id)
}
const logosOf = async (id) => (await q(`SELECT logo_marks FROM deck_templates WHERE id = $1`, [id]))[0].logo_marks
const rowOf = async (id) => (await q(`SELECT name, scope, user_email, icon_assets FROM deck_templates WHERE id = $1`, [id]))[0]
const canEditOf = async (email, id) => (await call('GET', '/api/deck-templates', email)).body.templates.find((t) => String(t.id) === id)?.canEdit
const MARK = { marks: [{ assetId: 'a1', variant: 'color', label: 'Principal' }] }
const RENAME = () => ({ name: 'Renomeado', iconAssets: [ASSETS[0]] })

// every route that changes a DS's assets or logo marks, with the body each takes
const WRITES = {
  'PATCH :id/logos (mark / unmark logos)': (id, email) => call('PATCH', `/api/deck-templates/${id}/logos`, email, MARK),
  'PATCH :id (upload / replace / remove assets, main logo)': (id, email) => call('PATCH', `/api/deck-templates/${id}`, email, RENAME()),
  'DELETE :id': (id, email) => call('DELETE', `/api/deck-templates/${id}`, email),
}

test('personal DS: the owner may write (200); another user, even an app admin, gets 403 and nothing changes', { skip: SKIP }, async () => {
  for (const [name, write] of Object.entries(WRITES)) {
    const id = await newDs(OWNER, name)
    assert.equal((await write(id, OUTSIDER)).status, 403, `${name}: a stranger`)
    assert.equal((await write(id, ADMIN)).status, 403, `${name}: an admin is no owner of a personal DS`)
    const row = await rowOf(id)
    assert.ok(row, `${name}: the DS survives`)
    assert.equal(row.user_email, OWNER)
    assert.equal(row.icon_assets.length, ASSETS.length, `${name}: assets untouched`)
    assert.equal(await logosOf(id), null, `${name}: marks untouched`)
    assert.equal((await write(id, OWNER)).status, 200, `${name}: the owner`)
  }
})

test('personal DS of another user is invisible: no id is a way in (IDOR) and the owner stays the owner', { skip: SKIP }, async () => {
  const id = await newDs(OWNER, 'idor')
  assert.equal((await call('GET', `/api/deck-templates/${id}`, OUTSIDER)).status, 404)
  assert.equal((await call('POST', `/api/deck-templates/${id}/scope`, OUTSIDER, { scope: 'global' })).status, 403)
  assert.equal((await call('POST', `/api/deck-templates/${id}/scope`, ADMIN, { scope: 'global' })).status, 404)
  assert.equal((await rowOf(id)).scope, 'user')
  assert.equal((await call('PATCH', `/api/deck-templates/${id}/logos`, OUTSIDER, { marks: [{ assetId: 'nope', variant: 'color', label: '' }] })).status, 403)
})

test('marks come from the stored assets: an unknown asset id is 400 for the owner, nothing is stored', { skip: SKIP }, async () => {
  const id = await newDs(OWNER, 'unknown-asset')
  assert.equal((await call('PATCH', `/api/deck-templates/${id}/logos`, OWNER, { marks: [{ assetId: 'nope', variant: 'color', label: '' }] })).status, 400)
  assert.equal(await logosOf(id), null)
})

test('global DS: a non-admin gets 403 on every write and canEdit=false; the existing rule lets an app admin edit it', { skip: SKIP }, async () => {
  for (const [name, write] of Object.entries(WRITES)) {
    const id = await newDs(ADMIN, `global ${name}`)
    assert.equal((await call('POST', `/api/deck-templates/${id}/scope`, ADMIN, { scope: 'global' })).status, 200)
    assert.equal(await canEditOf(OUTSIDER, id), false, `${name}: controls hidden for a user of a global DS`)
    assert.equal(await canEditOf(ADMIN, id), true)
    assert.equal((await write(id, OUTSIDER)).status, 403, `${name}: a non-admin user`)
    const row = await rowOf(id)
    assert.ok(row, `${name}: the DS survives`)
    assert.equal(row.icon_assets.length, ASSETS.length)
    assert.equal(await logosOf(id), null)
    assert.equal((await write(id, ADMIN)).status, 200, `${name}: an admin`)
  }
})

test('the scope switch (publishing a DS org-wide) is admin only', { skip: SKIP }, async () => {
  const id = await newDs(OWNER, 'scope')
  assert.equal((await call('POST', `/api/deck-templates/${id}/scope`, OWNER, { scope: 'global' })).status, 403)
  assert.equal((await rowOf(id)).scope, 'user')
})

test('canEdit on the list is true only for the DS the caller owns', { skip: SKIP }, async () => {
  const id = await newDs(OWNER, 'canedit')
  assert.equal(await canEditOf(OWNER, id), true)
  assert.equal(await canEditOf(OUTSIDER, id), undefined, 'a personal DS never reaches the list of someone else')
})
