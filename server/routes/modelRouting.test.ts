// GET/PUT /api/admin/model-routing and the `routing` field of GET /api/models (v2-scope routing T2).
// Identity and the data layer are injected (no Postgres, no workspace); the RLS and the audit row are proven in server/rls.test.js.
//   node --test server/routes/modelRouting.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { authed } from './authed.ts'
import registerModelRoutingRoutes, { readEnabledChatModels } from './modelRouting.ts'
import registerModelRoutes from './models.ts'
import { DEFAULT_ROUTING_POLICY } from '../domains/chat/modelRoutingPolicy.ts'
import type { ModelRoutingPolicy } from '../domains/chat/modelRoutingPolicy.ts'

const ADMIN = 'ana@example.com'
const CATALOG = [
  { id: 'chat-big', label: 'Big', vision: true },
  { id: 'chat-mid', label: 'Mid', vision: true },
  { id: 'chat-small', label: 'Small', vision: false },
]
const FULL = { complex: 'chat-big', balanced: 'chat-mid', fast: 'chat-small' }

const fakeAuth = (req: Request, res: Response, next: NextFunction) => {
  const email = req.headers['x-test-email'] as string
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'obo-token'
  next()
}
const fakeAdmin = (req: Request, res: Response, next: NextFunction) => {
  if (authed(req).email === ADMIN) { authed(req).isAdmin = true; return next() }
  res.status(403).json({ error: 'admin_required', code: 'admin_required' })
}

async function serve(over: { policy?: ModelRoutingPolicy; env?: Record<string, string | undefined>; saveThrows?: boolean; readEnabledThrows?: boolean } = {}) {
  const state = { policy: over.policy ?? { ...DEFAULT_ROUTING_POLICY, tiers: { ...DEFAULT_ROUTING_POLICY.tiers } } }
  const calls: string[] = []
  const store = {
    get: async () => state.policy,
    save: async (email: string, _t: string, policy: ModelRoutingPolicy, o: { admin: boolean }) => {
      calls.push(`save:${email}:admin=${o.admin}`)
      if (over.saveThrows) throw new Error('rls')
      state.policy = policy
    },
    invalidate: () => { calls.push('invalidate') },
  }
  const app = express()
  app.use(express.json())
  registerModelRoutingRoutes(app, { auth: fakeAuth, requireAdmin: fakeAdmin, store, listEnabled: async () => CATALOG, readEnabled: async () => { calls.push('readEnabled'); if (over.readEnabledThrows) throw new Error('catalog down'); return CATALOG }, env: over.env || {} } as unknown as Parameters<typeof registerModelRoutingRoutes>[1])
  registerModelRoutes(app, { auth: fakeAuth, requireAdmin: fakeAdmin, getUserModels: async () => CATALOG, getRoutingPolicy: async () => state.policy, env: over.env || {} } as unknown as Parameters<typeof registerModelRoutes>[1])
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (method: string, path: string, body?: unknown, email: string | null = ADMIN) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (email) headers['x-test-email'] = email
    const r = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    let json: any
    try { json = JSON.parse(text) } catch {}
    return { status: r.status, body: json }
  }
  return { call, calls, state, close: () => new Promise((r) => server.close(r)) }
}
const URL = '/api/admin/model-routing'

test('GET: an absent key reads as shadow with nothing set; effectiveMode follows', async () => {
  const s = await serve()
  try {
    const r = await s.call('GET', URL)
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { mode: 'shadow', effectiveMode: 'shadow', tiers: { complex: null, balanced: null, fast: null }, tierStatus: { complex: 'unset', balanced: 'unset', fast: 'unset' } })
  } finally { await s.close() }
})

test('GET: tierStatus reports disabled and no_vision; MODEL_ROUTER=off shows effectiveMode off but keeps the stored mode', async () => {
  const s = await serve({ policy: { mode: 'on', tiers: { complex: 'chat-big', balanced: 'removed', fast: 'chat-small' } }, env: { MODEL_ROUTER: 'off' } })
  try {
    const r = await s.call('GET', URL)
    assert.equal(r.body.mode, 'on')
    assert.equal(r.body.effectiveMode, 'off')
    assert.deepEqual(r.body.tierStatus, { complex: 'ok', balanced: 'disabled', fast: 'no_vision' })
  } finally { await s.close() }
})

test('a non-admin is 403 on GET and PUT, no identity is 401, and nothing is written', async () => {
  const s = await serve()
  try {
    assert.equal((await s.call('GET', URL, undefined, 'bob@example.com')).status, 403)
    const put = await s.call('PUT', URL, { mode: 'off' }, 'bob@example.com')
    assert.equal(put.status, 403)
    assert.equal(put.body.code, 'admin_required')
    assert.equal((await s.call('PUT', URL, { mode: 'off' }, null)).status, 401)
    assert.deepEqual(s.calls, [])
  } finally { await s.close() }
})

test('PUT: a valid body is saved as the admin (admin flag true) and the policy cache is invalidated', async () => {
  const s = await serve()
  try {
    const r = await s.call('PUT', URL, { mode: 'on', tiers: FULL })
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { ok: true })
    assert.deepEqual(s.calls, ['readEnabled', `save:${ADMIN}:admin=true`, 'invalidate'])
    assert.deepEqual(s.state.policy, { mode: 'on', tiers: FULL })
    assert.equal((await s.call('GET', URL)).body.mode, 'on')
  } finally { await s.close() }
})

test('PUT: each refusal is 400 {error:"invalid_routing", code} and nothing is written', async () => {
  const s = await serve()
  try {
    const cases: [unknown, string][] = [
      [{ mode: 'turbo' }, 'invalid_mode'],
      [{ mode: 'on', tiers: { ...FULL, fast: 'ghost' } }, 'unknown_model'],
      [{ mode: 'shadow', tiers: { fast: 'databricks-gemini-3-1-flash-image' } }, 'image_model'],
      [{ mode: 'on', tiers: { complex: 'chat-big' } }, 'tiers_incomplete'],
      [undefined, 'invalid_mode'],
    ]
    for (const [body, code] of cases) {
      const r = await s.call('PUT', URL, body)
      assert.equal(r.status, 400, code)
      assert.deepEqual(r.body, { error: 'invalid_routing', code })
    }
    assert.deepEqual(s.calls.filter((c) => c !== 'readEnabled'), [])
  } finally { await s.close() }
})

test('PUT: a failed write is a 500 with a stable code, never the cause; the cache is not told it changed', async () => {
  const s = await serve({ saveThrows: true })
  try {
    const r = await s.call('PUT', URL, { mode: 'off' })
    assert.equal(r.status, 500)
    assert.deepEqual(r.body, { error: 'internal_error', code: 'internal_error' })
    assert.ok(!s.calls.includes('invalidate'))
  } finally { await s.close() }
})

test('GET /api/models: routing.available only for mode on with all three tiers on enabled models', async () => {
  const on = await serve({ policy: { mode: 'on', tiers: FULL } })
  try {
    const r = await on.call('GET', '/api/models', undefined, 'bob@example.com')
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.routing, { available: true, tiers: { complex: { id: 'chat-big', label: 'Big' }, balanced: { id: 'chat-mid', label: 'Mid' }, fast: { id: 'chat-small', label: 'Small' } } })
    assert.ok(Array.isArray(r.body.models), 'the existing fields stay')
  } finally { await on.close() }
  for (const [name, over] of [
    ['shadow', { policy: { mode: 'shadow', tiers: FULL } as ModelRoutingPolicy }],
    ['off', { policy: { mode: 'off', tiers: FULL } as ModelRoutingPolicy }],
    ['kill-switch', { policy: { mode: 'on', tiers: FULL } as ModelRoutingPolicy, env: { MODEL_ROUTER: 'off' } }],
    ['a tier disabled later', { policy: { mode: 'on', tiers: { ...FULL, balanced: 'removed' } } as ModelRoutingPolicy }],
    ['default', {}],
  ] as const) {
    const s = await serve(over)
    try {
      const r = await s.call('GET', '/api/models', undefined, 'bob@example.com')
      assert.equal(r.body.routing.available, false, name)
    } finally { await s.close() }
  }
})

test('GET /api/models: a policy read that fails still answers the picker (routing unavailable)', async () => {
  const app = express()
  registerModelRoutes(app, { auth: fakeAuth, getUserModels: async () => CATALOG, getRoutingPolicy: async () => { throw new Error('db down') }, env: {} } as unknown as Parameters<typeof registerModelRoutes>[1])
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  try {
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/models`, { headers: { 'x-test-email': 'bob@example.com' } })
    const j: any = await r.json()
    assert.equal(r.status, 200)
    assert.equal(j.routing.available, false)
    assert.equal(j.models.length, 3)
  } finally { await new Promise((r) => server.close(r)) }
})

test('PUT validates against the org-enabled catalog read directly, never the picker list (which falls back to the static catalog)', async () => {
  const s = await serve()
  try {
    assert.equal((await s.call('PUT', URL, { mode: 'on', tiers: FULL })).status, 200)
    assert.ok(s.calls.includes('readEnabled'))
  } finally { await s.close() }
})

test('PUT fails closed: when the enabled catalog cannot be read it is 503 catalog_unavailable and nothing is written', async () => {
  const s = await serve({ readEnabledThrows: true })
  try {
    const r = await s.call('PUT', URL, { mode: 'on', tiers: FULL })
    assert.equal(r.status, 503)
    assert.deepEqual(r.body, { error: 'catalog_unavailable', code: 'catalog_unavailable' })
    assert.ok(!s.calls.some((c) => c.startsWith('save:') || c === 'invalidate'))
  } finally { await s.close() }
})

test('readEnabledChatModels: a failed read of the overrides rejects (no static-catalog fallback)', async () => {
  await assert.rejects(readEnabledChatModels('a@example.com', 't', async () => { throw new Error('db down') }), /db down/)
})

test('readEnabledChatModels: an admin-disabled curated model and any image model are not enabled chat ids', async () => {
  const overrides = {
    'databricks-claude-sonnet-5-5': { endpointId: 'databricks-claude-sonnet-5-5', enabled: true },
    'databricks-claude-opus-5-5': { endpointId: 'databricks-claude-opus-5-5', enabled: false },
  }
  const ids = (await readEnabledChatModels('a@example.com', 't', async () => overrides)).map((m) => m.id)
  assert.ok(ids.includes('databricks-claude-sonnet-5-5'))
  assert.ok(!ids.includes('databricks-claude-opus-5-5'), 'disabled by the admin')
  assert.ok(!ids.includes('databricks-claude-haiku-4-5'), 'defaultOn:false curated model is not enabled either')
})
