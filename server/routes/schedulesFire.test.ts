// POST /api/schedules/fire (sched-t3, design-schedules-jobs.md 5.4, 14.1, 14.3 T3). Identity, the database and the turn are fakes that follow the contracts of
// server/db/scheduleFire.ts and server/scheduler/fireRuns.ts; the SQL and the RLS are proven in server/scheduler/scheduleFire.pg.test.ts.
//   node --test server/routes/schedulesFire.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'

import { authed } from './authed.ts'
import registerScheduleRoutes from './schedules.ts'
import type { FireClaim, FiredRun } from '../db/scheduleFire.ts'
import { runFiredRuns } from '../scheduler/fireRuns.ts'
import type { StartedTurn } from '../scheduler/fireRuns.ts'
import { JSON_ROUTE_LIMITS } from '../middleware/security.ts'
import { createDegradedTracker } from '../scheduler/degraded.ts'

const ANA = 'ana@example.com'
const BOB = 'bob@example.com'
const D1 = '0b6f3f5e-5a0e-4a52-9a3b-111111111111'

function fakeAuth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email'] as string
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'fake-token-not-a-secret'
  next()
}
const runOf = (id: string): FiredRun => ({ runId: id, scheduleId: `s-${id}`, name: `Tarefa ${id}`, prompt: 'Resuma as vendas', language: 'pt', model: null, tools: [] })

async function serve(claim: (owner: string, id: string) => FireClaim, o: { start?: (a: { ownerEmail: string; runs: FiredRun[] }) => void; watchdog?: { fired(id: string): void } } = {}) {
  const claimed: string[] = []
  const started: { ownerEmail: string; runs: FiredRun[] }[] = []
  const fired: string[] = []
  const degraded = createDegradedTracker()
  const app = express()
  app.use(express.json())
  registerScheduleRoutes(app, {
    auth: fakeAuth,
    env: { SCHEDULES_ENABLED: '1' },
    fire: {
      claim: async (owner, _token, id) => {
        claimed.push(`${owner}:${id}`)
        return claim(owner, id)
      },
      start: (a) => {
        started.push({ ownerEmail: a.ownerEmail, runs: a.runs })
        o.start?.(a)
      },
      watchdog: { fired: (id) => void fired.push(id) },
      degraded,
    },
  })
  const server = await new Promise<import('node:http').Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s))
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const post = async (email: string | null, body: unknown) => {
    const res = await fetch(`${base}/api/schedules/fire`, { method: 'POST', headers: { 'content-type': 'application/json', ...(email ? { 'x-test-email': email } : {}) }, body: JSON.stringify(body) })
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }
  return { post, claimed, started, fired, degraded, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) }
}

test('202: a dispatched slot of the caller starts every run, tells the watchdog and clears the degraded streak', async () => {
  const s = await serve(() => ({ kind: 'started', runs: [runOf('a'), runOf('b')] }))
  try {
    for (let i = 0; i < 3; i++) s.degraded.recordFailure()
    const r = await s.post(ANA, { dispatchId: D1 })
    assert.equal(r.status, 202)
    assert.deepEqual(r.body, { status: 'started', started: 2 })
    assert.deepEqual(s.claimed, [`${ANA}:${D1}`])
    assert.deepEqual(s.started.map((x) => [x.ownerEmail, x.runs.map((y) => y.runId)]), [[ANA, ['a', 'b']]])
    assert.deepEqual(s.fired, [D1])
    assert.equal(s.degraded.isDegraded(), false)
  } finally {
    await s.close()
  }
})

test('200 already_started on an idempotent replay; nothing is started twice', async () => {
  const s = await serve(() => ({ kind: 'already' }))
  try {
    const r = await s.post(ANA, { dispatchId: D1 })
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { status: 'already_started' })
    assert.equal(s.started.length, 0)
  } finally {
    await s.close()
  }
})

test('404 for an unknown dispatch AND for another user\'s: the same body, no hint that it exists', async () => {
  const s = await serve((owner) => (owner === ANA ? { kind: 'started', runs: [runOf('a')] } : { kind: 'not_found' }))
  try {
    const mine = await s.post(BOB, { dispatchId: D1 })
    const nobody = await s.post(BOB, { dispatchId: '0b6f3f5e-5a0e-4a52-9a3b-222222222222' })
    assert.equal(mine.status, 404)
    assert.deepEqual(mine.body, nobody.body)
    assert.equal(s.started.length, 0)
    assert.equal(s.fired.length, 0)
  } finally {
    await s.close()
  }
})

test('409 not_dispatched and 410 dispatch_expired', async () => {
  const a = await serve(() => ({ kind: 'not_dispatched' }))
  const b = await serve(() => ({ kind: 'gone' }))
  try {
    assert.deepEqual(await a.post(ANA, { dispatchId: D1 }), { status: 409, body: { error: 'not_dispatched', code: 'not_dispatched' } })
    assert.deepEqual(await b.post(ANA, { dispatchId: D1 }), { status: 410, body: { error: 'dispatch_expired', code: 'dispatch_expired' } })
    assert.equal(a.started.length + b.started.length, 0)
  } finally {
    await a.close()
    await b.close()
  }
})

test('400 for anything but a UUID dispatchId (no claim is made); 401 without an identity', async () => {
  const s = await serve(() => ({ kind: 'not_found' }))
  try {
    for (const body of [{}, { dispatchId: 'nope' }, { dispatchId: 5 }, { dispatchId: `${D1};drop` }, { runId: D1 }]) {
      const r = await s.post(ANA, body)
      assert.equal(r.status, 400, JSON.stringify(body))
    }
    assert.equal(s.claimed.length, 0)
    assert.equal((await s.post(null, { dispatchId: D1 })).status, 401)
  } finally {
    await s.close()
  }
})

test('the route is a JSON route with a class (JSON_ROUTE_LIMITS)', () => {
  assert.ok(JSON_ROUTE_LIMITS.some((r) => r.method === 'POST' && r.path === '/api/schedules/fire'))
})

// ---- the batch: one chat per run, sequential, queued under the per-user cap ----
function turn(over: Partial<{ status: 'succeeded' | 'failed' | 'cancelled'; errorCode: string | null }> = {}): StartedTurn {
  return { runId: 'turn', done: Promise.resolve({ status: over.status ?? 'succeeded', errorCode: over.errorCode ?? null, sessionId: '9', turnRunId: 'turn', costUsd: 0.01, unpriced: false }) }
}

test('runFiredRuns: each run is its own turn (own session), finished with its outcome', async () => {
  const order: string[] = []
  const finished: { runId: string; status: string }[] = []
  await runFiredRuns({
    ownerEmail: ANA,
    token: 't',
    runs: [runOf('a'), runOf('b'), runOf('c')],
    startTurn: async ({ run }) => {
      order.push(`start:${run.runId}`)
      return turn()
    },
    finish: async (_o, runId, out) => void finished.push({ runId, status: out.status }),
    wait: async () => {},
    now: () => 0,
  })
  assert.deepEqual(order, ['start:a', 'start:b', 'start:c'])
  assert.deepEqual(finished, [{ runId: 'a', status: 'succeeded' }, { runId: 'b', status: 'succeeded' }, { runId: 'c', status: 'succeeded' }])
})

test('runFiredRuns: at the per-user cap (turn_limit) a run WAITS and retries instead of failing', async () => {
  let tries = 0
  const waits: number[] = []
  const finished: string[] = []
  await runFiredRuns({
    ownerEmail: ANA,
    token: 't',
    runs: [runOf('a')],
    startTurn: async () => {
      if (++tries < 3) throw Object.assign(new Error('turn_limit'), { code: 'turn_limit' })
      return turn()
    },
    finish: async (_o, id, out) => void finished.push(`${id}:${out.status}`),
    wait: async (ms) => void waits.push(ms),
    now: () => 0,
  })
  assert.equal(tries, 3)
  assert.equal(waits.length, 2)
  assert.deepEqual(finished, ['a:succeeded'])
})

test('runFiredRuns: a turn that throws fails only its own run; the next still runs', async () => {
  const finished: string[] = []
  await runFiredRuns({
    ownerEmail: ANA,
    token: 't',
    runs: [runOf('a'), runOf('b')],
    startTurn: async ({ run }) => {
      if (run.runId === 'a') throw new Error('boom: secret text')
      return turn()
    },
    finish: async (_o, id, out) => void finished.push(`${id}:${out.status}:${out.errorCode}`),
    wait: async () => {},
    now: () => 0,
  })
  assert.deepEqual(finished, ['a:failed:turn_start_failed', 'b:succeeded:null'])
})

test('runFiredRuns: once the user token is about to expire the rest fail as token_expired, not run', async () => {
  let t = 0
  const finished: string[] = []
  const started: string[] = []
  await runFiredRuns({
    ownerEmail: ANA,
    token: 't',
    runs: [runOf('a'), runOf('b')],
    startTurn: async ({ run }) => {
      started.push(run.runId)
      t += 55 * 60_000
      return turn()
    },
    finish: async (_o, id, out) => void finished.push(`${id}:${out.status}:${out.errorCode}`),
    wait: async () => {},
    now: () => t,
  })
  assert.deepEqual(started, ['a'])
  assert.deepEqual(finished, ['a:succeeded:null', 'b:failed:token_expired'])
})
