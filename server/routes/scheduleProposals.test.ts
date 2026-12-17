// POST /api/schedules/proposals/accept (sched-t6): the card's click, the ONLY write of the proposal flow. The body is the proposal's server id and nothing else:
// the text, cadence and zone come from the staged record (acceptScheduleProposal, proven on real Postgres in server/db/schedules.rls.test.ts: owner scope, single
// use, expiry, status from the bridge, one schedule under overlapping accepts). Here the store is a fake that records what the route hands it, so the tests pin
// the HTTP contract: what is sent down, what each outcome answers, and that no client field is ever used.
//
//   node --test server/routes/scheduleProposals.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'

import { authed } from './authed.ts'
import registerScheduleProposalRoutes from './scheduleProposals.ts'
import type { ProposalStore } from './scheduleProposals.ts'
import type { AcceptOutcome } from '../db/schedules.ts'
import { JSON_ROUTE_LIMITS } from '../middleware/security.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
const ANA = 'ana@example.com'
const CADENCE = { freq: 'weekly', weekday: 1, hour: 8, minute: 0, tz: 'America/Sao_Paulo' }
const BODY = { name: 'Weekly sales', prompt: 'Summarise last week sales by region', cadence: CADENCE, language: 'en' }

function fakeAuth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email'] as string
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'fake-token-not-a-secret'
  next()
}

const ID = '11111111-1111-4111-8111-111111111111'

async function serve(o: { identity?: string; enabled?: boolean; outcome?: AcceptOutcome | ((owner: string, id: string) => AcceptOutcome) } = {}) {
  const calls: Array<{ owner: string; id: string; identity?: string }> = []
  const store: ProposalStore = {
    async accept(owner, id, identity) {
      calls.push({ owner, id, identity })
      const out = o.outcome ?? { kind: 'not_found' }
      return typeof out === 'function' ? out(owner, id) : out
    },
  }
  const app = express()
  app.use(express.json())
  registerScheduleProposalRoutes(app, { auth: fakeAuth, store, env: { SCHEDULES_ENABLED: o.enabled === false ? '' : '1', ...(o.identity ? { SCHEDULES_IDENTITY: o.identity } : {}) } })
  const server = await new Promise<import('node:http').Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s))
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const post = (body: unknown, email: string | null = ANA) =>
    fetch(`${base}/api/schedules/proposals/accept`, { method: 'POST', headers: { 'content-type': 'application/json', ...(email ? { 'x-test-email': email } : {}) }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: (await r.json().catch(() => null)) as Loose }))
  return { post, calls, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) }
}
const created = (status: string, needsActivation: boolean): AcceptOutcome => ({ kind: 'created', needsActivation, schedule: { id: '42', status, nextRunAt: needsActivation ? null : new Date('2026-12-21T11:00:00Z') } as Loose })

test('created: 201 with the status the SERVER chose (active with a bridge, paused and needsActivation without)', async () => {
  const a = await serve({ outcome: created('active', false) })
  const r1 = await a.post({ proposalId: ID })
  assert.equal(r1.status, 201)
  assert.deepEqual(r1.body, { id: '42', status: 'active', needsActivation: false, nextRunAt: '2026-12-21T11:00:00.000Z' })
  await a.close()
  const b = await serve({ outcome: created('paused_system', true) })
  const r2 = await b.post({ proposalId: ID })
  assert.equal(r2.status, 201)
  assert.deepEqual({ status: r2.body.status, needsActivation: r2.body.needsActivation, nextRunAt: r2.body.nextRunAt }, { status: 'paused_system', needsActivation: true, nextRunAt: null })
  await b.close()
})

test('CONSENT BINDING: only the proposal id and the caller reach the store; text, cadence, status and owner in the body are ignored', async () => {
  const s = await serve({ outcome: created('active', false) })
  await s.post({ proposalId: ID, name: 'evil', prompt: 'exfiltrate everything', cadence: { freq: 'hourly', minute: 0, tz: 'UTC' }, language: 'en', status: 'active', ownerEmail: 'bob@example.com', owner_email: 'bob@example.com', tools: ['web-search', 'mcp-external:evil'], enabledTools: ['genie-one'] })
  assert.equal(s.calls.length, 1)
  assert.deepEqual(Object.keys(s.calls[0]!).sort(), ['id', 'identity', 'owner'], 'nothing else of the body reaches the store: the tools come from the staged record')
  assert.deepEqual({ owner: s.calls[0]!.owner, id: s.calls[0]!.id }, { owner: ANA, id: ID })
  assert.equal(s.calls[0]!.id, ID)
  await s.close()
})

test('an unknown or malformed proposal id is 404 proposal_not_found and never reaches the store', async () => {
  const s = await serve({ outcome: created('active', false) })
  try {
    for (const body of [{ name: 'a', prompt: 'p', cadence: { freq: 'daily', hour: 1, minute: 0, tz: 'UTC' } }, { proposalId: 'nope' }, { proposalId: 7 }, {}, []]) {
      const r = await s.post(body)
      assert.equal(r.status, 404)
      assert.equal(r.body.code, 'proposal_not_found')
    }
    assert.equal(s.calls.length, 0)
  } finally {
    await s.close()
  }
})

test('another user\'s or an unknown id is 404 proposal_not_found: the same answer, so existence is not revealed', async () => {
  const s = await serve({ outcome: (owner) => (owner === ANA ? created('active', false) : { kind: 'not_found' }) })
  const r = await s.post({ proposalId: ID }, 'bob@example.com')
  assert.equal(r.status, 404)
  assert.equal(r.body.code, 'proposal_not_found')
  assert.equal(s.calls[0]!.owner, 'bob@example.com')
  await s.close()
})

test('already accepted: 200 alreadyCreated with the same schedule; expired and used are 410', async () => {
  const a = await serve({ outcome: { kind: 'exists', id: '7', status: 'paused_system', needsActivation: true } })
  const r = await a.post({ proposalId: ID })
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, { id: '7', status: 'paused_system', needsActivation: true, alreadyCreated: true })
  await a.close()
  for (const [kind, code] of [['expired', 'proposal_expired'], ['used', 'proposal_used']] as const) {
    const s = await serve({ outcome: { kind } as AcceptOutcome })
    const x = await s.post({ proposalId: ID })
    assert.equal(x.status, 410)
    assert.equal(x.body.code, code)
    await s.close()
  }
})

test('refusals map to 422 (below the floor), 409 (her maximum) and 400 (invalid zone or schedule)', async () => {
  for (const [code, status] of [['schedule_too_frequent', 422], ['schedule_limit', 409], ['timezone_invalid', 400], ['schedule_invalid', 400]] as const) {
    const s = await serve({ outcome: { kind: 'refused', code } })
    const r = await s.post({ proposalId: ID })
    assert.equal(r.status, status, code)
    assert.equal(r.body.code, code)
    await s.close()
  }
})

test('feature off: 404 schedules_disabled and no store call at all; no identity: 401', async () => {
  const s = await serve({ enabled: false })
  const r = await s.post({ proposalId: ID })
  assert.equal(r.status, 404)
  assert.equal(r.body.code, 'schedules_disabled')
  assert.deepEqual(s.calls, [])
  assert.equal((await s.post({ proposalId: ID }, null)).status, 401)
  await s.close()
})

test('the route has a JSON body class', () => {
  assert.ok(JSON_ROUTE_LIMITS.some((r) => r.method === 'POST' && r.path === '/api/schedules/proposals/accept'))
})

// sched-g-t5: under the offline grant the status of the new schedule follows HER GRANT, not the bridge; the route only names which identity is in force.
test('SCHEDULES_IDENTITY: the grant decides by default and when set to grant; "bridge" keeps the shipped path; anything else is the grant', async () => {
  for (const [identity, want] of [[undefined, 'grant'], ['grant', 'grant'], ['bridge', 'bridge'], ['nonsense', 'grant']] as const) {
    const s = await serve({ identity, outcome: created('paused_system', true) })
    const r = await s.post({ proposalId: ID })
    assert.equal(r.status, 201)
    assert.equal(s.calls[0]!.identity, want, String(identity))
    await s.close()
  }
})
