// agents-t10 (design-agents §6.2, T10): the admin routes that register A2A agents in the catalog. The data functions are proven on a real Postgres in
// server/agentCatalog.rls.test.ts; here the ROUTE contract is pinned against the loopback stub and the real guard:
//   - only an admin; the actor is the authenticated admin (no body field names one);
//   - registration fetches the card with NO credential, validates it and stores a bounded summary; a new entry is OFF;
//   - databricks-obo only for a host of this workspace; app-credential only when an admin named a Unity Catalog secret (catalog.schema.secret) the app
//     service principal can read, and it is OFF until it can (needs_secret / secret_forbidden / secret_not_found, with the GRANT to run);
//   - no secret VALUE is ever read from a body or written to a response; every failure carries a code, never the remote's words;
//   - every write route is audited (ADMIN_MUTATION_ROUTES) and has a JSON body class (JSON_ROUTE_LIMITS).
//
//   node --test server/domains/agents/routes/adminAgentCatalog.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { authed } from '../../../routes/authed.ts'
import registerAdminAgentCatalogRoutes from './adminAgentCatalog.ts'
import { ADMIN_MUTATION_ROUTES } from '../../../audit.ts'
import { JSON_ROUTE_LIMITS } from '../../../middleware/security.ts'
import { a2aConfig } from '../a2aGuard.ts'
import { startA2aStub } from '../../../../tests/helpers/a2aStub.mjs'

const ADMIN = 'admin@example.com'
const SECRET = ['sec', Math.random().toString(36).slice(2), 'k'.repeat(14)].join('_')

function fakeStore() {
  const rows = new Map<number, any>()
  let next = 1
  const calls: { fn: string; who: any; args: unknown[] }[] = []
  const shape = (r: any) => ({ ...r })
  return {
    rows, calls,
    async list(who: any) { calls.push({ fn: 'list', who, args: [] }); return [...rows.values()].map(shape) },
    async get(who: any, id: number) { calls.push({ fn: 'get', who, args: [id] }); return rows.has(id) ? shape(rows.get(id)) : null },
    async register(who: any, input: any, status: any) {
      calls.push({ fn: 'register', who, args: [input, status] })
      const row = { id: next++, source: 'a2a', slug: input.slug, cardUrl: input.cardUrl, displayName: input.displayName, description: input.description ?? '', authStrategy: input.authStrategy, providerId: input.providerId ?? null, configStatus: status.status, configErrorCode: status.errorCode, cardPublic: input.cardPublic ?? {}, enabled: false, createdAt: 1, updatedAt: 1 }
      rows.set(row.id, row)
      return shape(row)
    },
    async setConfig(who: any, id: number, status: any, cardPublic?: any) {
      calls.push({ fn: 'setConfig', who, args: [id, status, cardPublic] })
      const r = rows.get(id); if (!r) return null
      Object.assign(r, { configStatus: status.status, configErrorCode: status.errorCode, ...(cardPublic ? { cardPublic } : {}) })
      return shape(r)
    },
    async setEnabled(who: any, id: number, enabled: boolean) {
      calls.push({ fn: 'setEnabled', who, args: [id, enabled] })
      const r = rows.get(id); if (!r) return null
      r.enabled = enabled
      return shape(r)
    },
    async remove(who: any, id: number) { calls.push({ fn: 'remove', who, args: [id] }); return rows.delete(id) },
  }
}

function fakeSecrets(outcome: { code: string | null } = { code: null }) {
  const checks: string[] = []
  return { outcome, checks, async read() { return SECRET }, invalidate() {}, size: () => 0, async check(ref: string) { checks.push(ref); if (outcome.code) throw Object.assign(new Error(outcome.code), { code: outcome.code }) } } as any
}

async function start(opts: { stub: any; strategyHostIsWorkspace?: boolean; env?: Record<string, string>; secrets?: any; providers?: any }) {
  const store = fakeStore()
  const app = express()
  app.use(express.json())
  const auth = (req: Request, _res: Response, next: NextFunction) => { authed(req).email = req.header('x-user') ?? ADMIN; authed(req).token = 'obo-not-a-secret'; next() }
  const requireAdmin = (req: Request, res: Response, next: NextFunction) => (authed(req).email === ADMIN ? next() : void res.status(403).json({ error: 'forbidden', code: 'forbidden' }))
  const cfg = () => a2aConfig({ A2A_ALLOW_INSECURE_LOCAL: '1', ...(opts.strategyHostIsWorkspace === false ? {} : { A2A_ALLOWED_HOSTS: `databricks:127.0.0.1:${opts.stub.port}` }) })
  registerAdminAgentCatalogRoutes(app, { auth, requireAdmin, ensureReady: async () => {}, store: store as any, cfg, env: opts.env ?? {}, secrets: opts.secrets, oauthProviders: opts.providers })
  const server = await new Promise<import('node:http').Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (method: string, path: string, body?: unknown, user?: string) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    return { status: r.status, body: text ? JSON.parse(text) : null, text }
  }
  return { store, call, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) }
}
async function withRoutes<T>(o: { stubOpts?: Record<string, unknown>; strategyHostIsWorkspace?: boolean; env?: Record<string, string>; secrets?: any; providers?: any }, fn: (x: { stub: any; store: ReturnType<typeof fakeStore>; call: any }) => Promise<T>) {
  const stub = await startA2aStub(o.stubOpts ?? {})
  const srv = await start({ stub, strategyHostIsWorkspace: o.strategyHostIsWorkspace, env: o.env, secrets: o.secrets, providers: o.providers })
  try { return await fn({ stub, store: srv.store, call: srv.call }) } finally { await srv.close(); await stub.close() }
}

test('every route is admin-only', async () => {
  await withRoutes({}, async ({ stub, call }) => {
    for (const [m, p, b] of [['GET', '/api/admin/agent-catalog'], ['POST', '/api/admin/agent-catalog', { cardUrl: stub.cardUrl, authStrategy: 'databricks-obo' }], ['POST', '/api/admin/agent-catalog/1/verify', {}], ['PUT', '/api/admin/agent-catalog/1/enabled', { enabled: true }], ['DELETE', '/api/admin/agent-catalog/1']] as const) {
      assert.equal((await call(m, p, b, 'user@example.com')).status, 403, `${m} ${p}`)
    }
    assert.equal(stub.requests.length, 0, 'a refused caller reaches no remote')
  })
})

test('register: the card is fetched with no credential, summarised, stored OFF, and the actor is the admin', async () => {
  await withRoutes({}, async ({ stub, store, call }) => {
    const r = await call('POST', '/api/admin/agent-catalog', { cardUrl: stub.cardUrl, authStrategy: 'databricks-obo', actor: 'x@y.z', enabled: true })
    assert.equal(r.status, 201, r.text)
    assert.equal(stub.requests.length, 1)
    assert.equal(stub.requests[0].headers.authorization, undefined)
    const e = r.body.entry
    assert.equal(e.displayName, 'Agente de teste')
    assert.equal(e.authStrategy, 'databricks-obo')
    assert.equal(e.enabled, false, 'a new entry is off until an admin enables it')
    assert.equal(e.configStatus, 'ok')
    assert.equal(e.runsAs, 'invoker')
    assert.match(e.slug, /^[a-z0-9][a-z0-9_-]{0,63}$/)
    assert.equal(store.calls.find((c) => c.fn === 'register')!.who.email, ADMIN)
    assert.deepEqual(store.rows.get(1).cardPublic.authKinds, ['http'])
    assert.equal(store.rows.get(1).cardPublic.skills[0].id, 'echo')
    assert.ok(!JSON.stringify(r.body).includes('rpc'), 'interface URLs are not kept: a call always uses the card as fetched then')
  })
})

test('register: databricks-obo only for a host of this workspace; the card is refused otherwise and nothing is stored', async () => {
  await withRoutes({ strategyHostIsWorkspace: false }, async ({ stub, store, call }) => {
    const r = await call('POST', '/api/admin/agent-catalog', { cardUrl: stub.cardUrl, authStrategy: 'databricks-obo' })
    assert.equal(r.status, 422)
    assert.equal(r.body.code, 'invalid_card')
    assert.equal(store.rows.size, 0)
    assert.ok(stub.requests.every((q: any) => q.headers.authorization === undefined))
  })
})

test('register: app-credential needs a well-formed UC secret reference; the secret VALUE is never accepted from a body', async () => {
  const secrets = fakeSecrets()
  await withRoutes({ strategyHostIsWorkspace: false, secrets }, async ({ stub, store, call }) => {
    const post = (b: Record<string, unknown>) => call('POST', '/api/admin/agent-catalog', { cardUrl: stub.cardUrl, authStrategy: 'app-credential', ...b })
    assert.equal((await post({})).body.code, 'secret_ref_required')
    for (const bad of ['a.b', 'a.b.*', 'a.b.c.d', 'main.x.y?include_value=false', 5]) assert.equal((await post({ secretRef: bad })).body.code, 'invalid_secret_ref', String(bad))
    assert.equal(secrets.checks.length, 0, 'a malformed reference is never sent to UC')
    const r = await post({ secretRef: 'main.agents.crm_key', secret: SECRET, value: SECRET })
    assert.equal(r.status, 201, r.text)
    assert.equal(r.body.entry.configStatus, 'ok')
    assert.equal(r.body.entry.runsAs, 'app')
    assert.equal(r.body.entry.secretRef, 'main.agents.crm_key')
    assert.deepEqual(secrets.checks, ['main.agents.crm_key'])
    assert.ok(!r.text.includes(SECRET) && !JSON.stringify([...store.rows.values()]).includes(SECRET), 'a value in a body is ignored, never stored or echoed')
    assert.equal(store.rows.get(1).cardPublic.secretRef, 'main.agents.crm_key')
    assert.equal(store.rows.get(1).providerId, null)
    assert.equal((await call('PUT', `/api/admin/agent-catalog/${r.body.entry.id}/enabled`, { enabled: true })).body.entry.enabled, true)
  })
})

test('register: what UC says about the secret is a distinct state with the GRANT to run, and the entry cannot be turned on', async () => {
  for (const [uc, status] of [['secret_forbidden', 'secret_forbidden'], ['secret_not_found', 'secret_not_found'], ['needs_secret', 'needs_secret'], ['secret_unavailable', 'unreachable']] as const) {
    const secrets = fakeSecrets({ code: uc })
    await withRoutes({ strategyHostIsWorkspace: false, secrets, env: { DATABRICKS_CLIENT_ID: 'app-sp-1234' } }, async ({ stub, call }) => {
      const r = await call('POST', '/api/admin/agent-catalog', { cardUrl: stub.cardUrl, authStrategy: 'app-credential', secretRef: 'main.agents.crm_key' })
      assert.equal(r.status, 201, r.text)
      assert.equal(r.body.entry.configStatus, status, uc)
      assert.equal(r.body.entry.configErrorCode, uc)
      assert.equal(r.body.entry.grant, 'GRANT USE CATALOG ON CATALOG `main` TO `app-sp-1234`;\nGRANT USE SCHEMA, READ SECRET ON SCHEMA `main`.`agents` TO `app-sp-1234`;')
      assert.ok(!r.text.includes(SECRET))
      assert.equal((await call('PUT', `/api/admin/agent-catalog/${r.body.entry.id}/enabled`, { enabled: true })).body.code, 'not_ready')
    })
  }
})

test('verify re-checks the secret: once the grant is run the entry becomes ready', async () => {
  const secrets = fakeSecrets({ code: 'secret_forbidden' })
  await withRoutes({ strategyHostIsWorkspace: false, secrets }, async ({ stub, call }) => {
    const id = (await call('POST', '/api/admin/agent-catalog', { cardUrl: stub.cardUrl, authStrategy: 'app-credential', secretRef: 'main.agents.crm_key' })).body.entry.id
    secrets.outcome.code = null
    const v = await call('POST', `/api/admin/agent-catalog/${id}/verify`, {})
    assert.equal(v.body.entry.configStatus, 'ok')
    assert.equal(v.body.entry.secretRef, 'main.agents.crm_key', 'verify keeps the reference')
    assert.equal(secrets.checks.length, 2)
  })
})

test('register: bad input is a 400 with a code; a private or insecure card URL is blocked before any request', async () => {
  await withRoutes({}, async ({ stub, store, call }) => {
    const post = (b: unknown) => call('POST', '/api/admin/agent-catalog', b)
    assert.equal((await post({ authStrategy: 'databricks-obo' })).body.code, 'invalid_card_url')
    assert.equal((await post({ cardUrl: 'x'.repeat(3000), authStrategy: 'databricks-obo' })).body.code, 'invalid_card_url')
    assert.equal((await post({ cardUrl: stub.cardUrl, authStrategy: 'basic' })).body.code, 'invalid_strategy')
    assert.equal((await post({ cardUrl: stub.cardUrl, authStrategy: 'oauth2-user' })).body.code, 'provider_required')
    assert.equal((await post({ cardUrl: stub.cardUrl, authStrategy: 'databricks-obo', displayName: 5 })).body.code, 'invalid_name')
    for (const url of ['https://169.254.169.254/card', 'https://10.0.0.5/card', 'file:///etc/passwd', 'ftp://example.com/card']) {
      const r = await post({ cardUrl: url, authStrategy: 'databricks-obo' })
      assert.equal(r.status, 400, url)
      assert.equal(r.body.code, 'blocked_url', url)
    }
    assert.equal(store.rows.size, 0)
    assert.equal(stub.requests.length, 0)
  })
})

test('register: a card that needs a credential, is not JSON, redirects or is too big is refused with a code and not stored', async () => {
  for (const [cardScenario, status, code] of [['http401', 422, 'auth_required'], ['http403', 422, 'no_access'], ['html', 422, 'invalid_card'], ['redirect', 400, 'blocked_url'], ['huge', 502, 'unavailable'], ['no_interfaces', 422, 'invalid_card']] as const) {
    await withRoutes({ stubOpts: { cardScenario } }, async ({ stub, store, call }) => {
      const r = await call('POST', '/api/admin/agent-catalog', { cardUrl: stub.cardUrl, authStrategy: 'databricks-obo' })
      assert.equal(r.status, status, cardScenario)
      assert.equal(r.body.code, code, cardScenario)
      assert.ok(!r.text.includes('169.254') && !r.text.includes('login'), 'the remote\'s words and locations are not echoed')
      assert.equal(store.rows.size, 0)
    })
  }
})

test('verify re-fetches the card and records the outcome as codes; enable and delete work on an existing entry only', async () => {
  await withRoutes({}, async ({ stub, store, call }) => {
    const id = (await call('POST', '/api/admin/agent-catalog', { cardUrl: stub.cardUrl, authStrategy: 'databricks-obo' })).body.entry.id
    stub.cardScenario = 'no_interfaces'
    const v = await call('POST', `/api/admin/agent-catalog/${id}/verify`, {})
    assert.equal(v.status, 200)
    assert.equal(v.body.entry.configStatus, 'invalid_card')
    assert.equal(v.body.entry.configErrorCode, 'invalid_card')
    assert.equal((await call('PUT', `/api/admin/agent-catalog/${id}/enabled`, { enabled: true })).body.code, 'not_ready')
    stub.cardScenario = 'ok'
    assert.equal((await call('POST', `/api/admin/agent-catalog/${id}/verify`, {})).body.entry.configStatus, 'ok')
    assert.equal((await call('PUT', `/api/admin/agent-catalog/${id}/enabled`, { enabled: true })).body.entry.enabled, true)
    assert.equal((await call('PUT', `/api/admin/agent-catalog/${id}/enabled`, { enabled: 'yes' })).status, 400)
    assert.equal((await call('PUT', `/api/admin/agent-catalog/${id}/enabled`, { enabled: false })).body.entry.enabled, false, 'turning off is always allowed')
    assert.equal((await call('POST', '/api/admin/agent-catalog/999/verify', {})).status, 404)
    assert.equal((await call('PUT', '/api/admin/agent-catalog/abc/enabled', { enabled: true })).status, 400)
    assert.equal((await call('DELETE', `/api/admin/agent-catalog/${id}`)).status, 204)
    assert.equal((await call('DELETE', `/api/admin/agent-catalog/${id}`)).status, 404)
    assert.equal(store.rows.size, 0)
    // verify never sends the card request with a credential
    assert.ok(stub.requests.every((q: any) => q.headers.authorization === undefined))
  })
})

test('list: the entries with their state and the grant, never a secret value or a raw card', async () => {
  await withRoutes({ strategyHostIsWorkspace: false, secrets: fakeSecrets() }, async ({ stub, call }) => {
    await call('POST', '/api/admin/agent-catalog', { cardUrl: stub.cardUrl, authStrategy: 'app-credential', secretRef: 'main.agents.crm_key' })
    const r = await call('GET', '/api/admin/agent-catalog')
    assert.equal(r.status, 200)
    assert.equal(r.body.entries.length, 1)
    assert.equal(r.body.entries[0].secretRef, 'main.agents.crm_key')
    assert.match(r.body.entries[0].grant, /READ SECRET ON SCHEMA `main`\.`agents`/)
    assert.ok(!r.text.includes(SECRET))
    assert.equal(r.body.entries[0].cardPublic, undefined)
    assert.equal(r.body.entries[0].skills.length, 1)
  })
})

test('register: the generated GRANT quotes hyphenated UC identifiers accepted by secretRef validation', async () => {
  await withRoutes({ strategyHostIsWorkspace: false, env: { DATABRICKS_CLIENT_ID: 'sp-id' }, secrets: fakeSecrets({ code: 'secret_forbidden' }) }, async ({ stub, call }) => {
    const r = await call('POST', '/api/admin/agent-catalog', { cardUrl: stub.cardUrl, authStrategy: 'app-credential', secretRef: 'main-prod.agents-prod.api-key' })
    assert.equal(r.status, 201)
    assert.equal(r.body.entry.configStatus, 'secret_forbidden')
    assert.equal(r.body.entry.grant, 'GRANT USE CATALOG ON CATALOG `main-prod` TO `sp-id`;\nGRANT USE SCHEMA, READ SECRET ON SCHEMA `main-prod`.`agents-prod` TO `sp-id`;')
  })
})

test('the write routes are audited and have a JSON body class', () => {
  assert.equal(ADMIN_MUTATION_ROUTES['POST /api/admin/agent-catalog'], 'agent_catalog.register')
  assert.equal(ADMIN_MUTATION_ROUTES['POST /api/admin/agent-catalog/:id/verify'], 'agent_catalog.verify')
  assert.deepEqual(ADMIN_MUTATION_ROUTES['PUT /api/admin/agent-catalog/:id/enabled'], ['agent_catalog.enable', 'agent_catalog.disable'])
  assert.equal(ADMIN_MUTATION_ROUTES['DELETE /api/admin/agent-catalog/:id'], 'agent_catalog.delete')
  const limits = JSON.stringify(JSON_ROUTE_LIMITS)
  for (const p of ['/api/admin/agent-catalog', '/api/admin/agent-catalog/:id/verify', '/api/admin/agent-catalog/:id/enabled', '/api/admin/agent-catalog/:id']) assert.ok(limits.includes(p), p)
})

// ---- oauth2-user (agents-t11) ------------------------------------------------------------------------------------------------------------------

const providersFor = (patterns: string[], present = true) => ({ async get(_w: any, id: string) { return present && id === 'crm' ? { id: 'crm', displayName: 'CRM', hostPatterns: patterns } : null }, async list() { return [] } })

test('oauth2-user registration needs a configured provider whose hosts include the agent\'s own, and fetches the card with no credential', async () => {
  // the stub's host:port is what the provider is allowed to receive the token at
  await withRoutes({ strategyHostIsWorkspace: false }, async ({ stub, call, store }) => {
    const unknown = await withRoutes({ strategyHostIsWorkspace: false, providers: providersFor([], false) }, async ({ stub: s2, call: c2 }) => c2('POST', '/api/admin/agent-catalog', { cardUrl: s2.cardUrl, authStrategy: 'oauth2-user', providerId: 'crm' }))
    assert.equal(unknown.status, 400)
    assert.equal(unknown.body.code, 'unknown_provider')
    const mismatch = await withRoutes({ strategyHostIsWorkspace: false, providers: providersFor(['api.crm.example.com']) }, async ({ stub: s2, call: c2 }) => c2('POST', '/api/admin/agent-catalog', { cardUrl: s2.cardUrl, authStrategy: 'oauth2-user', providerId: 'crm' }))
    assert.equal(mismatch.status, 422)
    assert.equal(mismatch.body.code, 'provider_host_mismatch')
    assert.equal(stub.requests.length, 0, 'nothing here touched this stub')
  })
  const stub = await startA2aStub({})
  const srv = await start({ stub, strategyHostIsWorkspace: false, providers: providersFor([`127.0.0.1:${stub.port}`]) })
  try {
    const r = await srv.call('POST', '/api/admin/agent-catalog', { cardUrl: stub.cardUrl, authStrategy: 'oauth2-user', providerId: 'crm' })
    assert.equal(r.status, 201)
    assert.equal(r.body.entry.authStrategy, 'oauth2-user')
    assert.equal(r.body.entry.providerId, 'crm')
    assert.equal(r.body.entry.runsAs, 'invoker')
    assert.ok(stub.requests.every((q: any) => !q.headers.authorization), 'the card is read with no credential')
  } finally { await srv.close(); await stub.close() }
})
