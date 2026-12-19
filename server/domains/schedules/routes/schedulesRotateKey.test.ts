// POST /api/admin/schedules/rotate-key ("Rotacionar chave agora", design §15.19.5): admin only, behind the CSRF guard, a small JSON class, audited, one
// rotateNow() per click, and an answer of {primary, createdAt} only. Identity, the rotation and the audit are fakes.
//
//   node --test server/domains/schedules/routes/schedulesRotateKey.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'

import { authed } from '../../../routes/authed.ts'
import registerSchedulesRotateKeyRoutes from './schedulesRotateKey.ts'
import { csrfGuard } from '../../../csrfGuard.ts'
import { JSON_ROUTE_LIMITS } from '../../../middleware/security.ts'
import { ADMIN_MUTATION_ROUTES } from '../../../audit.ts'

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
    // audit BEFORE acting: a 'started' row, then a 'completed' row with the new primary (two rows, same action)
    assert.deepEqual(s.state.audits, [{ outcome: 'started' }, { outcome: 'completed', primary: 'k3' }])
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

test('a rotation that fails answers a fixed code and logs nothing of the error text; the started row and a failed row are written', async () => {
  const s = await serve({ rotate: async () => { throw Object.assign(new Error('uc said: secret-canary k1 bytes'), { code: 'uc_unavailable' }) } })
  try {
    const r = await s.post(ADMIN)
    assert.equal(r.status, 503)
    const text = await r.text()
    assert.ok(!text.includes('secret-canary'), text)
    assert.deepEqual(JSON.parse(text), { error: 'rotation_failed', code: 'uc_unavailable' })
    assert.deepEqual(s.state.audits, [{ outcome: 'started' }, { outcome: 'failed', code: 'uc_unavailable' }])
  } finally { await s.close() }
})

test('audit before acting: when the started row cannot be written nothing rotates (0 UC calls) and the answer is the fixed audit_failed', async () => {
  const s = await serve({ audit: async () => { throw new Error('audit store unavailable: secret-canary') } })
  try {
    const r = await s.post(ADMIN)
    assert.equal(r.status, 503)
    const text = await r.text()
    assert.ok(!text.includes('secret-canary'), text)
    assert.deepEqual(JSON.parse(text), { error: 'audit_failed', code: 'audit_failed' })
    assert.equal(s.state.rotations, 0, 'no unaudited rotation: the key is not touched')
    assert.equal(s.state.audits.length, 0)
  } finally { await s.close() }
})

test('when only the outcome row fails the rotation stands: the started row is there, the answer is 200 with the result', async () => {
  const s = await serve({
    audit: async (_who, details) => {
      if (details.outcome === 'completed') throw new Error('audit store unavailable')
      s2.push(details)
    },
  })
  const s2: unknown[] = []
  try {
    const r = await s.post(ADMIN)
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), { primary: 'k3', createdAt: 1_800_000_000_000 })
    assert.equal(s.state.rotations, 1)
    assert.deepEqual(s2, [{ outcome: 'started' }])
  } finally { await s.close() }
})

test('the route has a body-limit class and an audit classification', () => {
  assert.ok(JSON_ROUTE_LIMITS.some((r) => r.method === 'POST' && r.path === '/api/admin/schedules/rotate-key' && r.class === 'default'))
  assert.equal(ADMIN_MUTATION_ROUTES['POST /api/admin/schedules/rotate-key'], 'schedules.rotate_key')
})
