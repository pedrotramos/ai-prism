// "Meus agendamentos", the owner's routes (sched-t5, design-schedules-jobs.md 5.5, 6.2, 14.3 T5). The service is an in-memory fake that follows the contract of
// server/db/schedules.ts; the SQL and the RLS are proven as the app role in server/db/schedulesOwner.pg.test.ts.
//
//   GET    /api/schedules                  the caller's schedules (+ unread count)
//   GET    /api/schedules/unread           { sessionIds, count }
//   PATCH  /api/schedules/:id              { name?, prompt?, cadence? }
//   POST   /api/schedules/:id/pause | resume | run
//   DELETE /api/schedules/:id
//   GET    /api/schedules/:id/runs
//   POST   /api/schedules/opened           { sessionId }  (the run's chat was opened: the unread dot clears)
//
//   node --test server/routes/schedulesOwner.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'

import { authed } from './authed.ts'
import registerScheduleRoutes from './schedules.ts'
import type { ScheduleService } from './schedules.ts'
import { ScheduleError } from '../db/schedules.ts'
import { JSON_ROUTE_LIMITS } from '../middleware/security.ts'
import { schedulesDegraded } from '../scheduler/degraded.ts'

const ANA = 'ana@example.com'
const BOB = 'bob@example.com'

function fakeAuth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email'] as string
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'fake-token-not-a-secret'
  next()
}

interface Row {
  id: string
  owner: string
  name: string
  prompt: string
  cadence: Record<string, unknown>
  status: string
  runs: { id: string; sessionId: string | null; opened: boolean; status: string }[]
  pending?: boolean
}

function fakeService() {
  const rows = new Map<string, Row>()
  const calls: string[] = []
  const mine = (owner: string, id: string) => {
    const r = rows.get(id)
    return r && r.owner === owner ? r : null
  }
  const view = (r: Row) => ({
    id: r.id, name: r.name, prompt: r.prompt, language: null, cadence: r.cadence as never, status: r.status, disabledReason: null,
    nextRunAt: r.status === 'active' ? '2026-12-15T11:00:00.000Z' : null, lastRunAt: null, lastRunStatus: null, lastRunErrorCode: null, lastRunSessionId: null, runCount: r.runs.length,
    unread: r.runs.filter((x) => x.sessionId && !x.opened).length,
  })
  const svc: ScheduleService = {
    async list(owner) {
      calls.push(`list:${owner}`)
      return [...rows.values()].filter((r) => r.owner === owner).map(view)
    },
    async update(owner, id, patch) {
      calls.push(`update:${owner}:${id}`)
      const r = mine(owner, id)
      if (!r) return null
      if (r.status === 'paused_admin') throw new ScheduleError('admin_paused')
      if (patch.cadence && (patch.cadence as { freq?: string }).freq === 'minutely') throw new ScheduleError('schedule_invalid')
      if (patch.cadence && (patch.cadence as { minute?: number }).minute === 99) throw new ScheduleError('frequency_too_high')
      if (patch.cadence && (patch.cadence as { minute?: number }).minute === 98) throw new ScheduleError('frequency_below_floor')
      Object.assign(r, { ...(patch.name != null ? { name: patch.name } : {}), ...(patch.prompt != null ? { prompt: patch.prompt } : {}), ...(patch.cadence ? { cadence: patch.cadence } : {}) })
      return view(r)
    },
    async setPaused(owner, id, paused) {
      calls.push(`${paused ? 'pause' : 'resume'}:${owner}:${id}`)
      const r = mine(owner, id)
      if (!r) return false
      if (r.status === 'paused_admin') throw new ScheduleError('admin_paused')
      r.status = paused ? 'paused_user' : 'active'
      return true
    },
    async remove(owner, id) {
      calls.push(`remove:${owner}:${id}`)
      return mine(owner, id) ? rows.delete(id) : false
    },
    async runs(owner, id) {
      calls.push(`runs:${owner}:${id}`)
      const r = mine(owner, id)
      return r ? r.runs.map((x) => ({ id: x.id, slotAt: '2026-12-14T11:00:00.000Z', trigger: 'schedule', status: x.status, errorCode: null, sessionId: x.sessionId, finishedAt: null, unread: !!x.sessionId && !x.opened })) : null
    },
    async markOpened(owner, sessionId) {
      calls.push(`opened:${owner}:${sessionId}`)
      let n = 0
      for (const r of rows.values()) if (r.owner === owner) for (const x of r.runs) if (x.sessionId === sessionId && !x.opened) (x.opened = true), n++
      return n
    },
    async unread(owner) {
      calls.push(`unread:${owner}`)
      return [...rows.values()].filter((r) => r.owner === owner).flatMap((r) => r.runs.filter((x) => x.sessionId && !x.opened).map((x) => x.sessionId!))
    },
  }
  const add = (owner: string, id: string, over: Partial<Row> = {}) => {
    rows.set(id, { id, owner, name: `Tarefa ${id}`, prompt: 'Resuma', cadence: { freq: 'daily', hour: 8, minute: 0, tz: 'UTC' }, status: 'active', runs: [], ...over })
  }
  return { svc, rows, calls, add }
}

import type { GrantView as GrantViewT } from '../../shared/schedulesOauth.ts'
async function serve(o: { enabled?: boolean; runNow?: (owner: string, id: string) => Promise<unknown>; grant?: Record<string, GrantViewT>; identity?: string; grantThrows?: boolean } = {}) {
  const f = fakeService()
  const runNowCalls: string[] = []
  const grantLookups: string[] = []
  const app = express()
  app.use(express.json())
  registerScheduleRoutes(app, {
    auth: fakeAuth,
    env: { SCHEDULES_ENABLED: o.enabled === false ? '0' : '1', ...(o.identity ? { SCHEDULES_IDENTITY: o.identity } : {}) },
    svc: f.svc,
    // the caller's own grant, by e-mail (an owner not listed has an active one: the older tests never meet the rule)
    grantState: async (owner: string) => {
      grantLookups.push(owner)
      if (o.grantThrows) throw new Error('grant read failed')
      return (o.grant ?? {})[owner] ?? { state: 'active', capability: 'ok' }
    },
    runNow: async (owner, id) => {
      runNowCalls.push(`${owner}:${id}`)
      return (o.runNow ? await o.runNow(owner, id) : { kind: 'queued', runId: 'r1' }) as never
    },
  })
  const server = await new Promise<import('node:http').Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s))
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (method: string, path: string, email: string | null, body?: unknown) => {
    const r = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...(email ? { 'x-test-email': email } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    return { status: r.status, json: text ? (JSON.parse(text) as Record<string, any>) : null }
  }
  return { ...f, call, runNowCalls, grantLookups, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) }
}

test('GET /api/schedules lists only the caller\'s schedules, with the unread count; nobody sees another\'s', async () => {
  const s = await serve()
  try {
    s.add(ANA, '1', { runs: [{ id: 'r', sessionId: '90', opened: false, status: 'succeeded' }] })
    s.add(BOB, '2')
    const a = await s.call('GET', '/api/schedules', ANA)
    assert.equal(a.status, 200)
    assert.deepEqual(a.json!.schedules.map((x: any) => [x.id, x.unread]), [['1', 1]])
    const b = await s.call('GET', '/api/schedules', BOB)
    assert.deepEqual(b.json!.schedules.map((x: any) => x.id), ['2'])
    assert.equal((await s.call('GET', '/api/schedules', null)).status, 401)
  } finally {
    await s.close()
  }
})

test('every id route answers 404 not_found for another user\'s schedule, the same as for none (IDOR)', async () => {
  const s = await serve({ runNow: async (owner, id) => (owner === ANA && id === '1' ? { kind: 'queued', runId: 'r1' } : { kind: 'not_found' }) })
  try {
    s.add(ANA, '1')
    const probes: [string, string, unknown?][] = [
      ['PATCH', '/api/schedules/1', { prompt: 'x' }], ['POST', '/api/schedules/1/pause'], ['POST', '/api/schedules/1/resume'],
      ['POST', '/api/schedules/1/run'], ['DELETE', '/api/schedules/1'], ['GET', '/api/schedules/1/runs'],
    ]
    for (const [m, p, b] of probes) {
      const other = await s.call(m, p, BOB, b)
      const none = await s.call(m, p.replace('/1', '/999'), BOB, b)
      assert.equal(other.status, 404, `${m} ${p}`)
      assert.deepEqual(other.json, none.json, `${m} ${p}`)
      assert.equal(other.json!.code, 'not_found')
    }
    assert.ok(s.rows.has('1'), 'ana\'s schedule is untouched')
    assert.ok(s.runNowCalls.every((c) => c.startsWith(`${BOB}:`)), 'run-now only ever gets the caller as owner')
  } finally {
    await s.close()
  }
})

test('pause, resume, edit and delete act on the caller\'s own schedule', async () => {
  const s = await serve()
  try {
    s.add(ANA, '1')
    assert.equal((await s.call('POST', '/api/schedules/1/pause', ANA)).status, 200)
    assert.equal(s.rows.get('1')!.status, 'paused_user')
    assert.equal((await s.call('POST', '/api/schedules/1/resume', ANA)).status, 200)
    assert.equal(s.rows.get('1')!.status, 'active')
    const e = await s.call('PATCH', '/api/schedules/1', ANA, { prompt: 'Novo texto', cadence: { freq: 'hourly', minute: 30, tz: 'UTC' } })
    assert.equal(e.status, 200)
    assert.equal(s.rows.get('1')!.prompt, 'Novo texto')
    assert.equal(e.json!.schedule.id, '1')
    assert.equal((await s.call('DELETE', '/api/schedules/1', ANA)).status, 200)
    assert.equal(s.rows.has('1'), false)
  } finally {
    await s.close()
  }
})

test('edit: a bad body is 400 before the service is called; a sub-hour cadence is 422 frequency_too_high and a cadence under the admin floor is 422 frequency_below_floor', async () => {
  const s = await serve()
  try {
    s.add(ANA, '1')
    for (const b of [{}, { prompt: 5 }, { name: '' }, { cadence: 'daily' }, { prompt: 'x', extra: 1 }, [] as unknown]) {
      const r = await s.call('PATCH', '/api/schedules/1', ANA, b)
      assert.equal(r.status, 400, JSON.stringify(b))
      assert.equal(r.json!.code, 'invalid_schedule')
    }
    assert.deepEqual(s.calls.filter((c) => c.startsWith('update')), [])
    const sub = await s.call('PATCH', '/api/schedules/1', ANA, { cadence: { freq: 'minutely', minute: 0, tz: 'UTC' } })
    assert.equal(sub.status, 400)
    assert.equal(sub.json!.code, 'schedule_invalid')
    const cap = await s.call('PATCH', '/api/schedules/1', ANA, { cadence: { freq: 'hourly', minute: 99, tz: 'UTC' } })
    assert.equal(cap.status, 422)
    assert.equal(cap.json!.code, 'frequency_too_high')
    const floor = await s.call('PATCH', '/api/schedules/1', ANA, { cadence: { freq: 'hourly', minute: 98, tz: 'UTC' } })
    assert.deepEqual([floor.status, floor.json!.code], [422, 'frequency_below_floor'])
  } finally {
    await s.close()
  }
})

test('ids that are not digits never reach the service', async () => {
  const s = await serve()
  try {
    for (const id of ['abc', '1;drop', '12345678901234567890123']) {
      assert.equal((await s.call('DELETE', `/api/schedules/${id}`, ANA)).status, 404, id)
    }
    assert.deepEqual(s.calls, [])
  } finally {
    await s.close()
  }
})

test('admin_paused: edit and resume are 403 admin_paused, the schedule stays as the admin left it; delete still works', async () => {
  const s = await serve()
  try {
    s.add(ANA, '1', { status: 'paused_admin' })
    for (const [m, p, b] of [['PATCH', '/api/schedules/1', { prompt: 'x' }], ['POST', '/api/schedules/1/resume', undefined], ['POST', '/api/schedules/1/pause', undefined]] as const) {
      const r = await s.call(m, p, ANA, b)
      assert.equal(r.status, 403, `${m} ${p}`)
      assert.equal(r.json!.code, 'admin_paused')
    }
    assert.equal(s.rows.get('1')!.status, 'paused_admin')
    assert.equal(s.rows.get('1')!.prompt, 'Resuma')
    assert.equal((await s.call('DELETE', '/api/schedules/1', ANA)).status, 200)
  } finally {
    await s.close()
  }
})

test('"Executar agora": 202 queued; 409 run_pending when a run is already pending; 409 not_activated; 403 admin_paused; 404 not_found', async () => {
  const answers: Record<string, unknown> = { '1': { kind: 'queued', runId: 'r1' }, '2': { kind: 'run_pending' }, '3': { kind: 'not_activated' }, '4': { kind: 'admin_paused' }, '5': { kind: 'not_found' } }
  const s = await serve({ runNow: async (_o, id) => answers[id] })
  try {
    assert.deepEqual(await s.call('POST', '/api/schedules/1/run', ANA), { status: 202, json: { status: 'queued', runId: 'r1' } })
    assert.deepEqual(await s.call('POST', '/api/schedules/2/run', ANA), { status: 409, json: { error: 'run_pending', code: 'run_pending' } })
    assert.deepEqual(await s.call('POST', '/api/schedules/3/run', ANA), { status: 409, json: { error: 'not_activated', code: 'not_activated' } })
    assert.deepEqual(await s.call('POST', '/api/schedules/4/run', ANA), { status: 403, json: { error: 'admin_paused', code: 'admin_paused' } })
    assert.deepEqual(await s.call('POST', '/api/schedules/5/run', ANA), { status: 404, json: { error: 'not_found', code: 'not_found' } })
    answers['6'] = { kind: 'schedules_off' }
    assert.deepEqual(await s.call('POST', '/api/schedules/6/run', ANA), { status: 409, json: { error: 'schedules_off', code: 'schedules_off' } })
    assert.deepEqual(s.runNowCalls, [`${ANA}:1`, `${ANA}:2`, `${ANA}:3`, `${ANA}:4`, `${ANA}:5`, `${ANA}:6`])
  } finally {
    await s.close()
  }
})

test('run history: the caller\'s runs, each with the chat it opens; unread is per run', async () => {
  const s = await serve()
  try {
    s.add(ANA, '1', { runs: [{ id: 'a', sessionId: '90', opened: false, status: 'succeeded' }, { id: 'b', sessionId: '91', opened: true, status: 'failed' }, { id: 'c', sessionId: null, opened: false, status: 'skipped' }] })
    const r = await s.call('GET', '/api/schedules/1/runs', ANA)
    assert.equal(r.status, 200)
    assert.deepEqual(r.json!.runs.map((x: any) => [x.id, x.sessionId, x.unread]), [['a', '90', true], ['b', '91', false], ['c', null, false]])
  } finally {
    await s.close()
  }
})

test('the unread dot: /unread lists the caller\'s run chats not opened; /opened clears one, and only for its owner', async () => {
  const s = await serve()
  try {
    s.add(ANA, '1', { runs: [{ id: 'a', sessionId: '90', opened: false, status: 'succeeded' }] })
    assert.deepEqual((await s.call('GET', '/api/schedules/unread', ANA)).json, { sessionIds: ['90'], count: 1 })
    assert.deepEqual((await s.call('GET', '/api/schedules/unread', BOB)).json, { sessionIds: [], count: 0 })
    assert.equal((await s.call('POST', '/api/schedules/opened', BOB, { sessionId: '90' })).status, 200)
    assert.deepEqual((await s.call('GET', '/api/schedules/unread', ANA)).json, { sessionIds: ['90'], count: 1 }, 'bob cannot clear ana\'s dot')
    assert.equal((await s.call('POST', '/api/schedules/opened', ANA, { sessionId: '90' })).status, 200)
    assert.deepEqual((await s.call('GET', '/api/schedules/unread', ANA)).json, { sessionIds: [], count: 0 })
    for (const b of [{}, { sessionId: 'x' }, { sessionId: 5 }, { sessionId: '1;drop' }]) assert.equal((await s.call('POST', '/api/schedules/opened', ANA, b)).status, 400, JSON.stringify(b))
  } finally {
    await s.close()
  }
})

test('the flag off: the list and every write answer 404 schedules_disabled and touch nothing; /unread answers empty', async () => {
  const s = await serve({ enabled: false })
  try {
    for (const [m, p] of [['GET', '/api/schedules'], ['PATCH', '/api/schedules/1'], ['POST', '/api/schedules/1/pause'], ['POST', '/api/schedules/1/run'], ['DELETE', '/api/schedules/1']] as const) {
      const r = await s.call(m, p, ANA, m === 'PATCH' ? { prompt: 'x' } : undefined)
      assert.equal(r.status, 404, `${m} ${p}`)
      assert.equal(r.json!.code, 'schedules_disabled')
    }
    assert.deepEqual((await s.call('GET', '/api/schedules/unread', ANA)).json, { sessionIds: [], count: 0 })
    assert.deepEqual(s.calls, [])
    assert.deepEqual(s.runNowCalls, [])
  } finally {
    await s.close()
  }
})

test('every write route has a body-limit class', () => {
  const have = new Set(JSON_ROUTE_LIMITS.map((r) => `${r.method} ${r.path}`))
  for (const k of ['PATCH /api/schedules/:id', 'DELETE /api/schedules/:id', 'POST /api/schedules/:id/pause', 'POST /api/schedules/:id/resume', 'POST /api/schedules/:id/run', 'POST /api/schedules/opened']) {
    assert.ok(have.has(k), k)
  }
})

test('GET /api/schedules/bridge reports degraded from isSchedulesDegraded() (the shared 3-in-24h tracker), not a constant', async () => {
  const f = fakeService()
  const app = express()
  app.use(express.json())
  registerScheduleRoutes(app, { auth: fakeAuth, env: { SCHEDULES_ENABLED: '1' }, svc: f.svc, store: { read: async () => null, upsert: async () => {}, touch: async () => {}, remove: async () => {} } as never })
  const server = await new Promise<import('node:http').Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s))
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/schedules/bridge`
  const get = async () => ((await (await fetch(url, { headers: { 'x-test-email': ANA } })).json()) as { degraded: boolean }).degraded
  try {
    schedulesDegraded.recordSuccess()
    assert.equal(await get(), false)
    for (let i = 0; i < 3; i++) schedulesDegraded.recordFailure()
    assert.equal(await get(), true)
    schedulesDegraded.recordSuccess()
    assert.equal(await get(), false)
  } finally {
    schedulesDegraded.recordSuccess()
    server.closeAllConnections()
    server.close()
  }
})

// sched-resume-grant: resuming needs a usable grant (the user: "resume nao pediu para eu reautenticar"). The server refuses with 409 grant_required and the schedule stays paused.
test('resume with no usable grant is 409 grant_required and the schedule stays paused (none, revoked, expired, invalid, mismatch, scope)', async () => {
  const unusable: GrantViewT[] = [
    { state: 'none', capability: 'ok' },
    { state: 'invalid', code: 'grant_revoked', capability: 'ok' },
    { state: 'invalid', code: 'grant_expired', capability: 'ok' },
    { state: 'invalid', code: 'not_authorized', capability: 'ok' },
    { state: 'invalid', code: 'grant_identity_mismatch', capability: 'ok' },
    { state: 'invalid', code: 'grant_scope_invalid', capability: 'ok' },
  ]
  for (const g of unusable) {
    const s = await serve({ grant: { [ANA]: g } })
    try {
      s.add(ANA, '1', { status: 'paused_user' })
      const r = await s.call('POST', '/api/schedules/1/resume', ANA)
      assert.equal(r.status, 409, JSON.stringify(g))
      assert.equal(r.json!.code, 'grant_required')
      assert.equal(s.rows.get('1')!.status, 'paused_user', 'still paused')
      assert.ok(!s.calls.some((c) => c.startsWith('resume:')), 'the service is never asked to resume')
    } finally {
      await s.close()
    }
  }
})

test('resume with an active or expiring grant is 200 and resumes (no popup case)', async () => {
  for (const st of ['active', 'expiring'] as const) {
    const s = await serve({ grant: { [ANA]: { state: st, capability: 'ok' } } })
    try {
      s.add(ANA, '1', { status: 'paused_user' })
      assert.equal((await s.call('POST', '/api/schedules/1/resume', ANA)).status, 200)
      assert.equal(s.rows.get('1')!.status, 'active')
    } finally {
      await s.close()
    }
  }
})

test('pause never needs a grant; under the bridge identity resume does not look at the grant at all', async () => {
  const none: Record<string, GrantViewT> = { [ANA]: { state: 'none', capability: 'ok' } }
  const a = await serve({ grant: none })
  try {
    a.add(ANA, '1')
    assert.equal((await a.call('POST', '/api/schedules/1/pause', ANA)).status, 200)
    assert.equal(a.grantLookups.length, 0)
  } finally {
    await a.close()
  }
  const b = await serve({ grant: none, identity: 'bridge' })
  try {
    b.add(ANA, '1', { status: 'paused_user' })
    assert.equal((await b.call('POST', '/api/schedules/1/resume', ANA)).status, 200)
    assert.equal(b.grantLookups.length, 0)
  } finally {
    await b.close()
  }
})

test('IDOR: the grant is looked up by the caller, never by a request parameter; another user\'s schedule stays 404', async () => {
  const s = await serve({ grant: { [ANA]: { state: 'none', capability: 'ok' }, [BOB]: { state: 'active', capability: 'ok' } } })
  try {
    s.add(ANA, '1', { status: 'paused_user' })
    // bob has a grant, ana does not: bob naming ana's owner in the body or the query changes nothing
    const r = await s.call('POST', '/api/schedules/1/resume?owner=' + BOB, BOB, { owner: BOB, email: BOB })
    assert.equal(r.status, 404)
    assert.deepEqual([...new Set(s.grantLookups)].filter((x) => x !== BOB), [], 'only the caller\'s grant is ever read')
    const own = await s.call('POST', '/api/schedules/1/resume?owner=' + BOB, ANA, { owner: BOB })
    assert.equal(own.status, 409)
    assert.deepEqual([...new Set(s.grantLookups)].sort(), [ANA, BOB].sort())
    assert.equal(s.rows.get('1')!.status, 'paused_user')
  } finally {
    await s.close()
  }
})

test('resume when the grant read fails: 409 grant_required (closed), the service never resumes, and the schedule stays paused', async () => {
  const s = await serve({ grantThrows: true })
  try {
    s.add(ANA, '1', { status: 'paused_user' })
    const r = await s.call('POST', '/api/schedules/1/resume', ANA)
    assert.equal(r.status, 409)
    assert.equal(r.json!.code, 'grant_required')
    assert.equal(s.rows.get('1')!.status, 'paused_user')
    assert.ok(!s.calls.some((c) => c.startsWith('resume:')))
  } finally {
    await s.close()
  }
})
