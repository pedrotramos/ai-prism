// The admin share list and revoke of the Observability Center (item 28, O2): GET /api/admin/shares (a superset of the SH6 list: status and
// owner filters, recipients with their grant, versions, last view) and POST /api/admin/shares/:id/revoke (a reason of 1..500; the revoke, the
// owner's notification and the audit row in ONE transaction). The transitional DELETE was removed by O4 (it answers 404). Scratch database, the routes as the
// NON-OWNER app role, like shares.sh6.test.mjs.
//
//   node --test --test-timeout=300000 tests/routes/adminShares.revoke.test.mjs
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
import { requirePgPort } from '../helpers/requirePgPort.mjs'
requirePgPort(env)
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
delete env.DATABRICKS_APP_PORT
delete env.DATABRICKS_APP_URL
delete env.DATABRICKS_HOST

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const who = (n) => `obsr-${n}-${stamp}@test.invalid`
const OWNER = who('owner')
const BOB = who('bob')
const ADMIN = who('admin')
const DBNAME = `obsr_db_${stamp}`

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

let raw, server, base
const ADMIN_HEADER = { 'x-test-admin': '1' }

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
  env.PGDATABASE = DBNAME
  env.PGUSER = APP_ROLE
  const { default: express } = await import('express')
  const { default: registerAdminShareRoutes } = await import('../../server/domains/artifacts/routes/adminShares.ts')
  const app = express()
  app.use(express.json())
  registerAdminShareRoutes(app, { requireAdmin: (req, res, next) => (req.headers['x-test-admin'] === '1' ? next() : res.status(403).json({ error: 'forbidden' })) })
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
  await raw?.end().catch(() => {})
  if (SKIP) return
  await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [DBNAME]).catch(() => {})
  await superuser(`DROP DATABASE IF EXISTS ${DBNAME}`).catch(() => {})
})

const q = async (sql, params = []) => (await raw.query(sql, params)).rows
let tokenSeq = 0
const token = () => `R${String(++tokenSeq).padStart(5, '0')}${stamp}`.padEnd(22, 'x').slice(0, 22)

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
  return { status: res.status, body: json, text, cacheControl: res.headers.get('cache-control') }
}
const asAdmin = (method, p, body) => call(method, p, ADMIN, body, ADMIN_HEADER)

let sid
async function chat(email) {
  return String((await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'TITULO-PRIVADO', 'm') RETURNING id`, [email]))[0].id)
}
/** a LIVE chat share (no snapshot), with `recipients` as view; returns its id */
async function liveShare({ by = OWNER, expires = '30 days', recipients = [BOB] } = {}) {
  sid ||= await chat(OWNER)
  const id = String(
    (await q(`INSERT INTO shares (token, mode, kind, session_id, title, created_by, expires_at) VALUES ($1, 'live', 'chat', $2, 'TITULO-PRIVADO', $3, CASE WHEN $4 = 'never' THEN NULL ELSE now() + $4::interval END) RETURNING id`, [token(), sid, by, expires]))[0].id
  )
  for (const r of recipients) await q(`INSERT INTO share_recipients (share_id, kind, principal, role, added_by) VALUES ($1, 'user', $2, 'view', $3)`, [id, r, by])
  return id
}
const notes = (id) => q(`SELECT recipient_email, kind, payload FROM user_notifications WHERE payload ->> 'shareId' = $1`, [id])
const audits = (id) => q(`SELECT actor_hash, details FROM admin_audit WHERE action = 'share.revoke' AND target = $1`, [`share:${id}`])

test('POST revoke: a non-admin is refused and changes nothing; a bad id, a missing, blank or over-long reason are 400 with stable codes', { skip: SKIP }, async () => {
  const id = await liveShare()
  assert.equal((await call('POST', `/api/admin/shares/${id}/revoke`, OWNER, { reason: 'mine' })).status, 403, 'not even the share’s owner')
  assert.deepEqual((await asAdmin('POST', '/api/admin/shares/abc/revoke', { reason: 'x' })).body, { error: 'invalid_id' })
  for (const [name, r] of Object.entries({
    'non-admin 403': await call('POST', `/api/admin/shares/${id}/revoke`, OWNER, { reason: 'mine' }),
    'invalid id 400': await asAdmin('POST', '/api/admin/shares/abc/revoke', { reason: 'x' }),
    'no reason 400': await asAdmin('POST', `/api/admin/shares/${id}/revoke`, {}),
    'too long 400': await asAdmin('POST', `/api/admin/shares/${id}/revoke`, { reason: 'x'.repeat(501) }),
    'unknown 404': await asAdmin('POST', '/api/admin/shares/999999999/revoke', { reason: 'x' }),
    'list 200': await asAdmin('GET', '/api/admin/shares?limit=1'),
    'list 400': await asAdmin('GET', '/api/admin/shares?limit=0'),
    'list 403': await call('GET', '/api/admin/shares', OWNER),
  })) assert.equal(r.cacheControl, 'private, no-store', `Cache-Control on ${name} (§5.1)`)
  const cases = [[undefined, 'reason_required'], [{}, 'reason_required'], [{ reason: '' }, 'reason_required'], [{ reason: '  \n\t ' }, 'reason_required'], [{ reason: 42 }, 'reason_required'], [{ reason: 'x'.repeat(501) }, 'reason_too_long']]
  for (const [body, code] of cases) {
    const r = await asAdmin('POST', `/api/admin/shares/${id}/revoke`, body)
    assert.deepEqual([r.status, r.body.error], [400, code], JSON.stringify(body)?.slice(0, 30))
  }
  assert.equal((await q(`SELECT revoked_at FROM shares WHERE id = $1`, [id]))[0].revoked_at, null, 'still active')
  assert.deepEqual(await notes(id), [])
})

test('POST revoke: 204; the revoke, the owner’s notification (the reason as text) and the audit row {by:"admin", reason}; a second call is 404 with nothing more written', { skip: SKIP }, async () => {
  const id = await liveShare()
  const reason = '  <img src=x onerror=alert(1)> shared outside the team  '
  const r = await asAdmin('POST', `/api/admin/shares/${id}/revoke`, { reason })
  assert.equal(r.status, 204, r.text)
  assert.equal(r.cacheControl, 'private, no-store')
  assert.ok((await q(`SELECT revoked_at FROM shares WHERE id = $1`, [id]))[0].revoked_at)
  const n = await notes(id)
  assert.equal(n.length, 1)
  assert.deepEqual([n[0].recipient_email, n[0].kind], [OWNER, 'share.revoked'])
  assert.equal(n[0].payload.reason, '<img src=x onerror=alert(1)> shared outside the team', 'trimmed, markup kept as text')
  const a = await audits(id)
  assert.equal(a.length, 1)
  assert.deepEqual(a[0].details, { by: 'admin', reason: '<img src=x onerror=alert(1)> shared outside the team' })
  assert.ok(!JSON.stringify(a).includes(ADMIN), 'the actor is a hash, never the address')
  const again = await asAdmin('POST', `/api/admin/shares/${id}/revoke`, { reason: 'again' })
  assert.deepEqual([again.status, again.body], [404, { error: 'share_not_found' }])
  assert.equal((await notes(id)).length, 1, 'no second notification')
  assert.equal((await audits(id)).length, 1, 'no second audit row')
  assert.equal((await asAdmin('POST', '/api/admin/shares/999999999/revoke', { reason: 'x' })).status, 404)
  const expired = await liveShare({ expires: '-1 hour' })
  assert.equal((await asAdmin('POST', `/api/admin/shares/${expired}/revoke`, { reason: 'x' })).status, 404, 'an expired share is not active')
})

test('POST revoke: the admin revoking her own share notifies nobody; a refused audit insert rolls the whole revoke back (500, share still active, no notification)', { skip: SKIP }, async () => {
  const mine = await liveShare({ by: ADMIN })
  assert.equal((await asAdmin('POST', `/api/admin/shares/${mine}/revoke`, { reason: 'tidy' })).status, 204)
  assert.deepEqual(await notes(mine), [])
  assert.equal((await audits(mine)).length, 1)

  const id = await liveShare()
  await q(`CREATE FUNCTION ai_prism.obsr_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit refused'; END $$`)
  await q(`CREATE TRIGGER obsr_refuse BEFORE INSERT ON ai_prism.admin_audit FOR EACH ROW WHEN (NEW.action = 'share.revoke') EXECUTE FUNCTION ai_prism.obsr_refuse()`)
  try {
    const r = await asAdmin('POST', `/api/admin/shares/${id}/revoke`, { reason: 'will not stick' })
    assert.equal(r.status, 500)
    assert.equal((await q(`SELECT revoked_at FROM shares WHERE id = $1`, [id]))[0].revoked_at, null, 'no revoke without its audit row')
    assert.deepEqual(await notes(id), [], 'and no notification')
  } finally {
    await q(`DROP TRIGGER obsr_refuse ON ai_prism.admin_audit`)
    await q(`DROP FUNCTION ai_prism.obsr_refuse()`)
  }
})

test('DELETE /api/admin/shares/:id no longer exists (O4): 404 for an admin and for anyone, and the share is untouched', { skip: SKIP }, async () => {
  const id = await liveShare()
  assert.equal((await call('DELETE', `/api/admin/shares/${id}`, OWNER)).status, 404)
  const r = await asAdmin('DELETE', `/api/admin/shares/${id}`)
  assert.equal(r.status, 404, 'route not found, not a revoke')
  assert.equal((await q(`SELECT revoked_at FROM shares WHERE id = $1`, [id]))[0].revoked_at, null, 'still active')
  assert.deepEqual(await notes(id), [])
  assert.deepEqual(await audits(id), [])
})

test('GET list: a superset of the SH6 list (recipientsCount), with status and owner filters, recipients and their grant, no token / title; bad parameters are 400', { skip: SKIP }, async () => {
  const live = await liveShare({ by: OWNER, expires: 'never', recipients: [BOB, 'carol@test.invalid'] })
  const gone = await liveShare({ by: BOB, recipients: [] })
  await asAdmin('POST', `/api/admin/shares/${gone}/revoke`, { reason: 'x' })
  const r = await asAdmin('GET', '/api/admin/shares?limit=100')
  assert.equal(r.status, 200, r.text)
  const item = r.body.items.find((x) => x.id === live)
  assert.ok(item, 'the never-expiring share is active')
  assert.deepEqual([item.status, item.expiresAt, item.createdBy, item.kind, item.mode], ['active', null, OWNER, 'chat', 'live'])
  assert.equal(item.recipientsCount, 2, 'the SH6 card still reads a count')
  assert.equal(item.recipientsTotal, 2)
  assert.deepEqual(item.recipients.map((x) => [x.principal, x.role, x.access]).sort(), [['carol@test.invalid', 'view', 'chat_live_view'], [BOB, 'view', 'chat_live_view']])
  assert.ok(!r.body.items.some((x) => x.id === gone), 'a revoked share is not in the default (active) list')
  for (const leak of ['TITULO-PRIVADO', '"token"', '"snapshot"', '"title"']) assert.ok(!r.text.includes(leak), `${leak} must not reach the admin`)
  const revoked = await asAdmin('GET', '/api/admin/shares?status=revoked&limit=100')
  assert.ok(revoked.body.items.some((x) => x.id === gone && x.status === 'revoked' && x.revokedAt))
  assert.deepEqual((await asAdmin('GET', `/api/admin/shares?status=all&owner=${encodeURIComponent(BOB)}&limit=100`)).body.items.map((x) => x.createdBy), Array(1 + (await q(`SELECT count(*)::int AS n FROM shares WHERE created_by = $1 AND id <> $2`, [BOB, gone]))[0].n).fill(BOB))
  const page = await asAdmin('GET', '/api/admin/shares?status=all&limit=1')
  assert.equal(page.body.items.length, 1)
  assert.ok(page.body.nextCursor)
  const next = await asAdmin('GET', `/api/admin/shares?status=all&limit=1&cursor=${encodeURIComponent(page.body.nextCursor)}`)
  assert.notEqual(next.body.items[0].id, page.body.items[0].id)
  for (const [qs, code] of [['limit=0', 'invalid_limit'], ['limit=101', 'invalid_limit'], ['cursor=garbage', 'invalid_cursor'], ['status=nope', 'invalid_status'], [`owner=${'x'.repeat(300)}`, 'invalid_owner']]) {
    const bad = await asAdmin('GET', `/api/admin/shares?${qs}`)
    assert.deepEqual([bad.status, bad.body.error], [400, code], qs)
  }
  assert.equal((await call('GET', '/api/admin/shares', OWNER)).status, 403)
})
