// GET /api/oauth-connection, GET/PUT /api/admin/oauth-connection, POST /api/admin/oauth-connection/verify (D60, runner-t7).
// Identity and the data layer are fakes that follow the contract of server/db/oauthConnection.ts; RLS, the audit row and the
// health function are proven in server/db/oauthConnection.rls.test.ts.
//
//   node --test server/domains/mcp/routes/oauthConnection.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'

import { authed } from '../../../routes/authed.ts'
import registerOauthConnectionRoutes from './oauthConnection.ts'
import { createOauthConnection } from '../oauthConnection.ts'
import type { OauthSettings } from '../../../../shared/oauthConnection.ts'
import { JSON_ROUTE_LIMITS } from '../../../middleware/security.ts'
import { rateLimit } from '../../../middleware/rateLimit.ts'

const KEY = Buffer.alloc(32, 9).toString('base64')
const ENV = { OAUTH_CONNECTION_CLIENT_ID: 'client-id-canary', DATABRICKS_HOST: 'https://adb-1.example.net', A2A_OAUTH_REDIRECT_BASE: 'https://app.example.com' }
const SUPPORTED = { offlineSchedules: true, budgetUsage: false }

function fakeAuth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email'] as string
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'fake-token-not-a-secret'
  next()
}
const fakeAdmin = (req: Request, res: Response, next: NextFunction) => (req.headers['x-test-admin'] === '1' ? next() : res.status(403).json({ error: 'admin_required' }))

async function serve(over: { env?: Record<string, string | undefined>; supported?: { offlineSchedules: boolean; budgetUsage: boolean }; stored?: OauthSettings | null; tokenStatus?: number; tokenBody?: unknown; schedules?: () => Promise<unknown> } = {}) {
  const state = { settings: over.stored ?? ({ enabled: false, features: { offlineSchedules: false, budgetUsage: false } } as OauthSettings), health: { lastOkAt: null as number | null, lastErrorAt: null as number | null, lastErrorCode: null as string | null }, writes: [] as string[], tokenCalls: 0, logs: [] as string[] }
  const oc = createOauthConnection({
    env: over.env ?? ENV,
    supported: over.supported ?? SUPPORTED,
    readSettings: async () => state.settings,
    readHealth: async () => ({ ...state.health }),
    readGrant: async () => null,
    report: async (ok, code) => {
      if (ok) state.health.lastOkAt = Date.now()
      else {
        state.health.lastErrorAt = Date.now()
        state.health.lastErrorCode = code ?? 'internal'
      }
    },
    fetch: (async () => {
      state.tokenCalls++
      return new Response(JSON.stringify(over.tokenBody ?? { error: 'invalid_grant', error_description: 'secret-canary' }), { status: over.tokenStatus ?? 400 })
    }) as typeof fetch,
    now: () => Date.now(),
  })
  const app = express()
  app.use(express.json())
  registerOauthConnectionRoutes(app, {
    auth: fakeAuth,
    requireAdmin: fakeAdmin,
    env: over.env ?? ENV,
    oauth: oc,
    supported: over.supported ?? SUPPORTED,
    ...(over.schedules ? { schedules: over.schedules as never } : {}),
    db: {
      readSettings: async () => state.settings,
      readHealth: async () => ({ ...state.health }),
      counts: async () => ({ consented: 0, refused: 0 }),
      async writeSettings(email, _t, settings) {
        state.writes.push(`${email}:${JSON.stringify(settings)}`)
        state.settings = settings
      },
    },
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (method: string, path: string, body?: unknown, who: { email?: string; admin?: boolean } = { email: 'ana@example.com', admin: true }) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-forwarded-host': 'app.example.com' }
    if (who.email) headers['x-test-email'] = who.email
    if (who.admin) headers['x-test-admin'] = '1'
    const r = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    let json: any
    try { json = JSON.parse(text) } catch {}
    return { status: r.status, body: json, text }
  }
  return { call, state, close: () => new Promise((r) => server.close(r)) }
}

const ON: OauthSettings = { enabled: true, features: { offlineSchedules: true, budgetUsage: false } }

test('GET /api/oauth-connection: the view of the signed-in user; 401 without identity', async () => {
  const s = await serve()
  try {
    assert.equal((await s.call('GET', '/api/oauth-connection', undefined, {})).status, 401)
    const r = await s.call('GET', '/api/oauth-connection', undefined, { email: 'bob@example.com' })
    assert.equal(r.status, 200)
    assert.equal(r.body.org, 'disabled')
    assert.equal(r.body.user, 'not_consented')
    assert.equal(r.body.features.offline_schedules.reason, 'disabled')
    assert.equal(r.body.features.budget_usage.reason, 'unsupported')
  } finally {
    await s.close()
  }
})

test('AC6 non-admins get 403 on the three admin routes', async () => {
  const s = await serve()
  try {
    const who = { email: 'bob@example.com' }
    assert.equal((await s.call('GET', '/api/admin/oauth-connection', undefined, who)).status, 403)
    assert.equal((await s.call('PUT', '/api/admin/oauth-connection', ON, who)).status, 403)
    assert.equal((await s.call('POST', '/api/admin/oauth-connection/verify', {}, who)).status, 403)
    assert.equal(s.state.writes.length, 0)
    assert.equal(s.state.tokenCalls, 0)
  } finally {
    await s.close()
  }
})

test('admin GET: the view plus presence-only config, settings, supported, redirect URL, scopes, health and counts', async () => {
  const s = await serve({ stored: ON })
  try {
    const r = await s.call('GET', '/api/admin/oauth-connection')
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.config, { clientId: true, host: true, origin: true })
    assert.deepEqual(r.body.settings, ON)
    assert.deepEqual(r.body.supported, SUPPORTED)
    assert.equal(r.body.redirectUrl, 'https://app.example.com/api/oauth-connection/callback')
    assert.ok(r.body.requestedScopes.includes('offline_access') && r.body.requestedScopes.includes('sql'))
    assert.equal(r.body.requestedScopes.includes('billing'), false)
    assert.deepEqual(r.body.health, { lastOkAt: null, lastErrorAt: null, lastErrorCode: null })
    assert.deepEqual(r.body.counts, { consented: 0, refused: 0 })
    for (const canary of ['client-id-canary', 'secret-canary', KEY]) assert.equal(r.text.includes(canary), false, `no ${canary}`) // no schedules source injected: no schedules object either
    assert.equal('schedules' in r.body, false, 'the schedules object is optional: absent until the server reports it')
  } finally {
    await s.close()
  }
})

test('admin GET with nothing configured: presence false, org not_configured once enabled', async () => {
  const s = await serve({ env: {}, stored: ON })
  try {
    const r = await s.call('GET', '/api/admin/oauth-connection')
    assert.deepEqual(r.body.config, { clientId: false, host: false, origin: false })
    assert.equal(r.body.org, 'not_configured')
    assert.equal(r.body.orgCode, 'missing_client_id')
  } finally {
    await s.close()
  }
})

test('AC5 PUT writes the settings (audited by the db layer) and drops the cache; 409 feature_unsupported while a flag is false', async () => {
  const s = await serve()
  try {
    assert.equal((await s.call('GET', '/api/oauth-connection', undefined, { email: 'bob@example.com' })).body.org, 'disabled')
    const ok = await s.call('PUT', '/api/admin/oauth-connection', ON)
    assert.equal(ok.status, 200)
    assert.deepEqual(s.state.writes, [`ana@example.com:${JSON.stringify(ON)}`])
    // the 60 s cache was dropped, so the user sees the change at once
    assert.equal((await s.call('GET', '/api/oauth-connection', undefined, { email: 'bob@example.com' })).body.org, 'ready')
    const before = s.state.writes.length
    const bad = await s.call('PUT', '/api/admin/oauth-connection', { enabled: true, features: { offlineSchedules: true, budgetUsage: true } })
    assert.equal(bad.status, 409)
    assert.equal(bad.body.error, 'feature_unsupported')
    assert.deepEqual(bad.body.features, ['budgetUsage'])
    assert.equal(s.state.writes.length, before, 'nothing written')
  } finally {
    await s.close()
  }
})

test('PUT rejects a malformed body with 400 and writes nothing; turning a feature off is always allowed', async () => {
  const s = await serve({ supported: { offlineSchedules: false, budgetUsage: false } })
  try {
    for (const body of [null, [], {}, { enabled: 'yes', features: {} }, { enabled: true }, { enabled: true, features: { offlineSchedules: 1, budgetUsage: false } }, { enabled: true, features: { offlineSchedules: false, budgetUsage: false }, extra: 1 }]) {
      assert.equal((await s.call('PUT', '/api/admin/oauth-connection', body)).status, 400, JSON.stringify(body))
    }
    assert.equal(s.state.writes.length, 0)
    const off = await s.call('PUT', '/api/admin/oauth-connection', { enabled: true, features: { offlineSchedules: false, budgetUsage: false } })
    assert.equal(off.status, 200)
  } finally {
    await s.close()
  }
})

test('AC7 verify: exactly one token call, the result is a fixed code, and no secret, client id or token value is in the response', async () => {
  const s = await serve({ stored: ON })
  try {
    const r = await s.call('POST', '/api/admin/oauth-connection/verify', {})
    assert.equal(r.status, 200)
    assert.equal(s.state.tokenCalls, 1)
    assert.equal(r.body.ok, true)
    for (const canary of ['client-id-canary', 'secret-canary', KEY]) assert.equal(r.text.includes(canary), false, `no ${canary}`)
    // the outcome was recorded as health: a good answer now
    assert.ok(s.state.health.lastOkAt)
  } finally {
    await s.close()
  }
  const bad = await serve({ stored: ON, tokenStatus: 401, tokenBody: { error: 'invalid_client', error_description: 'secret-canary' } })
  try {
    const r = await bad.call('POST', '/api/admin/oauth-connection/verify', {})
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { ok: false, code: 'invalid_client' })
    assert.equal(bad.state.tokenCalls, 1)
    assert.equal(bad.state.health.lastErrorCode, 'invalid_client')
    assert.equal(r.text.includes('secret-canary'), false)
  } finally {
    await bad.close()
  }
})

test('verify with nothing configured makes no token call', async () => {
  const s = await serve({ env: {}, stored: ON })
  try {
    const r = await s.call('POST', '/api/admin/oauth-connection/verify', {})
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { ok: false, code: 'not_configured' })
    assert.equal(s.state.tokenCalls, 0)
  } finally {
    await s.close()
  }
})

test('AC8 the user status carries no other user\'s data: two users get the same org view and nothing per-person', async () => {
  const s = await serve({ stored: ON })
  try {
    const a = await s.call('GET', '/api/oauth-connection', undefined, { email: 'ana@example.com' })
    const b = await s.call('GET', '/api/oauth-connection', undefined, { email: 'bob@example.com' })
    assert.deepEqual(a.body, b.body)
    for (const text of [a.text, b.text]) assert.equal(/ana@|bob@|counts|consented":\d/.test(text), false)
    assert.equal('counts' in a.body, false)
    assert.equal('config' in a.body, false, 'the admin-only fields never reach a user')
  } finally {
    await s.close()
  }
})

test('the write routes name a JSON class; verify has its own rate bucket (6/min)', () => {
  const has = (m: string, p: string) => JSON_ROUTE_LIMITS.some((r) => r.method === m && r.path === p && r.class === 'default')
  assert.ok(has('PUT', '/api/admin/oauth-connection'))
  assert.ok(has('POST', '/api/admin/oauth-connection/verify'))
  const clock = { t: 1_000_000 }
  const mw = rateLimit({ env: {}, now: () => clock.t })
  const hit = () => {
    let status = 200
    const res = { setHeader() {}, status(n: number) { status = n; return { json() {} } } } as unknown as Response
    mw({ method: 'POST', path: '/api/admin/oauth-connection/verify', headers: { 'x-forwarded-email': 'ana@example.com' } } as unknown as Request, res, () => {})
    return status
  }
  const results = Array.from({ length: 7 }, hit)
  assert.deepEqual(results, [200, 200, 200, 200, 200, 200, 429])
})

test('admin GET: the optional `schedules` object (zero-ops card): integration, key ring state, possibleReuse; never a key, a token or a secret', async () => {
  const view = { integration: true, clientId: 'client-id-canary', ucSecrets: true, keyRingState: 'ok', keyRing: { primary: 'k2', createdAt: 1_700_000_000_000, nextRotationAt: 1_707_776_000_000, lastResult: 'ok' }, possibleReuse: 3 }
  let asked: unknown[] = []
  const s = await serve({ stored: ON, schedules: async function (...a: unknown[]) { asked = a; return view } })
  try {
    const r = await s.call('GET', '/api/admin/oauth-connection')
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.schedules, view)
    assert.deepEqual(asked.map((x) => typeof x), ['object'], 'it is asked with the admin’s identity (email, token) for the key table’s admin read')
    for (const canary of ['secret-canary', KEY]) assert.equal(r.text.includes(canary), false)
    assert.deepEqual(r.body.config, { clientId: true, host: true, origin: true })
  } finally {
    await s.close()
  }
})

test('admin GET: a schedules source that fails costs the card its schedules block, never the whole response', async () => {
  const s = await serve({ stored: ON, schedules: async () => { throw Object.assign(new Error('uc exploded: secret-canary'), { code: 'uc_unavailable' }) } })
  try {
    const r = await s.call('GET', '/api/admin/oauth-connection')
    assert.equal(r.status, 200)
    assert.equal('schedules' in r.body, false)
    assert.equal(r.text.includes('secret-canary'), false)
    assert.equal(r.body.org, 'ready')
  } finally {
    await s.close()
  }
})
