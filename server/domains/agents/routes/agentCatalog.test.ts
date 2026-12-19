// agents-t5: GET /api/agent-catalog. Identity is mocked (x-test-email); the Studio source runs over the in-memory store whose rank rules mirror
// the real one. Isolation is app-level: the cards are the caller's, never another user's.
//   node --test server/domains/agents/routes/agentCatalog.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { authed } from '../../../routes/authed.ts'
import registerAgentCatalogRoutes from './agentCatalog.ts'
import { createAgentRegistry } from '../agents/sources.ts'
import { createStudioSource } from '../agents/studioSource.ts'
import { fakeStore, GOOD_GRAPH, OWNER, STRANGER, USER } from './studioAgentsFake.ts'

async function start(over: { policy?: Record<string, boolean>; settings?: Parameters<typeof fakeStore>[0]; unreadableSettings?: boolean } = {}) {
  const store = fakeStore(over.settings)
  if (over.unreadableSettings) store.settings = async () => { throw Object.assign(new Error('safe'), { code: 'ECONNREFUSED' }) }
  const who = { email: OWNER, token: 't' }
  const mk = async (name: string, description: string, share?: string) => {
    const a = (await store.create(who, { name, description })) as { id: number }
    if (share) store.agents.get(a.id)!.members.push({ kind: 'user', principal: share, role: 'user' })
    const saved = (await store.putGraph(who, a.id, GOOD_GRAPH, 0)) as { version: number }
    await store.publish(who, a.id, { version: saved.version, validate: () => [] })
    return a.id
  }
  const shared = await mk('Relatório semanal', 'resume a semana', USER)
  const priv = await mk('Segredo do dono', 'só eu')
  const registry = createAgentRegistry([createStudioSource({ store, runGraph: (async () => ({})) as never, modelDeps: (() => ({})) as never, defaultModel: () => 'm' })])
  const app = express()
  app.use(express.json())
  registerAgentCatalogRoutes(app, {
    auth: (req: Request, res: Response, next: NextFunction) => {
      const email = req.headers['x-test-email'] as string
      if (!email) return res.status(401).json({ error: 'no identity' })
      authed(req).email = email
      authed(req).token = `obo-of-${email}`
      next()
    },
    ensureReady: async () => {},
    registry,
    toolPolicy: async () => over.policy ?? {},
  } as never)
  const server = await new Promise<import('node:http').Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const get = async (who: string | null, path: string) => {
    const res = await fetch(base + path, { headers: who ? { 'x-test-email': who } : {} })
    return { status: res.status, json: (await res.json().catch(() => null)) as any, headers: res.headers }
  }
  return { get, shared, priv, close: () => new Promise<void>((r) => server.close(() => r())) }
}

test('401 without identity', async () => {
  const h = await start()
  assert.equal((await h.get(null, '/api/agent-catalog')).status, 401)
  await h.close()
})

test('the owner sees both of her agents; the run-only member only the shared one; a stranger none (scoped in the app, not just RLS)', async () => {
  const h = await start()
  const owner = await h.get(OWNER, '/api/agent-catalog')
  assert.equal(owner.status, 200)
  assert.deepEqual(owner.json.agents.map((a: { key: string }) => a.key).sort(), [`studio:${h.shared}`, `studio:${h.priv}`].sort())
  assert.deepEqual(owner.json.sources, [{ source: 'studio', ok: true }])
  assert.match(owner.headers.get('cache-control') ?? '', /no-store/)
  const member = await h.get(USER, '/api/agent-catalog')
  assert.deepEqual(member.json.agents.map((a: { key: string }) => a.key), [`studio:${h.shared}`])
  assert.equal(member.json.agents[0].access, 'user')
  assert.deepEqual((await h.get(STRANGER, '/api/agent-catalog')).json.agents, [])
  await h.close()
})

test('?q and ?source filter; an unknown source is a 400', async () => {
  const h = await start()
  assert.deepEqual((await h.get(OWNER, '/api/agent-catalog?q=segredo')).json.agents.map((a: { key: string }) => a.key), [`studio:${h.priv}`])
  assert.deepEqual((await h.get(OWNER, '/api/agent-catalog?source=a2a')).json.agents, [])
  const bad = await h.get(OWNER, '/api/agent-catalog?source=nope')
  assert.equal(bad.status, 400)
  assert.equal(bad.json.code, 'invalid_source')
  await h.close()
})

test('the org policy: agents:false answers an empty catalog without asking a source; the Studio switch off does too', async () => {
  const off = await start({ policy: { agents: false } })
  assert.deepEqual((await off.get(OWNER, '/api/agent-catalog')).json, { agents: [], sources: [] })
  await off.close()
  const studioOff = await start({ settings: { studio: false } })
  assert.deepEqual((await studioOff.get(OWNER, '/api/agent-catalog')).json.agents, [])
  await studioOff.close()
})

test('agents_catalog_enabled=false disables the agent catalog route', async () => {
  const h = await start({ settings: { catalog: false } })
  try {
    const response = await h.get(OWNER, '/api/agent-catalog')
    assert.equal(response.status, 404)
    assert.deepEqual(response.json, { error: 'agents_disabled', code: 'agents_disabled' })
  } finally {
    await h.close()
  }
})

test('unreadable catalog setting returns the same disabled 404', async () => {
  const h = await start({ unreadableSettings: true })
  try {
    const response = await h.get(OWNER, '/api/agent-catalog')
    assert.equal(response.status, 404)
    assert.deepEqual(response.json, { error: 'agents_disabled', code: 'agents_disabled' })
  } finally {
    await h.close()
  }
})
