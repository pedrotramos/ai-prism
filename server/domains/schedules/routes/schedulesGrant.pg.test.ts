// The grant routes end to end on a real Postgres (non-owner app role, FORCE RLS) against T2's fake token endpoint and fake SCIM (sched-g-t3,
// design-schedules-jobs.md §15.4, §15.8). The real offlineGrant, the real state ledger, the real encrypted row, the real resume SQL. No real Databricks call.
//
//   state     single use (a replay is refused and never reaches the platform), expires, a forged or foreign state is refused
//   cookie    the nonce cookie is required and must match the state's
//   owner     x-forwarded-email ≠ the state's owner → 403 and nothing is stored; another user's grant is never visible
//   resume    a completed grant resumes the owner's not_authorized schedules from NOW (no back-fill), leaves paused_user / paused_admin / failure pauses alone;
//             DELETE forgets the grant and pauses the active ones as not_authorized
//   logs      no code, state, nonce, token or secret in any console output, log line or response body
//
//   PGPORT=<port> node --test server/domains/schedules/routes/schedulesGrant.pg.test.ts      (skipped without a local Postgres with pgvector)
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import pg from 'pg'

import { authed } from '../../../routes/authed.ts'
import { parseTokenKeys } from '../../../tokenKeys.ts'
import { startFakeOidc } from '../../../../tests/helpers/fakeOidc.mjs'
import { requirePgPort } from '../../../../tests/helpers/requirePgPort.mjs'
import { OFFLINE_SCOPES, BASE_SCOPES } from '../../../../shared/schedulesOauth.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const env = process.env
env.PGHOST ||= '127.0.0.1'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE ||= '1'
env.LOCAL_PGVECTOR = '1'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
const ADMIN_DB = env.PGDATABASE || 'ai_prism'
const SUPERUSER = env.PGUSER
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const SCRATCH = `sgr3_${stamp}`
const conn = (database: string, user = SUPERUSER) => ({ host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 })

async function skipReason(): Promise<string | null> {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client(conn(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string }).code})`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = await skipReason()
const skip = SKIP || false

let raw: pg.Client
let S: typeof import('../../../db/schedules.ts')
let register: typeof import('./schedulesGrant.ts').default
let OG: typeof import('../offlineGrant.ts')
const quiet = { log() {}, warn() {} }
const KEY0 = randomBytes(32)
const RING = parseTokenKeys(`k0:${KEY0.toString('base64')}`)

async function setup() {
  const adm = new pg.Client(conn(ADMIN_DB))
  await adm.connect()
  try {
    const hasRole = await adm.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') await adm.query(fs.readFileSync(path.join(HERE, '..', '..', '..', '..', 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    await adm.query(`CREATE DATABASE ${SCRATCH}`)
  } finally {
    await adm.end()
  }
  raw = new pg.Client(conn(SCRATCH))
  await raw.connect()
  await raw.query(`CREATE EXTENSION IF NOT EXISTS vector`)
  const { migrateUp } = await import('../../../db/migrate.ts')
  const { applyAppGrants } = await import('../../../db/grants.ts')
  await migrateUp(raw, { log: quiet })
  await applyAppGrants(raw, { role: APP_ROLE, log: quiet })
  env.PGDATABASE = SCRATCH // the app's own pool (withTx) from here on: as the app role, FORCE RLS
  env.PGUSER = APP_ROLE
  S = await import('../../../db/schedules.ts')
  OG = await import('../offlineGrant.ts')
  register = (await import('./schedulesGrant.ts')).default
}
if (!SKIP) await setup()

const fake = SKIP ? null! : await startFakeOidc()
after(async () => {
  await fake?.close()
  if (SKIP) return
  await raw?.end().catch(() => {})
  const adm = new pg.Client(conn(ADMIN_DB))
  await adm.connect().catch(() => {})
  await adm.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${SCRATCH}' AND pid <> pg_backend_pid()`).catch(() => {})
  await adm.query(`DROP DATABASE IF EXISTS ${SCRATCH}`).catch(() => {})
  await adm.end().catch(() => {})
})

const COOKIE = '__Host-aip_schedules_grant'
let seq = 0
const owner = (tag: string) => `${tag}-${stamp}-${++seq}@test.invalid`
let clock = Date.now()
const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows
const HOURLY = { freq: 'hourly' as const, minute: 0, tz: 'UTC' }

function fakeAuth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email'] as string
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'fake-user-token-not-a-secret'
  next()
}

const events: object[] = []
let ringDown = false
function mount(schedules?: import('./schedulesGrant.ts').GrantSchedules) {
  const grant = OG.createOfflineGrant({
    ring: () => {
      if (ringDown) throw Object.assign(new Error('uc secrets unreachable'), { code: 'key_unavailable' })
      return RING
    },
    config: () => ({ host: fake.host, clientId: fake.state.clientId, redirectBase: 'http://127.0.0.1:9' }),
    now: () => clock,
    log: (e) => events.push(e)
  })
  const app = express()
  register(app, { auth: fakeAuth, grant, ...(schedules ? { schedules } : {}), env: { SCHEDULES_ENABLED: '1' }, envelopeEnabled: () => true, envelopeGate: async () => true })
  return app
}
async function serve<T>(fn: (base: string) => Promise<T>, schedules?: import('./schedulesGrant.ts').GrantSchedules): Promise<T> {
  const server: Server = await new Promise((r) => {
    const s = mount(schedules).listen(0, '127.0.0.1', () => r(s))
  })
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  } finally {
    await new Promise((r) => server.close(r))
  }
}
const send = (base: string, p: string, as: string, extra: { cookie?: string; method?: string } = {}) =>
  fetch(`${base}${p}`, { method: extra.method ?? 'GET', redirect: 'manual', headers: { 'x-test-email': as, ...(extra.cookie ? { cookie: extra.cookie } : {}) } })
const nonceOf = (res: globalThis.Response) => res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`))!.split(';')[0]!.slice(COOKIE.length + 1)

/** start → the platform's authorize endpoint (the fake) → the return URL path the browser follows */
async function begin(base: string, o: string, qs = 'mode=popup&return=%23%2Fschedules') {
  const res = await send(base, `/api/schedules/grant/start?${qs}`, o)
  assert.equal(res.status, 302)
  const nonce = nonceOf(res)
  const { code, state } = fake.authorize(res.headers.get('location')!, o)
  return { nonce, code, state, callback: `/api/schedules/grant/callback?code=${code}&state=${state}` }
}
const grantRow = async (o: string) => (await q(`SELECT owner_email, state, scopes FROM schedule_grants WHERE owner_email = $1`, [o]))[0]
const sched = async (o: string, over: { status?: string; reason?: string | null; nextRunAt?: string | null } = {}) => {
  const s = await S.createSchedule(o, { name: 'Bitcoin', prompt: 'Qual o preço do bitcoin agora?', cadence: HOURLY as never, language: 'pt' })
  if (over.status) {
    await q(
      `UPDATE schedules SET status = $2, disabled_reason = $3, paused_at = CASE WHEN $2 = 'active' THEN NULL ELSE now() END, next_run_at = $4::timestamptz WHERE id = $1::bigint`,
      [s.id, over.status, over.reason ?? null, over.nextRunAt ?? null]
    )
  }
  return s.id as string
}
const status = async (id: string) => (await q(`SELECT status, disabled_reason, next_run_at, paused_at FROM schedules WHERE id = $1::bigint`, [id]))[0]
const reset = () => {
  fake.state.tokenCalls.length = 0
  fake.state.nextToken.length = 0
  fake.state.nextScim.length = 0
  fake.state.scope = null
  events.length = 0
}
const ALL = [...OFFLINE_SCOPES, ...BASE_SCOPES]

test('the whole popup flow: start → return → one active grant, the page closes itself, and the owner’s not_authorized schedules resume from NOW with no back-fill', { skip }, async () => {
  reset()
  const o = owner('ana')
  const old = new Date(Date.now() - 6 * 3600_000).toISOString()
  const a = await sched(o, { status: 'paused_system', reason: 'not_authorized', nextRunAt: old }) // a stale slot is left behind on purpose
  const b = await sched(o, { status: 'paused_system', reason: 'not_authorized' })
  await serve(async (base) => {
    const f = await begin(base, o)
    const res = await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })
    assert.equal(res.status, 200)
    const html = await res.text()
    assert.ok(html.includes('"ok":true') && /BroadcastChannel/.test(html) && /window\.close\(\)/.test(html))
  })
  const g = await grantRow(o)
  assert.equal(g.state, 'active')
  assert.deepEqual(new Set(g.scopes), new Set(ALL))
  for (const id of [a, b]) {
    const s = await status(id)
    assert.equal(s.status, 'active')
    assert.equal(s.disabled_reason, null)
    assert.equal(s.paused_at, null)
    assert.ok(new Date(s.next_run_at).getTime() > Date.now() - 5000, 'the slot is recomputed from now, never the stale one')
    assert.ok(new Date(s.next_run_at).getTime() > new Date(old).getTime() + 5 * 3600_000, 'the missed slots are not back-filled')
  }
  assert.equal((await q(`SELECT count(*)::int AS n FROM schedule_runs WHERE owner_email = $1`, [o]))[0].n, 0, 'resuming creates no run for a missed slot')
  assert.equal((await q(`SELECT count(*)::int AS n FROM schedule_dispatches WHERE owner_email = $1`, [o]))[0].n, 0)
})

test('resume leaves alone what a grant did not pause: paused_user, paused_admin, a failure-threshold pause, and another user’s schedules', { skip }, async () => {
  reset()
  const o = owner('ana')
  const other = owner('bob')
  const user = await sched(o, { status: 'paused_user' })
  const failing = await sched(o, { status: 'paused_system', reason: 'consecutive_failures' })
  const inactive = await sched(o, { status: 'paused_system', reason: 'owner_inactive' })
  const admin = await sched(o)
  // the admin's pause is the admin's act: the guard trigger refuses it from anyone else, even the superuser
  await raw.query('BEGIN')
  await raw.query(`SELECT set_config('app.user_email', 'admin@test.invalid', true), set_config('app.is_admin', 'on', true)`)
  await raw.query(`UPDATE schedules SET status = 'paused_admin', paused_at = now(), next_run_at = NULL WHERE id = $1::bigint`, [admin])
  await raw.query('COMMIT')
  const theirs = await sched(other, { status: 'paused_system', reason: 'not_authorized' })
  const mine = await sched(o, { status: 'paused_system', reason: 'grant_expired' }) // a lapsed authorization is renewed by the same flow
  await serve(async (base) => {
    const f = await begin(base, o)
    assert.equal((await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })).status, 200)
  })
  assert.equal((await status(mine)).status, 'active')
  for (const id of [user, failing, inactive, admin, theirs]) assert.notEqual((await status(id)).status, 'active', `${id} stays paused`)
  assert.equal((await status(user)).status, 'paused_user')
  assert.equal((await status(admin)).status, 'paused_admin')
  assert.equal((await status(theirs)).disabled_reason, 'not_authorized', 'another user’s schedule is not touched by my grant')
})

test('the state is single use: a replay of the same return is refused 400 state_used, never reaches the platform, and changes nothing', { skip }, async () => {
  reset()
  const o = owner('ana')
  await serve(async (base) => {
    const f = await begin(base, o)
    assert.equal((await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })).status, 200)
    const calls = fake.state.tokenCalls.length
    const again = await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })
    assert.equal(again.status, 400)
    assert.ok((await again.text()).includes('"code":"state_used"'))
    assert.equal(fake.state.tokenCalls.length, calls, 'the replay never reached the token endpoint')
  })
})

test('the state expires: after its 10 minutes the return is refused 400 state_expired and nothing is stored', { skip }, async () => {
  reset()
  const o = owner('ana')
  await serve(async (base) => {
    const f = await begin(base, o)
    clock += 11 * 60_000
    const res = await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })
    assert.equal(res.status, 400)
    assert.ok((await res.text()).includes('"code":"state_expired"'))
  })
  clock = Date.now()
  assert.equal(await grantRow(o), undefined)
  assert.equal(fake.state.tokenCalls.length, 0)
})

test('a forged, truncated or foreign state is refused 400 invalid_state; the platform is never asked', { skip }, async () => {
  reset()
  const o = owner('ana')
  await serve(async (base) => {
    const f = await begin(base, o)
    const other = await begin(base, owner('mallory'))
    for (const bad of ['x'.repeat(40), f.state.slice(0, -4), `${f.state.slice(0, -2)}AA`, other.state.replace(/./, 'Z')]) {
      const res = await send(base, `/api/schedules/grant/callback?code=${f.code}&state=${bad}`, o, { cookie: `${COOKIE}=${f.nonce}` })
      assert.equal(res.status, 400, bad.slice(0, 10))
      assert.ok((await res.text()).includes('"code":"invalid_state"'))
    }
  })
  assert.equal(fake.state.tokenCalls.length, 0)
  assert.equal(await grantRow(o), undefined)
})

test('the nonce cookie is required and must match: none, empty and another browser’s are refused and store nothing', { skip }, async () => {
  reset()
  const o = owner('ana')
  await serve(async (base) => {
    const f = await begin(base, o)
    const wrong = (await begin(base, owner('eve'))).nonce
    for (const cookie of [undefined, `${COOKIE}=`, `${COOKIE}=${wrong}`, `other=${f.nonce}`, `${COOKIE}=${f.nonce.slice(0, -1)}`]) {
      const res = await send(base, f.callback, o, { cookie })
      assert.equal(res.status, 400, String(cookie))
      assert.ok((await res.text()).includes('"code":"invalid_state"'))
    }
    // and the right cookie still works: a refused attempt does not burn the state
    assert.equal((await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })).status, 200)
  })
  assert.equal(fake.state.tokenCalls.length, 1)
})

test('x-forwarded-email ≠ the state’s owner → 403; nothing is stored for either user, no schedule resumes, and the platform is never asked', { skip }, async () => {
  reset()
  const ana = owner('ana')
  const bob = owner('bob')
  const anas = await sched(ana, { status: 'paused_system', reason: 'not_authorized' })
  const bobs = await sched(bob, { status: 'paused_system', reason: 'not_authorized' })
  await serve(async (base) => {
    const f = await begin(base, ana)
    // bob's browser follows ana's link (or a shared browser): the proxy names bob
    const res = await send(base, f.callback, bob, { cookie: `${COOKIE}=${f.nonce}` })
    assert.equal(res.status, 403)
    assert.ok((await res.text()).includes('"code":"grant_identity_mismatch"'))
  })
  assert.equal(fake.state.tokenCalls.length, 0)
  assert.equal(await grantRow(ana), undefined)
  assert.equal(await grantRow(bob), undefined)
  assert.equal((await status(anas)).status, 'paused_system')
  assert.equal((await status(bobs)).status, 'paused_system')
})

test('the platform says the signed-in account is someone else (SCIM userName ≠ the proxy’s email): 403 and the tokens are discarded', { skip }, async () => {
  reset()
  const o = owner('ana')
  const s = await sched(o, { status: 'paused_system', reason: 'not_authorized' })
  fake.state.users.set(o, { active: true, userName: owner('someone-else') })
  await serve(async (base) => {
    const f = await begin(base, o)
    const res = await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })
    assert.equal(res.status, 403)
  })
  fake.state.users.delete(o)
  assert.equal(await grantRow(o), undefined)
  assert.equal((await status(s)).status, 'paused_system')
})

test('a scope grant the allowlist does not cover is refused 400 grant_scope_invalid and resumes nothing', { skip }, async () => {
  reset()
  const o = owner('ana')
  const s = await sched(o, { status: 'paused_system', reason: 'not_authorized' })
  fake.state.scope = `${ALL.join(' ')} all-apis`
  await serve(async (base) => {
    const f = await begin(base, o)
    const res = await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })
    assert.equal(res.status, 400)
    assert.ok((await res.text()).includes('"code":"grant_scope_invalid"'))
  })
  assert.equal(await grantRow(o), undefined)
  assert.equal((await status(s)).status, 'paused_system')
})

test('redirect mode: the return is a 302 to the chat route and the grant is stored', { skip }, async () => {
  reset()
  const o = owner('ana')
  const s = await sched(o, { status: 'paused_system', reason: 'not_authorized' })
  await serve(async (base) => {
    const f = await begin(base, o, 'mode=redirect&return=%23%2Fchat%2Fabc-1')
    const res = await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })
    assert.equal(res.status, 302)
    assert.equal(res.headers.get('location'), '/?schedules_grant=ok#/chat/abc-1')
  })
  assert.equal((await grantRow(o)).state, 'active')
  assert.equal((await status(s)).status, 'active')
})

test('another user never sees my grant: GET answers each caller their own view; a user with no grant sees none', { skip }, async () => {
  reset()
  const ana = owner('ana')
  const bob = owner('bob')
  await serve(async (base) => {
    const f = await begin(base, ana)
    assert.equal((await send(base, f.callback, ana, { cookie: `${COOKIE}=${f.nonce}` })).status, 200)
    const mine = await (await send(base, '/api/schedules/grant', ana)).json()
    const his = await (await send(base, `/api/schedules/grant?owner=${ana}`, bob)).json()
    assert.equal(mine.state, 'active')
    assert.equal(his.state, 'none')
    assert.equal((await send(base, `/api/schedules/grant/${ana}`, bob)).status, 404)
    // bob's DELETE cannot remove ana's grant
    assert.equal((await send(base, `/api/schedules/grant?owner=${ana}`, bob, { method: 'DELETE' })).status, 200)
  })
  assert.equal((await grantRow(ana)).state, 'active')
})

test('DELETE: the grant row is gone, the owner’s active schedules are paused as not_authorized, her paused ones and other users’ are untouched; a second DELETE is idempotent', { skip }, async () => {
  reset()
  const o = owner('ana')
  const other = owner('bob')
  const live = await sched(o)
  const user = await sched(o, { status: 'paused_user' })
  const theirs = await sched(other)
  await serve(async (base) => {
    const f = await begin(base, o)
    assert.equal((await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })).status, 200)
    const res = await send(base, '/api/schedules/grant', o, { method: 'DELETE' })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).state, 'none')
    assert.equal((await send(base, '/api/schedules/grant', o, { method: 'DELETE' })).status, 200)
  })
  assert.equal(await grantRow(o), undefined)
  const s = await status(live)
  assert.deepEqual({ st: s.status, why: s.disabled_reason, next: s.next_run_at }, { st: 'paused_system', why: 'not_authorized', next: null })
  assert.equal((await status(user)).status, 'paused_user')
  assert.equal((await status(theirs)).status, 'active')
})

test('re-authorizing after "Desativar" resumes the schedules it paused, from now', { skip }, async () => {
  reset()
  const o = owner('ana')
  const id = await sched(o)
  await serve(async (base) => {
    await send(base, '/api/schedules/grant', o, { method: 'DELETE' })
    assert.equal((await status(id)).status, 'paused_system')
    const f = await begin(base, o)
    assert.equal((await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })).status, 200)
  })
  const s = await status(id)
  assert.equal(s.status, 'active')
  assert.ok(new Date(s.next_run_at).getTime() > Date.now() - 5000)
})

test('no code, state, nonce, token, refresh token or client secret appears in any console output, log event or response body', { skip }, async () => {
  reset()
  const o = owner('ana')
  const out: string[] = []
  const wrap = (stream: NodeJS.WriteStream) => {
    const orig = stream.write.bind(stream)
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      out.push(String(chunk))
      return (orig as (...a: unknown[]) => boolean)(chunk, ...rest)
    }) as typeof stream.write
    return () => {
      stream.write = orig
    }
  }
  const restore = [wrap(process.stdout), wrap(process.stderr)]
  const bodies: string[] = []
  let secrets: string[] = []
  try {
    await serve(async (base) => {
      const f = await begin(base, o)
      secrets = [f.code, f.state, f.nonce]
      const ok = await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })
      bodies.push(await ok.text(), ok.headers.get('location') ?? '', ...ok.headers.getSetCookie().filter((c) => !c.startsWith(`${COOKIE}=;`)))
      for (const bad of [f.callback, '/api/schedules/grant/callback?code=zzzz&state=forged-state-0123456789']) {
        const r = await send(base, bad, o, { cookie: `${COOKIE}=${f.nonce}` })
        bodies.push(await r.text(), r.headers.get('location') ?? '')
      }
      bodies.push(JSON.stringify(await (await send(base, '/api/schedules/grant', o)).json()))
    })
  } finally {
    for (const r of restore) r()
  }
  const everything = [...out, ...bodies, JSON.stringify(events)].join('\n')
  for (const s of [...secrets, ...fake.state.issued]) assert.ok(!everything.includes(s), `a secret leaked: ${String(s).slice(0, 12)}…`)
    assert.ok(!everything.includes(KEY0.toString('base64')))
})

test('D-5 public client: the code exchange sends client_id in the body, PKCE, and NO Authorization header and NO client_secret', { skip }, async () => {
  reset()
  const o = owner('ana')
  await serve(async (base) => {
    const f = await begin(base, o)
    assert.equal((await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })).status, 200)
  })
  assert.equal(fake.state.tokenCalls.length, 1)
  const call = fake.state.tokenCalls[0]
  assert.equal(call.grant, 'authorization_code')
  assert.equal(call.authOk, true, 'the fake accepts only: no Authorization header, no client_secret, client_id in the body')
  const body = new URLSearchParams(call.body)
  assert.equal(body.get('client_id'), fake.state.clientId)
  assert.ok(body.get('code_verifier'), 'PKCE')
  assert.ok(!body.has('client_secret') && !body.has('client_assertion'))
})

test('key_unavailable at start and at the return: 503 both times, nothing stored, and once the ring is back the SAME return completes (the state was not burnt)', { skip }, async () => {
  reset()
  const o = owner('ana')
  const s = await sched(o, { status: 'paused_system', reason: 'not_authorized' })
  await serve(async (base) => {
    const f = await begin(base, o)
    ringDown = true
    try {
      const down = await send(base, '/api/schedules/grant/start', o)
      assert.equal(down.status, 503)
      const res = await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })
      assert.equal(res.status, 503)
      assert.ok((await res.text()).includes('"code":"key_unavailable"'))
    } finally {
      ringDown = false
    }
    assert.equal(await grantRow(o), undefined)
    assert.equal(fake.state.tokenCalls.length, 0, 'the platform was never asked')
    assert.equal((await status(s)).status, 'paused_system')
    assert.equal((await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })).status, 200)
  })
  assert.equal((await grantRow(o)).state, 'active')
  assert.equal((await status(s)).status, 'active')
})

test('a concurrent revoke cannot leave a schedule active after its grant is deleted (the resume of a completed callback runs AFTER the DELETE)', { skip }, async () => {
  reset()
  const o = owner('ana')
  const id = await sched(o, { status: 'paused_system', reason: 'not_authorized' })
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  let reached!: () => void
  const atResume = new Promise<void>((r) => (reached = r))
  const schedules = {
    async resumeAfterGrant(who: string) {
      reached() // the grant is stored; the resume has not run yet
      await gate
      return S.resumeSchedulesAfterGrant(who)
    },
    pauseAfterRevoke: (who: string) => S.pauseSchedulesNotAuthorized(who)
  }
  await serve(async (base) => {
    const f = await begin(base, o)
    const callback = send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })
    await atResume
    assert.equal((await grantRow(o)).state, 'active', 'the callback stored the grant')
    assert.equal((await send(base, '/api/schedules/grant', o, { method: 'DELETE' })).status, 200)
    assert.equal(await grantRow(o), undefined)
    release()
    assert.equal((await callback).status, 200)
  }, schedules)
  assert.equal(await grantRow(o), undefined)
  const s = await status(id)
  assert.deepEqual({ st: s.status, next: s.next_run_at }, { st: 'paused_system', next: null }, 'no grant ⇒ no active schedule')
})

test('revoke first, then a late replay of the same return: refused (state_used), no grant stored, nothing resumes', { skip }, async () => {
  reset()
  const o = owner('ana')
  const id = await sched(o)
  await serve(async (base) => {
    const f = await begin(base, o)
    assert.equal((await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })).status, 200)
    assert.equal((await send(base, '/api/schedules/grant', o, { method: 'DELETE' })).status, 200)
    const late = await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })
    assert.equal(late.status, 400)
    assert.ok((await late.text()).includes('"code":"state_used"'))
  })
  assert.equal(await grantRow(o), undefined)
  assert.equal((await status(id)).status, 'paused_system')
})

test('the resume itself needs an active grant: with none (or an invalid one), a not_authorized schedule stays paused', { skip }, async () => {
  reset()
  const o = owner('ana')
  const id = await sched(o, { status: 'paused_system', reason: 'not_authorized' })
  assert.equal(await S.resumeSchedulesAfterGrant(o), 0)
  assert.equal((await status(id)).status, 'paused_system')
})

test('the resume needs an ACTIVE grant: an invalid grant row does not resume a paused schedule', { skip }, async () => {
  reset()
  const o = owner('ana')
  const id = await sched(o, { status: 'paused_system', reason: 'not_authorized' })
  await serve(async (base) => {
    const f = await begin(base, o)
    assert.equal((await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })).status, 200)
  })
  await q(`UPDATE schedules SET status = 'paused_system', disabled_reason = 'not_authorized', paused_at = now(), next_run_at = NULL WHERE id = $1::bigint`, [id])
  await q(`UPDATE schedule_grants SET state = 'invalid', code = 'grant_expired' WHERE owner_email = $1`, [o])
  assert.equal(await S.resumeSchedulesAfterGrant(o), 0)
  assert.equal((await status(id)).status, 'paused_system')
  await q(`UPDATE schedule_grants SET state = 'active', code = NULL WHERE owner_email = $1`, [o])
  assert.equal(await S.resumeSchedulesAfterGrant(o), 1, 'the same row, active again, resumes')
})

const DAY = 86_400_000
const sessionEnd = async (o: string) => new Date((await q(`SELECT session_expires_at FROM schedule_grants WHERE owner_email = $1`, [o]))[0].session_expires_at).getTime()

test('T3 §15.19: the stored session end is the BEGIN time + 365 d (± 10 min), not the time of the return', { skip }, async () => {
  reset()
  const o = owner('ana')
  clock = Date.now()
  const t0 = clock
  await serve(async (base) => {
    const f = await begin(base, o)
    clock += 7 * 60_000 // the user takes 7 minutes on the sign-in page
    assert.equal((await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })).status, 200)
  })
  const end = await sessionEnd(o)
  assert.ok(Math.abs(end - (t0 + 365 * DAY)) <= 10 * 60_000, 'begin + 365 d')
  assert.equal(end, t0 + 365 * DAY, 'anchored on the state’s issue time, so never later than the platform’s own end')
  clock = Date.now()
})

test('renew: a new authorization restarts the 365 days from ITS begin, and an expiring grant is active again', { skip }, async () => {
  reset()
  const o = owner('ana')
  clock = Date.now()
  const t0 = clock
  await serve(async (base) => {
    const a = await begin(base, o)
    assert.equal((await send(base, a.callback, o, { cookie: `${COOKIE}=${a.nonce}` })).status, 200)
    assert.equal(await sessionEnd(o), t0 + 365 * DAY)
    // 335 days later the grant is expiring (the session end is 30 days away): the row is aged here because the state ledger refuses a state more than an hour ahead
    await q(`UPDATE schedule_grants SET session_expires_at = now() + interval '20 days' WHERE owner_email = $1`, [o])
    clock = Date.now() + 30 * 60_000 // [Renovar]: a new begin, later than the first
    const t1 = clock
    assert.equal((await (await send(base, '/api/schedules/grant', o)).json()).state, 'expiring')
    const b = await begin(base, o)
    assert.equal((await send(base, b.callback, o, { cookie: `${COOKIE}=${b.nonce}` })).status, 200)
    assert.equal(await sessionEnd(o), t1 + 365 * DAY, 'restarted from the renew’s own begin')
    const view = await (await send(base, '/api/schedules/grant', o)).json()
    assert.equal(view.state, 'active')
    assert.equal(new Date(view.sessionExpiresAt).getTime(), t1 + 365 * DAY)
  })
  clock = Date.now()
})

test('scopes: dashboards.genie is not requested; an echo in the bundle’s vocabulary (aliases) is accepted; a forbidden scope in the echo is refused', { skip }, async () => {
  reset()
  const o = owner('ana')
  await serve(async (base) => {
    const start = await send(base, '/api/schedules/grant/start', o)
    const requested = new URL(start.headers.get('location')!).searchParams.get('scope')!.split(' ')
    assert.ok(!requested.includes('dashboards.genie'), '`genie` suffices')
    assert.deepEqual(new Set(requested), new Set(ALL))
  })
  // an echo in the other vocabulary: every canonical scope replaced by one of its aliases
  const { SCOPE_ALIASES } = await import('../../../../shared/schedulesOauth.ts')
  const inverse = new Map<string, string>()
  for (const [alias, canonical] of Object.entries(SCOPE_ALIASES)) if (!inverse.has(canonical)) inverse.set(canonical, alias)
  fake.state.scope = ALL.map((x) => inverse.get(x) ?? x).join(' ')
  assert.notEqual(fake.state.scope, ALL.join(' '), 'the echo really uses aliases')
  await serve(async (base) => {
    const f = await begin(base, o)
    assert.equal((await send(base, f.callback, o, { cookie: `${COOKIE}=${f.nonce}` })).status, 200)
  })
  assert.equal((await grantRow(o)).state, 'active')
  // the same alias echo plus a forbidden scope
  for (const extra of ['jobs.jobs', 'workspace', 'files.files', 'sandbox']) {
    const bad = owner('mallory')
    fake.state.scope = `${ALL.map((x) => inverse.get(x) ?? x).join(' ')} ${extra}`
    await serve(async (base) => {
      const f = await begin(base, bad)
      const res = await send(base, f.callback, bad, { cookie: `${COOKIE}=${f.nonce}` })
      assert.equal(res.status, 400, extra)
      assert.ok((await res.text()).includes('"code":"grant_scope_invalid"'))
    })
    assert.equal(await grantRow(bad), undefined, `${extra}: nothing stored`)
  }
})
