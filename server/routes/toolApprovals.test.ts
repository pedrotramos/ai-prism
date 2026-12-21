// C-06: POST /api/tool-approvals/:id/decision. Identity is faked (x-test-email), the store is the in-memory contract of the Postgres one
// (server/db/mcpApprovals.ts, proven in isolation.test.js). The CSRF guard and the body-limit table are the real ones.
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import registerToolApprovalRoutes from './toolApprovals.ts'
import { authed } from './authed.ts'
import { csrfGuard } from '../csrfGuard.ts'
import { memoryApprovalStore } from '../domains/mcp/mcpApproval.ts'
import { JSON_ROUTE_LIMITS } from '../middleware/security.ts'

const ANA = 'ana@example.com'
const BOB = 'bob@example.com'

function fakeAuth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email'] as string
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'fake-obo-token'
  next()
}

async function serve() {
  const store = memoryApprovalStore({ timeoutMs: 5000 })
  const app = express()
  app.use(csrfGuard())
  app.use(express.json())
  registerToolApprovalRoutes(app, { store, auth: fakeAuth, ready: async () => {} })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const post = async (id: string, email: string | null, body: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`${base}/api/tool-approvals/${id}/decision`, { method: 'POST', headers: { 'content-type': 'application/json', ...(email ? { 'x-test-email': email } : {}), ...headers }, body: JSON.stringify(body) })
    return { status: r.status, body: await r.json().catch(() => null) as Record<string, unknown> | null }
  }
  return { store, post, close: () => new Promise((r) => server.close(r)) }
}
const mk = (s: Awaited<ReturnType<typeof serve>>, owner = ANA) => s.store.create(owner, 't', { server: 'x', tool: 'create_issue', args: {}, toolCallId: 'c1' })

test('the owner approves once with the nonce; the same nonce again is a 404', async () => {
  const s = await serve()
  try {
    const rec = await mk(s)
    const waiting = s.store.wait(ANA, 't', rec.id, {})
    assert.deepEqual((await s.post(rec.id, ANA, { nonce: rec.nonce, decision: 'approve' })).body, { ok: true, decision: 'approve' })
    assert.equal(await waiting, 'approved')
    const again = await s.post(rec.id, ANA, { nonce: rec.nonce, decision: 'deny' })
    assert.equal(again.status, 404)
    assert.equal(again.body?.error, 'approval_not_found')
  } finally { await s.close() }
})

test('another user, a wrong nonce and an unknown id are all the same 404; nothing is decided', async () => {
  const s = await serve()
  try {
    const rec = await mk(s)
    for (const [email, id, nonce] of [[BOB, rec.id, rec.nonce], [ANA, rec.id, 'x'.repeat(32)], [ANA, 'no-such-id', rec.nonce]] as const) {
      const r = await s.post(id, email, { nonce, decision: 'approve' })
      assert.equal(r.status, 404)
      assert.deepEqual(r.body, { error: 'approval_not_found' })
    }
    assert.equal(await s.store.decide(ANA, 't', rec.id, rec.nonce, 'deny'), true, 'the real owner can still answer: nothing above consumed it')
  } finally { await s.close() }
})

test('a body that is not exactly { nonce, decision } is a 400; no identity is a 401; a cross-site POST is refused by the CSRF guard', async () => {
  const s = await serve()
  try {
    const rec = await mk(s)
    assert.equal((await s.post(rec.id, ANA, { nonce: rec.nonce, decision: 'always' })).status, 400)
    assert.equal((await s.post(rec.id, ANA, { nonce: rec.nonce, decision: 'approve', remember: true })).status, 400, 'no blanket "always allow"')
    assert.equal((await s.post(rec.id, ANA, {})).status, 400)
    assert.equal((await s.post(rec.id, null, { nonce: rec.nonce, decision: 'approve' })).status, 401)
    assert.equal((await s.post(rec.id, ANA, { nonce: rec.nonce, decision: 'approve' }, { 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal(await s.store.decide(ANA, 't', rec.id, rec.nonce, 'approve'), true, 'none of the refused requests consumed the nonce')
  } finally { await s.close() }
})

test('the route has a body-limit class', () => {
  assert.ok(JSON_ROUTE_LIMITS.some((r) => r.method === 'POST' && r.path === '/api/tool-approvals/:id/decision' && r.class === 'default'))
  assert.ok(JSON_ROUTE_LIMITS.some((r) => r.method === 'PUT' && r.path === '/api/admin/mcp-catalog/:name/tool-classes/:tool'))
})
