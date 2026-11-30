// SK1: migration 0025 (ai_prism.uc_skill_releases) and the admin routes against a scratch Postgres, under the app role (RLS on).
// Proves: every user reads the releases, only an admin writes, each mutation writes its admin_audit row in the SAME transaction,
// a change at the source flips a release to 'changed' while the PINNED body stays, and a re-release replaces the pin.
// No Postgres with pgvector -> skipped.
//
//   node --test server/ucSkills/releases.db.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import pg from 'pg'
import { authed } from '../routes/authed.ts'
import { sha256Hex } from './source.ts'
import type { UcSkillsSource } from './source.ts'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const env = process.env
env.PGHOST ||= '127.0.0.1'
env.PGPORT ||= '55432'
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
// the keyed audit hash: audit.ts reads this once at import; released_by_hash stores only the keyed scheme
env.APP_AUDIT_HASH_KEY = ['sk1', 'test', 'key', 'not-a-secret'].join('-')
env.LOCAL_PGVECTOR = '1'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const ADMIN = `sk1-admin-${stamp}@test.invalid`
const USER = `sk1-user-${stamp}@test.invalid`
const quiet = { log() {}, warn() {}, info() {}, error() {}, debug() {} }
const opts = (database: string | undefined) => ({ host: env.PGHOST, port: Number(env.PGPORT), user: SUPERUSER, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason(): Promise<string | null> {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string; message?: string }).code || (e as Error).message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false

async function superuser(sql: string, params: unknown[] = [], database: string | undefined = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}

const DB = `sk1_ucskills_${stamp}`
if (!SKIP) {
  await superuser(`CREATE DATABASE ${DB}`)
  const c = new pg.Client(opts(DB))
  await c.connect()
  try {
    if (!(await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])).rows.length && APP_ROLE === 'ai_prism_app') {
      await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    }
    const { migrateUp } = await import('../db/migrate.ts')
    const { applyAppGrants } = await import('../db/grants.ts')
    await migrateUp(c, { log: quiet })
    await applyAppGrants(c, { role: APP_ROLE, log: quiet } as any) // any: JS option bag
  } finally {
    await c.end().catch(() => {})
  }
  env.PGDATABASE = DB
  env.PGUSER = APP_ROLE
}

after(async () => {
  if (SKIP) return
  const db = await import('../db.ts')
  await (db as any).closePool?.().catch?.(() => {})
  await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB}' AND pid <> pg_backend_pid()`).catch(() => {})
  await superuser(`DROP DATABASE IF EXISTS ${DB}`).catch(() => {})
})

// the "workspace": one skill whose SKILL.md the test edits between calls
let current = ''
const skillMd = (body: string) => `---\nname: sales-review\ndescription: Review a sales deck\n---\n${body}\n`
const fakeSource: UcSkillsSource = {
  kind: 'uc-skills',
  label: 'main.skills',
  async list() {
    return [{ name: 'sales-review' }]
  },
  async get() {
    return { etag: 'release-etag', description: null, from: 'api' as const }
  },
  async readBundle() {
    return { skillMd: current, files: [] }
  },
}

function asWho(email: string, admin: boolean) {
  return (req: Request, _res: Response, next: NextFunction) => {
    authed(req).email = email
    authed(req).token = 'fake-obo-token-not-a-secret'
    ;(req as Request & { isAdmin?: boolean }).isAdmin = admin
    next()
  }
}

async function serve(email: string, admin: boolean) {
  const { default: register } = await import('../routes/ucSkills.ts')
  const app = express()
  app.use(express.json())
  const gate = asWho(email, admin)
  const requireAdmin = (req: Request, res: Response, next: NextFunction) => ((req as Request & { isAdmin?: boolean }).isAdmin ? next() : res.status(403).json({ error: 'admin_required', code: 'admin_required' }))
  register(app, { auth: gate, requireAdmin, makeSource: () => fakeSource, probe: async () => ({ state: 'on' as const }) })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  return { call, close: () => new Promise((r) => server.close(r)) }
}

const SOURCE = 'uc-skills:main.skills'
const audit = async (action: string) => (await superuser(`SELECT target, details FROM ai_prism.admin_audit WHERE action = $1 ORDER BY id`, [action], DB)).rows

test('migration 0025: uc_skill_releases exists with RLS forced; the down migration drops it', { skip: SKIP }, async () => {
  const r = await superuser(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'ai_prism.uc_skill_releases'::regclass`, [], DB)
  assert.deepEqual(r.rows[0], { relrowsecurity: true, relforcerowsecurity: true })
  const down = fs.readFileSync(path.join(REPO, 'server', 'migrations', '0025_uc_skills.down.sql'), 'utf8')
  assert.match(down, /DROP TABLE IF EXISTS ai_prism\.uc_skill_releases/)
})

test('a non-admin gets 403 on every admin route and writes nothing', { skip: SKIP }, async () => {
  const s = await serve(USER, false)
  try {
    for (const [m, p, b] of [
      ['GET', '/api/admin/uc-skills'],
      ['PUT', '/api/admin/uc-skills/sources', { sources: [SOURCE] }],
      ['GET', `/api/admin/uc-skills/discover?source=${encodeURIComponent(SOURCE)}`],
      ['POST', '/api/admin/uc-skills/release', { source: SOURCE, skill: 'sales-review' }],
      ['POST', '/api/admin/uc-skills/resync'],
      ['DELETE', '/api/admin/uc-skills/1'],
      ['GET', '/api/admin/uc-skills/1/diff'],
    ] as const) {
      assert.equal((await s.call(m, p, b)).status, 403, `${m} ${p}`)
    }
  } finally {
    await s.close()
  }
  assert.equal((await superuser(`SELECT count(*)::int AS n FROM ai_prism.uc_skill_releases`, [], DB)).rows[0].n, 0)
})

test('sources: validated, stored, audited (uc_skills.sources) in one transaction', { skip: SKIP }, async () => {
  const s = await serve(ADMIN, true)
  try {
    assert.equal((await s.call('PUT', '/api/admin/uc-skills/sources', { sources: ['http://evil.invalid'] })).status, 400)
    assert.equal((await s.call('PUT', '/api/admin/uc-skills/sources', { sources: [SOURCE, SOURCE] })).status, 200)
    const g = await s.call('GET', '/api/admin/uc-skills')
    assert.deepEqual(g.body.sources, [SOURCE], 'deduplicated')
    assert.equal(g.body.probes[SOURCE].state, 'on')
  } finally {
    await s.close()
  }
  assert.equal((await audit('uc_skills.sources')).length, 1)
})

test('release pins the body and our sha256; discover shows it as released; a change at the source flips it to changed and the PIN stays; re-release replaces the pin; un-release; each audited', { skip: SKIP }, async () => {
  const s = await serve(ADMIN, true)
  try {
    current = skillMd('v1 body')
    let d = await s.call('GET', `/api/admin/uc-skills/discover?source=${encodeURIComponent(SOURCE)}`)
    assert.deepEqual(d.body.skills.map((x: { name: string; state: string }) => [x.name, x.state]), [['sales-review', 'new']])

    const rel = await s.call('POST', '/api/admin/uc-skills/release', { source: SOURCE, skill: 'sales-review' })
    assert.equal(rel.status, 200, JSON.stringify(rel.body))
    const id = rel.body.release.id
    assert.equal(rel.body.release.status, 'released')
    assert.equal(rel.body.release.sha256, sha256Hex(skillMd('v1 body')))
    assert.equal(rel.body.release.name, 'uc:main.skills/sales-review')

    // an unchanged resync leaves it released and writes no audit row
    assert.equal((await s.call('POST', '/api/admin/uc-skills/resync')).body.changed, 0)
    assert.equal((await audit('uc_skill.changed')).length, 0)

    current = skillMd('v2 body, edited upstream')
    const rs = await s.call('POST', '/api/admin/uc-skills/resync')
    assert.equal(rs.body.changed, 1)
    const list = await s.call('GET', '/api/admin/uc-skills')
    const row = list.body.releases.find((r: { id: number }) => r.id === id)
    assert.equal(row.status, 'changed')
    assert.equal(row.body, 'v1 body\n', 'the pinned body is served until the admin re-releases')
    assert.equal(row.latestSha256, sha256Hex(skillMd('v2 body, edited upstream')))

    const diff = await s.call('GET', `/api/admin/uc-skills/${id}/diff`)
    assert.equal(diff.status, 200)
    assert.deepEqual(diff.body.lines.filter((l: { t: string }) => l.t !== 'same').map((l: { t: string; text: string }) => `${l.t}:${l.text}`), ['del:v1 body', 'add:v2 body, edited upstream'])

    const re = await s.call('POST', '/api/admin/uc-skills/release', { source: SOURCE, skill: 'sales-review' })
    assert.equal(re.body.release.status, 'released')
    assert.equal(re.body.release.id, id, 'same row: the release id is stable')
    assert.equal(re.body.release.body, 'v2 body, edited upstream\n')

    assert.equal((await s.call('DELETE', `/api/admin/uc-skills/${id}`)).status, 200)
    const after = (await s.call('GET', '/api/admin/uc-skills')).body.releases.find((r: { id: number }) => r.id === id)
    assert.equal(after.status, 'unreleased')
    assert.equal((await s.call('DELETE', `/api/admin/uc-skills/${id}`)).status, 200, 'idempotent')
  } finally {
    await s.close()
  }
  assert.equal((await audit('uc_skill.release')).length, 1)
  assert.equal((await audit('uc_skill.rerelease')).length, 1)
  assert.equal((await audit('uc_skill.changed')).length, 1)
  assert.equal((await audit('uc_skill.unrelease')).length, 1, 'the second DELETE is a no-op and writes nothing')
  const rel = (await audit('uc_skill.release'))[0]!
  assert.equal(rel.details.sha256, sha256Hex(skillMd('v1 body')))
  assert.equal(rel.details.source, SOURCE)
  assert.ok(!JSON.stringify(rel.details).includes('v1 body'), 'the audit never carries the skill text')
})

test('RLS: any user reads the releases; the app role cannot write without the admin flag', { skip: SKIP }, async () => {
  const { withTx } = await import('../db/pool.ts')
  const rows = await withTx(USER, 'fake-obo-token-not-a-secret', (c: any) => c.query(`SELECT id FROM uc_skill_releases`), {})
  assert.ok(rows.rows.length >= 1, 'a plain user reads the released list')
  await assert.rejects(
    withTx(USER, 'fake-obo-token-not-a-secret', (c: any) => c.query(`UPDATE uc_skill_releases SET status = 'released', body = 'owned'`), {}).then((r: any) => {
      if (r.rowCount === 0) throw Object.assign(new Error('no rows'), { code: 'RLS_DENIED' })
    }),
    (e: { code?: string }) => e.code === 'RLS_DENIED' || e.code === '42501'
  )
  await assert.rejects(
    withTx(USER, 'fake-obo-token-not-a-secret', (c: any) => c.query(`INSERT INTO uc_skill_releases (source_uri, skill_name, name, title, description, body, sha256, status) VALUES ('x','y','z','t','d','b','h','released')`), {}),
    (e: { code?: string }) => e.code === '42501'
  )
})

test('resync audits a new source hash even while status remains changed', { skip: SKIP }, async () => {
  const s = await serve(ADMIN, true)
  const base = (await audit('uc_skill.changed')).length // earlier tests of this file already wrote rows
  try {
    await s.call('PUT', '/api/admin/uc-skills/sources', { sources: [SOURCE] })
    current = skillMd('v1 body')
    await s.call('POST', '/api/admin/uc-skills/release', { source: SOURCE, skill: 'sales-review' })

    current = skillMd('v2 body')
    await s.call('POST', '/api/admin/uc-skills/resync')
    assert.equal((await audit('uc_skill.changed')).length, base + 1)

    current = skillMd('v3 body')
    await s.call('POST', '/api/admin/uc-skills/resync')
    const latest = (await s.call('GET', '/api/admin/uc-skills')).body.releases[0]
    assert.equal(latest.latestSha256, sha256Hex(skillMd('v3 body')))

    const rows = await audit('uc_skill.changed')
    assert.equal(rows.length, base + 2, 'each persisted source hash change needs its own audit row')
    assert.equal(rows[base + 1].details.sourceSha256, sha256Hex(skillMd('v3 body')))
  } finally {
    await s.close()
  }
})


test('unrelease audit carries the source etag of the released pin', { skip: SKIP }, async () => {
  const s = await serve(ADMIN, true)
  const before = await audit('uc_skill.unrelease')
  try {
    await s.call('PUT', '/api/admin/uc-skills/sources', { sources: [SOURCE] })
    current = skillMd('pinned body')
    const released = await s.call('POST', '/api/admin/uc-skills/release', { source: SOURCE, skill: 'sales-review' })
    await s.call('DELETE', `/api/admin/uc-skills/${released.body.release.id}`)
  } finally {
    await s.close()
  }
  const rows = await audit('uc_skill.unrelease')
  assert.equal(rows.length, before.length + 1)
  assert.equal(rows.at(-1)?.details.etag, 'release-etag')
})

test('released_by_hash is keyed because every user can read the release row', { skip: SKIP }, async () => {
  const s = await serve(ADMIN, true)
  try {
    await s.call('PUT', '/api/admin/uc-skills/sources', { sources: [SOURCE] })
    current = skillMd('pinned body')
    const released = await s.call('POST', '/api/admin/uc-skills/release', { source: SOURCE, skill: 'sales-review' })
    const row = await superuser(`SELECT released_by_hash FROM ai_prism.uc_skill_releases WHERE id = $1`, [released.body.release.id], DB)
    assert.equal(String(row.rows[0].released_by_hash).startsWith('h2:'), true, 'the release actor must use the keyed HMAC scheme')
  } finally {
    await s.close()
  }
})

test('releasedByHash: keyed (h2:) with a key, NULL without one (never the unsalted fallback)', async () => {
  const { releasedByHash } = await import('../db/ucSkills.ts')
  assert.match(releasedByHash('a@x.invalid', { key: 'k' }) as string, /^h2:[0-9a-f]{12}$/)
  assert.equal(releasedByHash('a@x.invalid', { key: '' }), null)
  assert.equal(releasedByHash('', { key: 'k' }), null)
})

test('sources: removing a source that still has an active pinned release is refused (409 source_has_releases); un-release first, then it can go', { skip: SKIP }, async () => {
  const other = 'uc-skills:main.other'
  const s = await serve(ADMIN, true)
  try {
    assert.equal((await s.call('PUT', '/api/admin/uc-skills/sources', { sources: [SOURCE, other] })).status, 200)
    current = skillMd('pinned body')
    const rel = await s.call('POST', '/api/admin/uc-skills/release', { source: SOURCE, skill: 'sales-review' })
    const id = rel.body.release.id
    // dropping the source that holds the pin: refused, the list is unchanged
    const refused = await s.call('PUT', '/api/admin/uc-skills/sources', { sources: [other] })
    assert.equal(refused.status, 409)
    assert.equal(refused.body.code, 'source_has_releases')
    assert.deepEqual((await s.call('GET', '/api/admin/uc-skills')).body.sources, [SOURCE, other])
    // dropping a source without pins is fine
    assert.equal((await s.call('PUT', '/api/admin/uc-skills/sources', { sources: [SOURCE] })).status, 200)
    // after the un-release the pinned source can go too
    await s.call('DELETE', `/api/admin/uc-skills/${id}`)
    assert.equal((await s.call('PUT', '/api/admin/uc-skills/sources', { sources: [] })).status, 200)
    // an orphan (source gone from the list) is still returned by the admin GET with its release
    const list = (await s.call('GET', '/api/admin/uc-skills')).body
    assert.deepEqual(list.sources, [])
    assert.ok(list.releases.some((r: { id: number; status: string }) => r.id === id && r.status === 'unreleased'))
  } finally {
    await s.close()
  }
})
