// POST /api/schedules/proposals/accept (sched-t6): the card's click, the ONLY write of the proposal flow. The server decides the status (active only with
// an active bridge, else paused with the reason) and re-checks the envelope; the body is never trusted for status or owner. Fakes follow the contracts of
// the store the route uses; the real queries are server/db/schedules.ts (RLS proven in T1).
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

async function serve(o: { enabled?: boolean; bridge?: { state: string; code?: string | null } | null; count?: number; existing?: string | null; envelope?: Loose } = {}) {
  const calls: string[] = []
  const created: Loose[] = []
  const store: ProposalStore = {
    async bridge(owner) {
      calls.push(`bridge:${owner}`)
      return o.bridge === undefined ? null : (o.bridge as Loose)
    },
    async count(owner) {
      calls.push(`count:${owner}`)
      return o.count ?? 0
    },
    async findSame(owner) {
      calls.push(`find:${owner}`)
      return o.existing ? { id: o.existing, status: 'active' } : null
    },
    async create(owner, input) {
      calls.push(`create:${owner}`)
      created.push({ owner, ...input })
      return { id: '42', status: input.status ?? 'active' }
    },
  }
  const app = express()
  app.use(express.json())
  registerScheduleProposalRoutes(app, { auth: fakeAuth, store, env: { SCHEDULES_ENABLED: o.enabled === false ? '' : '1' }, envelope: o.envelope ?? { floor: 'hourly', maxPerUser: 10 } })
  const server = await new Promise<import('node:http').Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s))
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const post = (body: unknown, email: string | null = ANA) =>
    fetch(`${base}/api/schedules/proposals/accept`, { method: 'POST', headers: { 'content-type': 'application/json', ...(email ? { 'x-test-email': email } : {}) }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: (await r.json().catch(() => null)) as Loose }))
  return { post, calls, created, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) }
}

test('an active bridge: the click saves an ACTIVE schedule for the caller', async () => {
  const s = await serve({ bridge: { state: 'active' } })
  const r = await s.post(BODY)
  assert.equal(r.status, 201)
  assert.deepEqual({ id: r.body.id, status: r.body.status, needsActivation: r.body.needsActivation }, { id: '42', status: 'active', needsActivation: false })
  assert.equal(s.created.length, 1)
  assert.equal(s.created[0].owner, ANA)
  assert.equal(s.created[0].status, 'active')
  assert.deepEqual(s.created[0].cadence, CADENCE)
  await s.close()
})

test('not activated (no bridge): saved PAUSED with not_activated, and the answer says to open the activation', async () => {
  const s = await serve({ bridge: null })
  const r = await s.post(BODY)
  assert.equal(r.status, 201)
  assert.equal(r.body.status, 'paused_system')
  assert.equal(r.body.needsActivation, true)
  assert.equal(s.created[0].status, 'paused_system')
  assert.equal(s.created[0].disabledReason, 'not_activated')
  await s.close()
})

test('a pending or broken bridge also saves paused (broken keeps its code)', async () => {
  const a = await serve({ bridge: { state: 'pending' } })
  assert.equal((await a.post(BODY)).body.status, 'paused_system')
  assert.equal(a.created[0].disabledReason, 'not_activated')
  await a.close()
  const b = await serve({ bridge: { state: 'broken', code: 'bridge_missing' } })
  const r = await b.post(BODY)
  assert.equal(r.body.status, 'paused_system')
  assert.equal(r.body.needsActivation, true)
  assert.equal(b.created[0].disabledReason, 'bridge_missing')
  await b.close()
})

test('the body can never choose the status or the owner', async () => {
  const s = await serve({ bridge: null })
  await s.post({ ...BODY, status: 'active', ownerEmail: 'bob@example.com', owner_email: 'bob@example.com', disabledReason: null })
  assert.equal(s.created[0].owner, ANA)
  assert.equal(s.created[0].status, 'paused_system')
  assert.ok(s.calls.every((c) => c.endsWith(`:${ANA}`)))
  await s.close()
})

test('envelope: below the floor is 422 schedule_too_frequent; over the maximum is 409 schedule_limit; neither writes', async () => {
  const a = await serve({ bridge: { state: 'active' }, envelope: { floor: 'daily', maxPerUser: 10 } })
  const r1 = await a.post({ ...BODY, cadence: { freq: 'hourly', minute: 0, tz: 'UTC' } })
  assert.equal(r1.status, 422)
  assert.equal(r1.body.code, 'schedule_too_frequent')
  assert.equal(a.created.length, 0)
  await a.close()
  const b = await serve({ bridge: { state: 'active' }, count: 10, envelope: { floor: 'hourly', maxPerUser: 10 } })
  const r2 = await b.post(BODY)
  assert.equal(r2.status, 409)
  assert.equal(r2.body.code, 'schedule_limit')
  assert.equal(b.created.length, 0)
  await b.close()
})

test('invalid input is 400 with a code and writes nothing', async () => {
  const s = await serve({ bridge: { state: 'active' } })
  for (const [body, code] of [
    [{ ...BODY, cadence: { ...CADENCE, tz: 'Mars/Olympus' } }, 'timezone_invalid'],
    [{ ...BODY, cadence: { freq: 'secondly' } }, 'schedule_invalid'],
    [{ ...BODY, name: '' }, 'name_invalid'],
    [{ ...BODY, prompt: 'x'.repeat(4001) }, 'prompt_invalid'],
    [{ ...BODY, language: 'xx' }, 'language_invalid'],
    [[], 'schedule_invalid'],
  ] as const) {
    const r = await s.post(body)
    assert.equal(r.status, 400, code)
    assert.equal(r.body.code, code)
  }
  assert.equal(s.created.length, 0)
  await s.close()
})

test('the same proposal clicked twice is one schedule (200 alreadyCreated), nothing created the second time', async () => {
  const s = await serve({ bridge: { state: 'active' }, existing: '7' })
  const r = await s.post(BODY)
  assert.equal(r.status, 200)
  assert.equal(r.body.alreadyCreated, true)
  assert.equal(r.body.id, '7')
  assert.equal(s.created.length, 0)
  await s.close()
})

test('accept requires an owner-scoped staged proposal id and ignores client-supplied text', async () => {
  const s = await serve({ bridge: { state: 'active' } })
  try {
    await s.post({ ...BODY, proposalId: '11111111-1111-4111-8111-111111111111' }, 'bob@example.com')
    assert.equal(s.created.length, 0, 'an id staged for another user must not create a schedule from client-supplied fields')
  } finally {
    await s.close()
  }
})

test('two concurrent accepts of one proposal create exactly one schedule', async () => {
  let findCalls = 0
  let creates = 0
  const waiting: Array<() => void> = []
  const store: ProposalStore = {
    bridge: async () => ({ state: 'active' }),
    count: async () => 0,
    findSame: async () => {
      if (++findCalls === 2) waiting.splice(0).forEach((release) => release())
      else await new Promise<void>((resolve) => waiting.push(resolve))
      return null
    },
    create: async (_owner, input) => ({ id: String(++creates), status: input.status ?? 'active' }),
  }
  const app = express()
  app.use(express.json())
  registerScheduleProposalRoutes(app, { auth: fakeAuth, store, env: { SCHEDULES_ENABLED: '1' }, envelope: { floor: 'hourly', maxPerUser: 10 } })
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const post = () => fetch(`${base}/api/schedules/proposals/accept`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-email': ANA },
    body: JSON.stringify({ ...BODY, proposalId: '11111111-1111-4111-8111-111111111111' }),
  })
  try {
    await Promise.all([post(), post()])
    assert.equal(creates, 1, 'the same proposal id may be committed once despite overlapping requests')
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('feature off: 404 schedules_disabled and no store call at all; no identity: 401', async () => {
  const s = await serve({ enabled: false })
  const r = await s.post(BODY)
  assert.equal(r.status, 404)
  assert.equal(r.body.code, 'schedules_disabled')
  assert.deepEqual(s.calls, [])
  assert.equal((await s.post(BODY, null)).status, 401)
  await s.close()
})

test('the route has a JSON body class', () => {
  assert.ok(JSON_ROUTE_LIMITS.some((r) => r.method === 'POST' && r.path === '/api/schedules/proposals/accept'))
})
