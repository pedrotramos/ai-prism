// GET /api/pins, PUT and DELETE /api/pins/:kind/:ref (F1). Identity, the store and the agent lookup are fakes that follow the contracts of
// pinsStore.ts; the RLS is proven by server/db/pins.rls.test.ts and the target checks by pinsStore.pg.test.ts.
//
//   node --test server/domains/pins/pins.routes.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'

import { authed } from '../../routes/authed.ts'
import registerPinRoutes from './routes/pins.ts'
import type { PinStore, PutResult } from './pinsStore.ts'
import { JSON_ROUTE_LIMITS } from '../../middleware/security.ts'
import { deletePinResponse, pinsResponse, putPinResponse } from '../../../shared/contracts/pins.ts'

function fakeAuth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email'] as string
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'fake-token-not-a-secret'
  next()
}

async function serve(opts: { visible?: (kind: string, ref: string) => boolean; agents?: string[]; fail?: boolean; limit?: boolean } = {}) {
  const rows = new Map<string, { kind: string; ref: string; pinnedAt: string }[]>()
  const calls: string[] = []
  const store: PinStore = {
    async list(email) {
      if (opts.fail) throw new Error('db down')
      return (rows.get(String(email)) ?? []) as never
    },
    async put(email, _t, kind, ref, agentVisible): Promise<PutResult> {
      calls.push(`put ${kind} ${ref}`)
      if (kind === 'agent' ? !agentVisible : opts.visible && !opts.visible(kind, ref)) return { status: 'not_found' }
      if (opts.limit) return { status: 'limit' }
      const mine = rows.get(String(email)) ?? []
      let p = mine.find((x) => x.kind === kind && x.ref === ref)
      if (!p) mine.unshift((p = { kind, ref, pinnedAt: new Date().toISOString() }))
      rows.set(String(email), mine)
      return { status: 'ok', pin: p as never }
    },
    async remove(email, _t, kind, ref) {
      calls.push(`remove ${kind} ${ref}`)
      rows.set(String(email), (rows.get(String(email)) ?? []).filter((x) => !(x.kind === kind && x.ref === ref)))
    },
  }
  const app = express()
  app.use(express.json())
  registerPinRoutes(app, { auth: fakeAuth, store, canSeeAgent: async (_e, _t, key) => (opts.agents ?? []).includes(key) })
  const server = app.listen(0)
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (method: string, path: string, email: string | null = 'ana@test.invalid') => {
    const r = await fetch(`${base}${path}`, { method, headers: email ? { 'x-test-email': email } : {} })
    return { status: r.status, body: await r.json().catch(() => null) }
  }
  return { call, calls, close: () => server.close() }
}

test('PUT pins a visible target and GET lists it by the contract; pinning twice is one pin', async () => {
  const s = await serve()
  const a = await s.call('PUT', '/api/pins/chat/12')
  assert.equal(a.status, 200)
  assert.equal(putPinResponse.safeParse(a.body).success, true)
  await s.call('PUT', '/api/pins/chat/12')
  const g = await s.call('GET', '/api/pins')
  assert.equal(pinsResponse.safeParse(g.body).success, true)
  assert.equal(g.body.pins.length, 1)
  assert.deepEqual(await s.call('GET', '/api/pins', 'bia@test.invalid').then((r) => r.body), { pins: [] })
  s.close()
})

test('a target the caller cannot see is a 404 that looks like a missing one (no existence oracle), and nothing is stored', async () => {
  const s = await serve({ visible: () => false, agents: [] })
  for (const p of ['/api/pins/chat/99', '/api/pins/project/99', '/api/pins/artifact/deck:99', '/api/pins/agent/studio:99']) {
    const r = await s.call('PUT', p)
    assert.equal(r.status, 404, p)
    assert.deepEqual(r.body, { error: 'not_found', code: 'not_found' })
  }
  assert.deepEqual((await s.call('GET', '/api/pins')).body, { pins: [] })
  s.close()
})

test('an agent is checked against the catalog the caller can run; a visible one pins', async () => {
  const s = await serve({ agents: ['studio:5'] })
  assert.equal((await s.call('PUT', '/api/pins/agent/studio:5')).status, 200)
  assert.equal((await s.call('PUT', '/api/pins/agent/studio:6')).status, 404)
  assert.equal((await s.call('PUT', '/api/pins/agent/not-a-key')).status, 400)
  s.close()
})

test('a malformed kind or reference is a 400 before the store is touched', async () => {
  const s = await serve()
  for (const p of ['/api/pins/folder/1', '/api/pins/chat/abc', '/api/pins/artifact/deck', '/api/pins/artifact/video:1', '/api/pins/project/1.5', `/api/pins/chat/${'9'.repeat(40)}`]) {
    const r = await s.call('PUT', p)
    assert.equal(r.status, 400, p)
    assert.equal(r.body.error, 'invalid_pin')
  }
  assert.deepEqual(s.calls, [])
  s.close()
})

test('the cap answers a clean 409 pin_limit', async () => {
  const s = await serve({ limit: true })
  const r = await s.call('PUT', '/api/pins/chat/1')
  assert.equal(r.status, 409)
  assert.equal(r.body.code, 'pin_limit')
  s.close()
})

test('DELETE unpins and answers ok whether or not it was pinned; it needs identity', async () => {
  const s = await serve()
  await s.call('PUT', '/api/pins/project/3')
  const delRes = await s.call('DELETE', '/api/pins/project/3')
  assert.equal(deletePinResponse.safeParse(delRes.body).success, true)
  const del = await s.call('DELETE', '/api/pins/project/3')
  assert.equal(deletePinResponse.safeParse(del.body).success, true)
  assert.deepEqual((await s.call('GET', '/api/pins')).body, { pins: [] })
  assert.equal((await s.call('GET', '/api/pins', null)).status, 401)
  s.close()
})

test('a store failure is a 500 internal_error with no detail', async () => {
  const s = await serve({ fail: true })
  const r = await s.call('GET', '/api/pins')
  assert.equal(r.status, 500)
  assert.deepEqual(r.body, { error: 'internal_error' })
  s.close()
})

test('the write routes have a JSON body-limit class', () => {
  const listed = JSON_ROUTE_LIMITS.map((r: { method: string; path: string }) => `${r.method} ${r.path}`)
  assert.ok(listed.includes('PUT /api/pins/:kind/:ref'))
  assert.ok(listed.includes('DELETE /api/pins/:kind/:ref'))
})

test('GET asks the catalog about every agent pin: a revoked one, and one whose lookup throws, are not listed (fail closed)', async () => {
  const visible = new Set(['studio:1'])
  const store: PinStore = {
    async list() { return ['studio:1', 'studio:2', 'studio:3'].map((ref) => ({ kind: 'agent' as const, ref, pinnedAt: 't' })).concat([{ kind: 'chat' as never, ref: '9', pinnedAt: 't' }]) },
    async put() { return { status: 'not_found' } },
    async remove() {},
  }
  const app = express()
  registerPinRoutes(app, { auth: fakeAuth, store, canSeeAgent: async (_e, _t, key) => { if (key === 'studio:3') throw new Error('source down'); return visible.has(key) } })
  const server = app.listen(0)
  const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/pins`, { headers: { 'x-test-email': 'ana@test.invalid' } })
  assert.deepEqual((await r.json()).pins.map((p: { ref: string }) => p.ref), ['studio:1', '9'])
  server.close()
})
