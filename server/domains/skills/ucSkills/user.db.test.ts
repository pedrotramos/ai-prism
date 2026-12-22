// SK2: migration 0028 (user_skill_prefs, chat_sessions.skill_modes, chat_messages.uc_skills) and the user side of UC skills against a
// scratch Postgres, under the app role (RLS on).
// Proves: a user's modes are theirs alone (IDOR with another user's prefs and session ids), the modes decide what can enter a turn
// (auto joins the router, manual only when picked, off never), a skill the caller cannot read never reaches the router or the prompt,
// the served text is the PINNED copy, and the frontmatter cap lowers auto to manual.
// No Postgres with pgvector -> skipped.
//
//   node --test server/domains/skills/ucSkills/user.db.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import pg from 'pg'
import { authed } from '../../../routes/authed.ts'
import { createAccessChecker } from './access.ts'
import type { AccessChecker } from './access.ts'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../../../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
env.LOCAL_PGVECTOR = '1'
env.APP_AUDIT_HASH_KEY = ['sk2', 'test', 'key', 'not-a-secret'].join('-')
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const A = `sk2-a-${stamp}@test.invalid`
const B = `sk2-b-${stamp}@test.invalid`
const TOK_A = 'tok-a-not-a-secret'
const TOK_B = 'tok-b-not-a-secret'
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

const DB = `sk2_ucskills_${stamp}`
if (!SKIP) {
  await superuser(`CREATE DATABASE ${DB}`)
  const c = new pg.Client(opts(DB))
  await c.connect()
  try {
    if (!(await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])).rows.length && APP_ROLE === 'ai_prism_app') {
      await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    }
    const { migrateUp } = await import('../../../db/migrate.ts')
    const { applyAppGrants } = await import('../../../db/grants.ts')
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
  const db = await import('../../../db/pool.ts')
  await (db as any).closePool?.().catch?.(() => {})
  await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB}' AND pid <> pg_backend_pid()`).catch(() => {})
  await superuser(`DROP DATABASE IF EXISTS ${DB}`).catch(() => {})
})

// ---- fixtures: releases are seeded as the superuser (the admin flow is SK1's) -----------------------------------------------
const SRC = 'uc-skills:main.skills'
async function seed(name: string, over: Record<string, unknown> = {}): Promise<number> {
  const r = await superuser(
    `INSERT INTO ai_prism.uc_skill_releases (source_uri, skill_name, name, title, description, skill_md, body, sha256, status, disable_model_invocation)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [SRC, name, `uc:main.skills/${name}-${stamp}`, `Title ${name}`, `Description of ${name}`, `---\nname: ${name}\ndescription: d\n---\nPINNED ${name}\n`, `PINNED ${name}\n`, `sha-${name}-${stamp}`,
      over.status ?? 'released', over.cap ?? false],
    DB
  )
  return Number(r.rows[0].id)
}

/** A Files API where `allow` lists the (token, skill) pairs that read SKILL.md; every request is recorded (token-spy). */
function files(allow: (token: string, skill: string) => boolean) {
  const calls: { token: string; skill: string }[] = []
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const token = String((init?.headers as Record<string, string>).Authorization).replace(/^Bearer /, '')
    const skill = /\/Skills\/main\/skills\/([^/]+)\/SKILL\.md/.exec(String(url))![1]!
    calls.push({ token, skill })
    return new Response('x', { status: allow(token, skill) ? 200 : 403 })
  }) as unknown as typeof fetch
  const checker: AccessChecker = createAccessChecker({ host: 'https://ws.invalid', fetchImpl })
  return { checker, calls }
}

function asWho(email: string, token: string) {
  return (req: Request, _res: Response, next: NextFunction) => {
    authed(req).email = email
    authed(req).token = token
    next()
  }
}
async function serve(email: string, token: string, checker: AccessChecker) {
  const { default: register } = await import('../routes/ucSkillsUser.ts')
  const app = express()
  app.use(express.json())
  register(app, { auth: asWho(email, token), checker })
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

test('migration 0028 (the next free number above the base and the open PRs): user_skill_prefs has FORCED owner-only RLS; the columns exist; the down migration drops them', { skip: SKIP }, async () => {
  const r = await superuser(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'ai_prism.user_skill_prefs'::regclass`, [], DB)
  assert.deepEqual(r.rows[0], { relrowsecurity: true, relforcerowsecurity: true })
  const cols = await superuser(
    `SELECT table_name, column_name, is_nullable FROM information_schema.columns WHERE table_schema = 'ai_prism' AND ((table_name = 'chat_sessions' AND column_name = 'skill_modes') OR (table_name = 'chat_messages' AND column_name = 'uc_skills')) ORDER BY 1`,
    [],
    DB
  )
  assert.deepEqual(cols.rows, [{ table_name: 'chat_messages', column_name: 'uc_skills', is_nullable: 'YES' }, { table_name: 'chat_sessions', column_name: 'skill_modes', is_nullable: 'NO' }])
  const down = fs.readFileSync(path.join(REPO, 'server', 'migrations', '0028_uc_skill_prefs.down.sql'), 'utf8')
  assert.match(down, /DROP TABLE IF EXISTS ai_prism\.user_skill_prefs/)
  assert.match(down, /DROP COLUMN IF EXISTS skill_modes/)
  assert.match(down, /DROP COLUMN IF EXISTS uc_skills/)
})

test('IDOR: B cannot read, write or delete A\'s prefs, whatever the release id', { skip: SKIP }, async () => {
  const id = await seed('idor')
  const { withTx } = await import('../../../db/pool.ts')
  const { setUserSkillMode } = await import('../../../db/ucSkills.ts')
  assert.equal(await setUserSkillMode(A, TOK_A, id, 'auto'), true)
  const seen = await withTx(B, TOK_B, (c: any) => c.query(`SELECT * FROM user_skill_prefs`), {})
  assert.equal(seen.rows.length, 0, 'B sees none of A\'s rows')
  const upd = await withTx(B, TOK_B, (c: any) => c.query(`UPDATE user_skill_prefs SET mode = 'off'`), {})
  assert.equal(upd.rowCount, 0)
  const del = await withTx(B, TOK_B, (c: any) => c.query(`DELETE FROM user_skill_prefs`), {})
  assert.equal(del.rowCount, 0)
  await assert.rejects(
    withTx(B, TOK_B, (c: any) => c.query(`INSERT INTO user_skill_prefs (user_email, release_id, mode) VALUES ($1, $2, 'auto')`, [A, id]), {}),
    (e: { code?: string }) => e.code === '42501'
  )
  assert.equal((await superuser(`SELECT mode FROM ai_prism.user_skill_prefs WHERE user_email = $1 AND release_id = $2`, [A, id], DB)).rows[0].mode, 'auto', 'A\'s row is untouched')
  // B's own mode for the same release is B's row alone
  assert.equal(await setUserSkillMode(B, TOK_B, id, 'off'), true)
  assert.equal((await superuser(`SELECT mode FROM ai_prism.user_skill_prefs WHERE user_email = $1 AND release_id = $2`, [A, id], DB)).rows[0].mode, 'auto')
})

test('setUserSkillMode: false for an un-released or unknown release (nothing is written)', { skip: SKIP }, async () => {
  const { setUserSkillMode } = await import('../../../db/ucSkills.ts')
  const gone = await seed('gone', { status: 'unreleased' })
  assert.equal(await setUserSkillMode(A, TOK_A, gone, 'auto'), false)
  assert.equal(await setUserSkillMode(A, TOK_A, 999999999, 'auto'), false)
  assert.equal((await superuser(`SELECT count(*)::int AS n FROM ai_prism.user_skill_prefs WHERE release_id = $1`, [gone], DB)).rows[0].n, 0)
})

test('PUT /api/skills/uc/:id/mode: validates the mode, caps a disable-model-invocation skill at manual, 404 for an un-released one; and it only ever writes the caller\'s row', { skip: SKIP }, async () => {
  const free = await seed('route-free')
  const capped = await seed('route-capped', { cap: true })
  const gone = await seed('route-gone', { status: 'unreleased' })
  const { checker } = files(() => true)
  const s = await serve(A, TOK_A, checker)
  try {
    assert.equal((await s.call('PUT', `/api/skills/uc/${free}/mode`, { mode: 'auto' })).status, 200)
    assert.equal((await s.call('PUT', `/api/skills/uc/${free}/mode`, { mode: 'always' })).status, 400)
    assert.equal((await s.call('PUT', `/api/skills/uc/abc/mode`, { mode: 'auto' })).status, 400)
    const c = await s.call('PUT', `/api/skills/uc/${capped}/mode`, { mode: 'auto' })
    assert.equal(c.status, 400)
    assert.equal(c.body.code, 'mode_capped')
    assert.equal((await s.call('PUT', `/api/skills/uc/${capped}/mode`, { mode: 'manual' })).status, 200)
    assert.equal((await s.call('PUT', `/api/skills/uc/${gone}/mode`, { mode: 'auto' })).status, 404)
  } finally {
    await s.close()
  }
  const rows = (await superuser(`SELECT user_email, release_id, mode FROM ai_prism.user_skill_prefs WHERE release_id = ANY($1) ORDER BY release_id`, [[free, capped, gone]], DB)).rows
  assert.deepEqual(rows.map((r) => [r.user_email, Number(r.release_id), r.mode]), [[A, free, 'auto'], [A, capped, 'manual']])
})

test('GET list: released skills with access ok | denied, modes, no body; a denied skill carries no description; an un-released one is absent', { skip: SKIP }, async () => {
  await superuser(`DELETE FROM ai_prism.uc_skill_releases`, [], DB)
  const ok = await seed('list-ok')
  const no = await seed('list-denied')
  const off = await seed('list-gone', { status: 'unreleased' })
  const ch = await seed('list-changed', { status: 'changed' })
  const { listUcSkillsForUser } = await import('./user.ts')
  const { checker, calls } = files((tok, skill) => skill !== 'list-denied' && tok === TOK_A)
  const list = await listUcSkillsForUser({ email: A, token: TOK_A }, { checker })
  const by = Object.fromEntries(list.map((x: any) => [x.id, x]))
  assert.deepEqual(Object.keys(by).map(Number).sort(), [ok, no, ch].sort(), 'the un-released skill is not listed')
  assert.equal(by[ok].access, 'ok')
  assert.equal(by[ok].mode, 'manual', 'nothing configured: manual')
  assert.equal(by[ok].description, 'Description of list-ok')
  assert.equal(by[no].access, 'denied')
  assert.equal(by[no].description, undefined, 'a skill the caller cannot read does not leak its description')
  assert.equal(by[ch].access, 'ok')
  assert.equal(by[ch].changed, true, 'the pin is served; the admin has not re-released the new source text yet')
  for (const x of list) assert.ok(!('body' in x) && !('skillMd' in x), 'the list never carries the text')
  assert.ok(calls.every((c) => c.token === TOK_A), 'token-spy: only the caller\'s token')
  assert.ok(!calls.some((c) => c.skill === 'list-gone'), 'no check for an un-released skill')
  // B has no grant on anything here
  const forB = await listUcSkillsForUser({ email: B, token: TOK_B }, { checker })
  assert.ok(forB.every((x: any) => x.access === 'denied'))
})

test('resolveUcSkills: auto joins the router, manual only when picked, off never (even picked); a denied skill never enters; the pin is served; cap lowers auto to manual', { skip: SKIP }, async () => {
  await superuser(`DELETE FROM ai_prism.uc_skill_releases`, [], DB)
  const { setUserSkillMode } = await import('../../../db/ucSkills.ts')
  const { resolveUcSkills, ucSkillId } = await import('./turn.ts')
  const auto = await seed('r-auto')
  const manual = await seed('r-manual')
  const off = await seed('r-off')
  const denied = await seed('r-denied')
  const capped = await seed('r-capped', { cap: true })
  await superuser(`UPDATE ai_prism.uc_skill_releases SET disable_model_invocation = true WHERE id = $1`, [capped], DB)
  for (const [id, mode] of [[auto, 'auto'], [off, 'off'], [denied, 'auto']] as const) await setUserSkillMode(A, TOK_A, id, mode)
  await superuser(`INSERT INTO ai_prism.user_skill_prefs (user_email, release_id, mode) VALUES ($1, $2, 'auto')`, [A, capped], DB) // a stale pref written before the cap
  const { checker, calls } = files((tok, skill) => skill !== 'r-denied')
  const req = { email: A, token: TOK_A }

  const none = await resolveUcSkills(req, null, [], { checker })
  assert.deepEqual(none.map((s: any) => s.id).sort(), [ucSkillId(auto)].sort(), 'only the auto one competes in the router; manual, off, denied and capped-to-manual stay out')
  assert.ok(!calls.some((c) => c.skill === 'r-manual' || c.skill === 'r-off'), 'a manual or off skill is not even access-checked when nobody picked it')

  const picked = await resolveUcSkills(req, null, [ucSkillId(manual), ucSkillId(off), ucSkillId(denied), ucSkillId(capped)], { checker })
  assert.deepEqual(picked.map((s: any) => s.id).sort(), [ucSkillId(auto), ucSkillId(manual), ucSkillId(capped)].sort(), 'picked manual and capped work; off ignores the pick; denied is refused')
  for (const s of picked) assert.equal((s as any).body, undefined, 'the router never holds a body: it loads after routing')
  assert.ok(calls.every((c) => c.token === TOK_A))
})

test('the session override wins over the user default (and only the chat\'s owner can set it)', { skip: SKIP }, async () => {
  await superuser(`DELETE FROM ai_prism.uc_skill_releases`, [], DB)
  const { setUserSkillMode } = await import('../../../db/ucSkills.ts')
  const { createSession, updateSession, getSession } = await import('../../../db/sessions.ts')
  const { resolveUcSkills, ucSkillId } = await import('./turn.ts')
  const id = await seed('sess')
  await setUserSkillMode(A, TOK_A, id, 'auto')
  const sid = await createSession(A, TOK_A, 'chat', 'm')
  const { checker } = files(() => true)
  const req = { email: A, token: TOK_A }
  assert.equal((await resolveUcSkills(req, sid, [], { checker })).length, 1)
  await updateSession(A, TOK_A, sid, { skill_modes: { [id]: 'off' } })
  assert.equal((await getSession(A, TOK_A, sid)).skill_modes[String(id)], 'off')
  assert.equal((await resolveUcSkills(req, sid, [], { checker })).length, 0, 'the chat turned it off')
  // IDOR: B has the id of A's chat; neither a read nor a write reaches it
  await updateSession(B, TOK_B, sid, { skill_modes: { [id]: 'auto' } })
  assert.equal((await getSession(B, TOK_B, sid)), null)
  assert.deepEqual((await superuser(`SELECT skill_modes FROM ai_prism.chat_sessions WHERE id = $1`, [sid], DB)).rows[0].skill_modes, { [String(id)]: 'off' })
  // B's own resolve with A's session id learns nothing from A's override: it reads no row
  await setUserSkillMode(B, TOK_B, id, 'auto')
  assert.equal((await resolveUcSkills({ email: B, token: TOK_B }, sid, [], { checker })).length, 1, 'B\'s turn uses B\'s default; A\'s chat override is not visible to B')
})

test('hydrate loads the PINNED body and sha256 of what routing selected, and drops a release withdrawn in between', { skip: SKIP }, async () => {
  await superuser(`DELETE FROM ai_prism.uc_skill_releases`, [], DB)
  const { hydrateUcSkills, ucSkillId } = await import('./turn.ts')
  const keep = await seed('h-keep', { status: 'changed' })
  const drop = await seed('h-drop')
  await superuser(`UPDATE ai_prism.uc_skill_releases SET status = 'unreleased' WHERE id = $1`, [drop], DB)
  const sel = [keep, drop].map((id) => ({ id: ucSkillId(id), scope: 'uc', name: `n${id}`, title: `t${id}`, description: 'd' }))
  const out = await hydrateUcSkills({ email: A, token: TOK_A }, sel as any)
  assert.equal(out.skills.length, 1)
  assert.equal(out.skills[0]!.body, 'PINNED h-keep\n', 'a changed release still serves the pinned text')
  assert.deepEqual(out.used, [{ id: keep, name: `uc:main.skills/h-keep-${stamp}`, title: 'Title h-keep', sha256: `sha-h-keep-${stamp}` }])
})

test('perf counts operations: a turn with no released UC skill costs one query and no Files API request; with N skills, one query for the list and one for the bodies', { skip: SKIP }, async () => {
  await superuser(`DELETE FROM ai_prism.uc_skill_releases`, [], DB)
  const { resolveUcSkills, hydrateUcSkills } = await import('./turn.ts')
  const { ucSkillsDbStats } = await import('../../../db/ucSkills.ts')
  const { checker, calls } = files(() => true)
  const req = { email: A, token: TOK_A }
  const count = async (fn: () => Promise<unknown>) => {
    const before = ucSkillsDbStats.transactions
    await fn()
    return ucSkillsDbStats.transactions - before
  }
  assert.deepEqual(await resolveUcSkills(req, null, [], { checker }), [])
  assert.equal(calls.length, 0)
  assert.equal(await count(() => resolveUcSkills(req, null, [], { checker })), 1, 'one transaction for the whole list (releases, prefs and the chat\'s modes together)')
  const ids = [await seed('p1'), await seed('p2'), await seed('p3')]
  const { setUserSkillMode } = await import('../../../db/ucSkills.ts')
  for (const id of ids) await setUserSkillMode(A, TOK_A, id, 'auto')
  const sel = await resolveUcSkills(req, null, [], { checker })
  assert.equal(sel.length, 3)
  const cold = calls.length
  assert.equal(cold, 3, 'cold: one Files API read per candidate')
  await resolveUcSkills(req, null, [], { checker })
  assert.equal(calls.length, cold, 'warm: none')
  assert.equal(await count(() => hydrateUcSkills(req, sel as any)), 1, 'one transaction loads every body')
})
