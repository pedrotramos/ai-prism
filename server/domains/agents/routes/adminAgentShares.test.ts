// agents-t4 (design-agents §6.2, D3): the admin queue of broad Studio-agent shares. The data function (aip_admin_decide_agent_share) is proven
// on a real Postgres in server/agentSharing.rls.test.ts and server/db/studioAgentsApi.pg.test.ts; here the ROUTE contract is pinned: only an admin,
// the admin identity is the caller's (never a body field), the hash the admin reviewed travels to the decision, the outcomes map to the
// 404 / 403 own_request / 409 hash_mismatch codes, a rejection and a revoke need a reason, and a decision is ONE call.
//
//   node --test server/domains/agents/routes/adminAgentShares.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { authed } from '../../../routes/authed.ts'

import registerAdminAgentShareRoutes from './adminAgentShares.ts'
import { ADMIN_MUTATION_ROUTES } from '../../../audit.ts'
import { JSON_ROUTE_LIMITS } from '../../../middleware/security.ts'

const ADMIN = 'admin@example.com'
const USER = 'user@example.com'
const HASH = 'a'.repeat(64)

const GRAPH = {
  nodes: [
    { id: 't', type: 'trigger_chat', config: {} },
    { id: 'a', type: 'agent', config: { instructions: '', prompt: '{{input}}', tools: [{ kind: 'web-search' }, { kind: 'mcp-external', connectionName: 'crm' }] } },
    { id: 'o', type: 'output_reply', config: { template: '{{a.output}}' } },
  ],
  edges: [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }],
}
const row = (over: Record<string, unknown> = {}) => ({ id: 5, agentId: 9, agentName: 'Weekly', ownerLabel: 'owner@example.com', version: 2, versionHash: HASH, scope: 'workspace', note: 'n', status: 'pending', createdAt: 1, graph: GRAPH, ...over })

function start(outcome: string = 'approved', broadShare = true) {
  let switchReads = 0
  const calls: { fn: string; who: { email: string; token: string }; args: unknown[] }[] = []
  const store = {
    async broadShareEnabled() {
      switchReads++
      return broadShare
    },
    async listShareRequests(who: any, status: string) {
      calls.push({ fn: 'list', who, args: [status] })
      return [row()]
    },
    async getShareRequest(who: any, id: number) {
      calls.push({ fn: 'get', who, args: [id] })
      return id === 5 ? row() : null
    },
    async decideShare(who: any, d: unknown) {
      calls.push({ fn: 'decide', who, args: [d] })
      return outcome
    },
  }
  const app = express()
  app.use(express.json())
  registerAdminAgentShareRoutes(app, {
    auth: (req: Request, res: Response, next: NextFunction) => {
      const email = req.headers['x-test-email'] as string
      if (!email) return res.status(401).json({ error: 'no identity' })
      authed(req).email = email
      authed(req).token = 'obo-not-a-secret'
      next()
    },
    requireAdmin: function requireAdmin(req: Request, res: Response, next: NextFunction) {
      if (authed(req).email !== ADMIN) return res.status(403).json({ error: 'admin_required', code: 'admin_required' })
      authed(req).isAdmin = true
      next()
    },
    ensureReady: async () => {},
    store,
  } as never)
  return new Promise<{ call: (who: string | null, m: string, p: string, b?: unknown) => Promise<{ status: number; json: any }>; calls: typeof calls; close: () => Promise<void> }>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      resolve({
        calls,
        close: () => new Promise<void>((r) => server.close(() => r())),
        call: async (who, m, p, b) => {
          const res = await fetch(base + p, { method: m, headers: { ...(who ? { 'x-test-email': who } : {}), ...(b !== undefined ? { 'content-type': 'application/json' } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) })
          return { status: res.status, json: await res.json().catch(() => null) }
        },
      })
    })
  })
}

test('only an admin reaches the queue; a non-admin is 403 admin_required and no query runs', async () => {
  const h = await start()
  try {
    assert.equal((await h.call(null, 'GET', '/api/admin/agent-share-requests')).status, 401)
    for (const [m, p, b] of [['GET', '/api/admin/agent-share-requests'], ['GET', '/api/admin/agent-share-requests/5'], ['POST', '/api/admin/agent-share-requests/5/approve', { expectedHash: HASH }], ['POST', '/api/admin/agent-share-requests/5/reject', { reason: 'no' }], ['POST', '/api/admin/agent-share-requests/5/revoke', { reason: 'no' }]] as [string, string, unknown?][]) {
      const r = await h.call(USER, m, p, b)
      assert.equal(r.status, 403, `${m} ${p}`)
      assert.equal(r.json.code, 'admin_required')
    }
    assert.deepEqual(h.calls, [])
  } finally {
    await h.close()
  }
})

test('the list shows what the admin decides on: agent, owner label, version, hash, scope and the outward connectors; status defaults to pending', async () => {
  const h = await start()
  try {
    const r = await h.call(ADMIN, 'GET', '/api/admin/agent-share-requests')
    assert.equal(r.status, 200)
    assert.deepEqual(h.calls[0]!.args, ['pending'])
    const item = r.json.requests[0]
    assert.deepEqual(Object.keys(item).sort(), ['agentId', 'agentName', 'connectors', 'createdAt', 'id', 'note', 'ownerLabel', 'scope', 'version', 'versionHash'])
    assert.deepEqual(item.connectors, [{ kind: 'web-search', target: null, sends: true }, { kind: 'mcp-external', target: 'crm', sends: true }])
    assert.equal((await h.call(ADMIN, 'GET', '/api/admin/agent-share-requests?status=bogus')).json.code, 'invalid_status')
    assert.equal((await h.call(ADMIN, 'GET', '/api/admin/agent-share-requests?status=approved')).status, 200)
  } finally {
    await h.close()
  }
})

test('the detail adds the graph of that version (the definition, never runs or chats); an unknown id is 404', async () => {
  const h = await start()
  try {
    const r = await h.call(ADMIN, 'GET', '/api/admin/agent-share-requests/5')
    assert.deepEqual(r.json.graph, GRAPH)
    assert.equal(r.json.runs, undefined)
    assert.equal((await h.call(ADMIN, 'GET', '/api/admin/agent-share-requests/6')).json.code, 'not_found')
    assert.equal((await h.call(ADMIN, 'GET', '/api/admin/agent-share-requests/x')).json.code, 'invalid_id')
  } finally {
    await h.close()
  }
})

test('approve passes the reviewed hash and the CALLER identity to ONE decision call; the body cannot name a reviewer', async () => {
  const h = await start('approved')
  try {
    assert.equal((await h.call(ADMIN, 'POST', '/api/admin/agent-share-requests/5/approve', {})).json.code, 'expected_hash_required')
    assert.equal((await h.call(ADMIN, 'POST', '/api/admin/agent-share-requests/5/approve', { expectedHash: 'short' })).json.code, 'expected_hash_required')
    assert.equal(h.calls.length, 0)
    const r = await h.call(ADMIN, 'POST', '/api/admin/agent-share-requests/5/approve', { expectedHash: HASH, reviewerHash: 'forged', reviewer: 'x@y.z' })
    assert.equal(r.status, 200)
    assert.deepEqual(r.json, { status: 'approved' })
    assert.equal(h.calls.length, 1)
    assert.equal(h.calls[0]!.who.email, ADMIN)
    assert.deepEqual(h.calls[0]!.args, [{ id: 5, decision: 'approve', expectedHash: HASH, reason: null }])
  } finally {
    await h.close()
  }
})

test('approve takes an OPTIONAL reason: cleaned and passed to the decision (the owner is notified with it); blank is none; over 500 is refused', async () => {
  const h = await start('approved')
  try {
    const url = '/api/admin/agent-share-requests/5/approve'
    assert.equal((await h.call(ADMIN, 'POST', url, { expectedHash: HASH, reason: '  checked the connectors\u0007  ' })).status, 200)
    assert.equal((await h.call(ADMIN, 'POST', url, { expectedHash: HASH, reason: '   ' })).status, 200)
    assert.deepEqual(h.calls.map((c) => c.args[0]), [
      { id: 5, decision: 'approve', expectedHash: HASH, reason: 'checked the connectors' },
      { id: 5, decision: 'approve', expectedHash: HASH, reason: null },
    ])
    const long = await h.call(ADMIN, 'POST', url, { expectedHash: HASH, reason: 'x'.repeat(501) })
    assert.equal(long.status, 400)
    assert.equal(long.json.code, 'reason_too_long')
    assert.equal(h.calls.length, 2)
  } finally {
    await h.close()
  }
})

test('outcomes: hash_mismatch is 409, the owner approving her own request is 403 own_request, an unknown request is 404', async () => {
  for (const [outcome, status, code] of [['stale', 409, 'hash_mismatch'], ['self_review', 403, 'own_request'], ['not_found', 404, 'not_found']] as const) {
    const h = await start(outcome)
    try {
      const r = await h.call(ADMIN, 'POST', '/api/admin/agent-share-requests/5/approve', { expectedHash: HASH })
      assert.equal(r.status, status, outcome)
      assert.equal(r.json.code, code)
      assert.equal(r.json.error, code)
    } finally {
      await h.close()
    }
  }
})

test('reject and revoke need a reason of 1 to 500 characters', async () => {
  const h = await start('rejected')
  try {
    for (const action of ['reject', 'revoke']) {
      const p = `/api/admin/agent-share-requests/5/${action}`
      assert.equal((await h.call(ADMIN, 'POST', p, {})).json.code, 'reason_required')
      assert.equal((await h.call(ADMIN, 'POST', p, { reason: '   ' })).json.code, 'reason_required')
      assert.equal((await h.call(ADMIN, 'POST', p, { reason: 'x'.repeat(501) })).json.code, 'reason_too_long')
    }
    assert.equal(h.calls.filter((c) => c.fn === 'decide').length, 0, 'nothing reached the database')
    const r = await h.call(ADMIN, 'POST', '/api/admin/agent-share-requests/5/reject', { reason: '  sends customer data  ' })
    assert.equal(r.status, 200)
    assert.deepEqual(r.json, { status: 'rejected' })
    // the function compares the hash on every decision: the route reads it from the request the admin is looking at
    assert.deepEqual(h.calls.filter((c) => c.fn === 'decide')[0]!.args, [{ id: 5, decision: 'reject', expectedHash: HASH, reason: 'sends customer data' }])
    await h.call(ADMIN, 'POST', '/api/admin/agent-share-requests/5/revoke', { reason: 'policy changed' })
    assert.equal((h.calls.filter((c) => c.fn === 'decide')[1]!.args[0] as { decision: string }).decision, 'revoke')
    assert.equal((await h.call(ADMIN, 'POST', '/api/admin/agent-share-requests/6/reject', { reason: 'x' })).json.code, 'not_found', 'no such request, nothing decided')
  } finally {
    await h.close()
  }
})

test('the decisions are classified for the admin audit and for the body limit', () => {
  assert.equal(ADMIN_MUTATION_ROUTES['POST /api/admin/agent-share-requests/:id/approve'], 'agent.share.approve')
  assert.equal(ADMIN_MUTATION_ROUTES['POST /api/admin/agent-share-requests/:id/reject'], 'agent.share.reject')
  assert.equal(ADMIN_MUTATION_ROUTES['POST /api/admin/agent-share-requests/:id/revoke'], 'agent.share.revoke')
  const have = new Set(JSON_ROUTE_LIMITS.map((r) => `${r.method} ${r.path}`))
  for (const a of ['approve', 'reject', 'revoke']) assert.ok(have.has(`POST /api/admin/agent-share-requests/:id/${a}`))
})

test('with agent_broad_share_enabled off the whole queue answers 404 agents_disabled and decides nothing', async () => {
  const h = await start('approved', false)
  try {
    for (const [m, p, b] of [['GET', '/api/admin/agent-share-requests'], ['GET', '/api/admin/agent-share-requests/5'], ['POST', '/api/admin/agent-share-requests/5/approve', { expectedHash: HASH }], ['POST', '/api/admin/agent-share-requests/5/reject', { reason: 'no' }], ['POST', '/api/admin/agent-share-requests/5/revoke', { reason: 'no' }]] as [string, string, unknown?][]) {
      const r = await h.call(ADMIN, m, p, b)
      assert.equal(r.status, 404, `${m} ${p}`)
      assert.equal(r.json.code, 'agents_disabled')
    }
    assert.deepEqual(h.calls, [], 'only the switch was read')
    assert.equal((await h.call(USER, 'GET', '/api/admin/agent-share-requests')).status, 403, 'a non-admin is still refused first')
  } finally {
    await h.close()
  }
})
