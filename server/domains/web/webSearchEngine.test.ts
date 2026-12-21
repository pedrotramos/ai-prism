// P6: the app-wide default web search engine (admin setting). `native` (default) is the built-in `web_search` tool and its chain;
// anything else is a registered external MCP service the toggle then uses. The managed Databricks web-search MCP is the native
// engine's own backend, so it never appears as an MCP of its own.
//
//   node --test server/domains/web/webSearchEngine.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'

import { authed } from '../../routes/authed.ts'
import registerWebSearchRoutes from './routes/webSearch.ts'
import { buildMcpCatalog } from '../mcp/externalMcp.ts'
import { createWebSearchEngine, engineEnv, NATIVE_ENGINE } from './webSearchEngine.ts'
import { resolveWebSearchBackend, webSearchForTurn, MANAGED_WEB_SEARCH_SERVICE } from './webSearch/index.ts'
import { resetAvailability, markCandidate } from './webSearch/availability.ts'

const TAVILY = 'acme.tools.tavily'

test('the managed web-search MCP is absent from the catalog, with or without an override row or hidden entries', () => {
  for (const rows of [[], [{ serviceName: MANAGED_WEB_SEARCH_SERVICE, displayName: 'x', description: '', hidden: false }]]) {
    for (const includeHidden of [false, true]) {
      const names = buildMcpCatalog(rows as never, { includeHidden }).map((e) => e.connectionName)
      assert.ok(!names.includes(MANAGED_WEB_SEARCH_SERVICE), `includeHidden=${includeHidden}`)
      assert.ok(names.includes('system.ai.slack'))
    }
  }
})

test('a team-registered search MCP still appears as a normal MCP', () => {
  const names = buildMcpCatalog([{ serviceName: TAVILY, displayName: 'Tavily', description: '', hidden: false }] as never).map((e) => e.connectionName)
  assert.ok(names.includes(TAVILY))
})

test('engineEnv: native (default) leaves the environment alone; an external engine pins that one MCP service', () => {
  const base = { WEB_SEARCH_MCP_TOOL: 'old_tool' }
  assert.deepEqual(engineEnv(NATIVE_ENGINE, base), base)
  const env = engineEnv(TAVILY, base)
  const plan = resolveWebSearchBackend(env)
  assert.deepEqual(plan.chain.map((c) => [c.kind, c.service, c.tool]), [['external-mcp', TAVILY, undefined]])
})

test('engineEnv: the kill-switch and an env "off" still win over the selected engine', () => {
  assert.equal(resolveWebSearchBackend(engineEnv(TAVILY, { WEB_SEARCH_DISABLED: '1' })).mode, 'off')
  assert.equal(resolveWebSearchBackend(engineEnv(TAVILY, { WEB_SEARCH_BACKEND: 'off' })).mode, 'off')
})

test('the turn decision follows the selected engine: native registers via the managed candidate, external via its own service', () => {
  resetAvailability()
  const native = resolveWebSearchBackend({}).chain
  markCandidate('u@example.com', native[0]!, 'up')
  assert.equal(webSearchForTurn({ email: 'u@example.com', env: engineEnv(NATIVE_ENGINE, {}) }).registered, true)
  const envExt = engineEnv(TAVILY, {})
  // an explicitly selected engine counts until a call fails (the managed candidate is not in its chain at all)
  assert.deepEqual(resolveWebSearchBackend(envExt).chain.map((c) => c.kind), ['external-mcp'])
  markCandidate('u@example.com', resolveWebSearchBackend(envExt).chain[0]!, 'up')
  const d = webSearchForTurn({ email: 'u@example.com', env: envExt })
  assert.equal(d.registered, true)
  assert.ok(d.shadowedServices.has(TAVILY) && d.shadowedServices.has(MANAGED_WEB_SEARCH_SERVICE))
})

test('createWebSearchEngine: default native, reads the stored engine, caches, invalidates; a failed read is native', async () => {
  let stored: string = TAVILY
  let reads = 0
  let t = 0
  const e = createWebSearchEngine({ read: async () => { reads++; return stored }, now: () => t })
  assert.equal(await e.current('u@example.com', 'tok'), TAVILY)
  stored = NATIVE_ENGINE
  assert.equal(await e.current('u@example.com', 'tok'), TAVILY) // cached
  assert.equal(reads, 1)
  e.invalidate()
  assert.equal(await e.current('u@example.com', 'tok'), NATIVE_ENGINE)
  const bad = createWebSearchEngine({ read: async () => { throw new Error('db') }, now: () => t })
  assert.equal(await bad.current('u@example.com', 'tok'), NATIVE_ENGINE)
})

function fakeAuth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email'] as string
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'fake-token-not-a-secret'
  next()
}
const fakeAdmin = (req: Request, res: Response, next: NextFunction) => (req.headers['x-test-admin'] === '1' ? next() : res.status(403).json({ error: 'admin only' }))

async function serve(initial: string = NATIVE_ENGINE) {
  const state = { engine: initial, writes: [] as string[] }
  const engine = createWebSearchEngine({ read: async () => state.engine })
  const app = express()
  app.use(express.json())
  registerWebSearchRoutes(app, {
    auth: fakeAuth,
    requireAdmin: fakeAdmin,
    env: {},
    engine,
    engineDb: {
      read: async () => state.engine,
      write: async (_email, _token, value) => { state.writes.push(value); state.engine = value },
      options: async () => [{ service: TAVILY, displayName: 'Tavily' }],
    },
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (method: string, body?: unknown, admin = true) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-test-email': 'ana@example.com' }
    if (admin) headers['x-test-admin'] = '1'
    const r = await fetch(`${base}/api/admin/web-search/engine`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    return { status: r.status, body: text ? JSON.parse(text) : null }
  }
  return { call, state, close: () => new Promise((r) => server.close(r)) }
}

test('GET engine: default native with the registered external options', async () => {
  const s = await serve()
  try {
    const r = await s.call('GET')
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { engine: 'native', options: [{ service: TAVILY, displayName: 'Tavily' }] })
  } finally { await s.close() }
})

test('PUT engine: an admin selects a registered MCP and it is persisted; native switches back', async () => {
  const s = await serve()
  try {
    assert.equal((await s.call('PUT', { engine: TAVILY })).status, 200)
    assert.equal(s.state.engine, TAVILY)
    assert.equal((await s.call('GET')).body.engine, TAVILY)
    assert.equal((await s.call('PUT', { engine: 'native' })).status, 200)
    assert.equal(s.state.engine, 'native')
  } finally { await s.close() }
})

test('PUT engine: non-admin 403 and nothing written; unknown service or bad body 400', async () => {
  const s = await serve()
  try {
    assert.equal((await s.call('PUT', { engine: TAVILY }, false)).status, 403)
    assert.equal((await s.call('PUT', { engine: 'acme.tools.nope' })).status, 400)
    assert.equal((await s.call('PUT', { engine: MANAGED_WEB_SEARCH_SERVICE })).status, 400)
    assert.equal((await s.call('PUT', { engine: 5 })).status, 400)
    assert.equal((await s.call('PUT', { engine: 'native', extra: 1 })).status, 400)
    assert.deepEqual(s.state.writes, [])
  } finally { await s.close() }
})

test('webSearchForTurn flags `unavailable` only for a cached, unexpired failure of a configured candidate', () => {
  resetAvailability()
  const env = engineEnv(TAVILY, {})
  const cand = resolveWebSearchBackend(env).chain[0]!
  markCandidate('u@example.com', cand, 'down', { code: 'unavailable' })
  const d = webSearchForTurn({ email: 'u@example.com', env })
  assert.equal(d.registered, false)
  assert.equal(d.unavailable, true)
  // never probed, policy off, or kill-switch: no notice
  resetAvailability()
  assert.equal(webSearchForTurn({ email: 'u@example.com', env: {} }).unavailable, false)
  markCandidate('u@example.com', cand, 'down', { code: 'unavailable' })
  assert.equal(webSearchForTurn({ email: 'u@example.com', env, toolPolicy: { 'web-search': false } }).unavailable, false)
  assert.equal(webSearchForTurn({ email: 'u@example.com', env: { ...env, WEB_SEARCH_DISABLED: '1' } }).unavailable, false)
})
