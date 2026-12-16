// POST /api/admin/schedules/rotate-key ("Rotacionar chave agora", design §15.19.5): admin only, behind the CSRF guard, a small JSON class, audited, one
// rotateNow() per click, and an answer of {primary, createdAt} only. Identity, the rotation and the audit are fakes.
//
//   node --test server/routes/schedulesRotateKey.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'

import { authed } from './authed.ts'
import registerSchedulesRotateKeyRoutes from './schedulesRotateKey.ts'
import { csrfGuard } from '../csrfGuard.ts'
import { JSON_ROUTE_LIMITS } from '../middleware/security.ts'
import { ADMIN_MUTATION_ROUTES } from '../audit.ts'

function fakeAuth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email'] as string
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'fake-token-not-a-secret'
  next()
}
const fakeAdmin = function requireAdmin(req: Request, res: Response, next: NextFunction) {
  return req.headers['x-test-admin'] === '1' ? next() : res.status(403).json({ error: 'admin_required' })
}

async function serve(over: {
  rotate?: () => Promise<{ primary: string; createdAt: number }>
  audit?: (_who: { email: string; token: string | null }, details: Record<string, unknown>) => Promise<void>
} = {}) {
  const state = { rotations: 0, audits: [] as unknown[] }
  const app = express()
  app.use('/api', csrfGuard())
  app.use(express.json())
  registerSchedulesRotateKeyRoutes(app, {
    auth: fakeAuth,
    requireAdmin: fakeAdmin,
    rotate: over.rotate ?? (async () => { state.rotations++; return { primary: 'k3', createdAt: 1_800_000_000_000 } }),
    audit: over.audit ?? (async (_who, details) => { state.audits.push(details) }),
  })
  const server = await new Promise<import('node:http').Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const post = (headers: Record<string, string> = {}) => fetch(`${base}/api/admin/schedules/rotate-key`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' })
  return { state, post, close: () => new Promise<void>((r) => server.close(() => r())) }
}
const ADMIN = { 'x-test-email': 'admin@example.com', 'x-test-admin': '1' }

test('an admin rotates once and gets {primary, createdAt} and nothing else; one audit row, never a key', async () => {
  const s = await serve()
  try {
    const r = await s.post(ADMIN)
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), { primary: 'k3', createdAt: 1_800_000_000_000 })
    assert.equal(s.state.rotations, 1)
    assert.equal(s.state.audits.length, 1)
    assert.ok(!JSON.stringify(s.state.audits).match(/key bytes|secret/i))
  } finally { await s.close() }
})

test('a non-admin is refused (403) and nothing rotates; an anonymous caller is refused (401)', async () => {
  const s = await serve()
  try {
    assert.equal((await s.post({ 'x-test-email': 'user@example.com' })).status, 403)
    assert.equal((await s.post()).status, 401)
    assert.equal(s.state.rotations, 0)
    assert.equal(s.state.audits.length, 0)
  } finally { await s.close() }
})

test('CSRF: a cross-site request is refused before the handler runs', async () => {
  const s = await serve()
  try {
    const r = await s.post({ ...ADMIN, 'sec-fetch-site': 'cross-site' })
    assert.equal(r.status, 403)
    assert.equal(s.state.rotations, 0)
  } finally { await s.close() }
})

test('a rotation that fails answers a fixed code and logs nothing of the error text; no audit row for a failure', async () => {
  const s = await serve({ rotate: async () => { throw Object.assign(new Error('uc said: secret-canary k1 bytes'), { code: 'uc_unavailable' }) } })
  try {
    const r = await s.post(ADMIN)
    assert.equal(r.status, 503)
    const text = await r.text()
    assert.ok(!text.includes('secret-canary'), text)
    assert.deepEqual(JSON.parse(text), { error: 'rotation_failed', code: 'uc_unavailable' })
    assert.equal(s.state.audits.length, 0)
  } finally { await s.close() }
})

test('a successful rotation is not reported as successful when its required audit write fails', async () => {
  const s = await serve({ audit: async () => { throw new Error('audit store unavailable') } })
  try {
    const r = await s.post(ADMIN)
    assert.equal(s.state.rotations, 1, 'the key rotation already happened and must not be repeated automatically')
    assert.equal(s.state.audits.length, 0)
    assert.notEqual(r.status, 200, 'the route must not claim the required audit was recorded')
    // the key HAS rotated and the audit row is missing: the answer says exactly that, with fixed codes and no secret
    const body = (await r.json()) as Record<string, unknown>
    assert.deepEqual(body, { error: 'audit_failed', code: 'audit_failed', rotated: true, primary: 'k3', createdAt: 1_800_000_000_000 })
  } finally { await s.close() }
})

test('the route has a body-limit class and an audit classification', () => {
  assert.ok(JSON_ROUTE_LIMITS.some((r) => r.method === 'POST' && r.path === '/api/admin/schedules/rotate-key' && r.class === 'default'))
  assert.equal(ADMIN_MUTATION_ROUTES['POST /api/admin/schedules/rotate-key'], 'schedules.rotate_key')
})
