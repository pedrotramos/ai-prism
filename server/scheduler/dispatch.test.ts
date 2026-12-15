// The dispatcher and the watchdog (sched-t3, design-schedules-jobs.md 5.2, 6.1, 6.3, 14.1, 14.4 item 3). Jobs API and database are fakes; the SQL is
// proven in dispatchDb.pg.test.ts.
//   node --test server/scheduler/dispatch.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyJobsError, runNowBody, createSpRunner, createDispatcher, createWatchdog } from './dispatch.ts'
import type { DispatchDb, SpRunner } from './dispatch.ts'
import { createDegradedTracker } from './degraded.ts'
import type { ClaimedDispatch } from '../db/agentScheduler.ts'

const DISPATCH = '0b6f3f5e-5a0e-4a52-9a3b-111111111111'
const quiet = { info() {}, warn() {} }

// The recorded Jobs API texts (design 2): P4 (non-admin SP), P6 (CAN_MANAGE_RUN is not enough to edit), P10 (deactivated principal at trigger time)
const P4 = 'Cannot set run_as to user ana@example.com. Non-admins can set run_as to themselves only.'
const P6 = 'User does not have Admin or Owner permissions on job 123.'
const P10 = 'Delegating principal ana@example.com is not an active member of workspace 7474650000000000.'

test('DispatchCode map: the recorded P4, P6 and P10 texts and the transport statuses', () => {
  const rows: [number, string, string, boolean][] = [
    [403, P10, 'owner_inactive', false],
    [400, P10, 'owner_inactive', false],
    [403, P6, 'sp_permission_missing', false],
    [403, JSON.stringify({ error_code: 'PERMISSION_DENIED', message: 'You do not have CAN_MANAGE_RUN on job 123' }), 'sp_permission_missing', false],
    [403, P4, 'sp_permission_denied', false],
    [404, JSON.stringify({ error_code: 'RESOURCE_DOES_NOT_EXIST', message: 'Job 123 does not exist.' }), 'bridge_missing', false],
    [400, 'Job 123 does not exist.', 'bridge_missing', false],
    [429, 'Too many requests', 'rate_limited', true],
    [400, 'The maximum number of concurrent runs has been reached (quota)', 'rate_limited', true],
    [500, 'internal', 'jobs_unavailable', true],
    [503, '', 'jobs_unavailable', true],
    [0, '', 'jobs_unavailable', true],
    [401, 'invalid token', 'jobs_unavailable', true],
    [403, 'something else entirely', 'sp_permission_denied', false],
    [418, 'teapot', 'jobs_unavailable', true],
  ]
  for (const [status, text, code, transient] of rows) assert.deepEqual(classifyJobsError(status, text), { code, transient }, `${status} ${text.slice(0, 40)}`)
})

test('the run-now body is exactly {job_id, idempotency_token: dispatchId, job_parameters: {dispatch_id}}', () => {
  assert.deepEqual(runNowBody(777, DISPATCH), { job_id: 777, idempotency_token: DISPATCH, job_parameters: { dispatch_id: DISPATCH } })
  assert.deepEqual(Object.keys(runNowBody(777, DISPATCH)).sort(), ['idempotency_token', 'job_id', 'job_parameters'])
})

test('createSpRunner posts that body to jobs/run-now as the SP and reads run_id', async () => {
  const seen: { url: string; init: RequestInit }[] = []
  const runner = createSpRunner({
    token: async () => 'sp-token',
    host: () => 'https://ws.example.com',
    fetchImpl: (async (url: string, init: RequestInit) => {
      seen.push({ url, init })
      return new Response(JSON.stringify({ run_id: 991 }), { status: 200 })
    }) as unknown as typeof fetch,
  })
  const r = await runner.runNow(777, DISPATCH)
  assert.deepEqual(r, { status: 200, text: '', runId: 991 })
  assert.equal(seen[0]!.url, 'https://ws.example.com/api/2.2/jobs/run-now')
  assert.equal(seen[0]!.init.method, 'POST')
  assert.deepEqual(JSON.parse(String(seen[0]!.init.body)), runNowBody(777, DISPATCH))
  assert.equal((seen[0]!.init.headers as Record<string, string>).authorization, 'Bearer sp-token')
  // a bad job id is refused before any call
  assert.deepEqual(await runner.runNow(0, DISPATCH), { status: 400, text: 'bad_job_id' })
  assert.equal(seen.length, 1)
})

function dispatchOf(over: Partial<ClaimedDispatch> = {}): ClaimedDispatch {
  return { dispatchId: DISPATCH, ownerEmail: 'ana@example.com', slotAt: '2026-12-15T11:00:00.000Z', bridgeJobId: 777, bridgeState: 'active', runs: [{ runId: 'r1', scheduleId: '1', slotAt: '2026-12-15T11:00:00.000Z' }, { runId: 'r2', scheduleId: '2', slotAt: '2026-12-15T11:00:00.000Z' }], ...over }
}
function fakes(runNow: SpRunner['runNow']) {
  const calls: string[] = []
  const runner: SpRunner = { runNow: async (j, d) => (calls.push(`runNow:${j}:${d}`), runNow(j, d)), getRun: async () => ({ status: 200 }) }
  const db: DispatchDb = {
    async markDispatching(d) {
      calls.push(`mark:${d.dispatchId}`)
      return true
    },
    async recordJobRun(id, _owner, run) {
      calls.push(`job_run:${id}:${run}`)
    },
    async failDispatch(id, owner, code, o) {
      calls.push(`fail:${id}:${owner}:${code}:${o.pauseOwner ? 'pause' : 'keep'}`)
    },
  }
  const armed: string[] = []
  const watchdog = { arm: (id: string, _owner: string, jr: number | null) => void armed.push(`${id}:${jr}`), fired: () => {} }
  const sleeps: number[] = []
  const d = createDispatcher({ runner, db, watchdog, sleep: async (ms) => void sleeps.push(ms), backoffMs: [5, 30], log: quiet })
  return { calls, armed, sleeps, d }
}

test('a due dispatch: marked dispatched, ONE run-now with the dispatch id as the idempotency token, the watchdog armed', async () => {
  const f = fakes(async () => ({ status: 200, text: '', runId: 42 }))
  await f.d.onDispatch(dispatchOf())
  assert.deepEqual(f.calls, [`mark:${DISPATCH}`, `runNow:777:${DISPATCH}`, `job_run:${DISPATCH}:42`])
  assert.deepEqual(f.armed, [`${DISPATCH}:42`])
})

test('owner_inactive: every schedule of the owner is paused (pauseOwner), and nothing is retried', async () => {
  const f = fakes(async () => ({ status: 403, text: P10 }))
  await f.d.onDispatch(dispatchOf())
  assert.deepEqual(f.calls, [`mark:${DISPATCH}`, `runNow:777:${DISPATCH}`, `fail:${DISPATCH}:ana@example.com:owner_inactive:pause`])
  assert.deepEqual(f.armed, [])
  assert.deepEqual(f.sleeps, [])
})

test('no bridge or a bridge that is not active: no run-now at all', async () => {
  const a = fakes(async () => ({ status: 200, text: '', runId: 1 }))
  await a.d.onDispatch(dispatchOf({ bridgeJobId: null, bridgeState: null }))
  assert.deepEqual(a.calls, [`fail:${DISPATCH}:ana@example.com:bridge_missing:pause`])
  const b = fakes(async () => ({ status: 200, text: '', runId: 1 }))
  await b.d.onDispatch(dispatchOf({ bridgeState: 'broken' }))
  assert.deepEqual(b.calls, [`fail:${DISPATCH}:ana@example.com:bridge_unverified:pause`])
})

test('a transient failure is retried with the same idempotency token, then recovers', async () => {
  let n = 0
  const f = fakes(async () => (++n < 3 ? { status: 503, text: '' } : { status: 200, text: '', runId: 7 }))
  await f.d.onDispatch(dispatchOf())
  assert.equal(f.calls.filter((c) => c.startsWith('runNow')).length, 3)
  assert.ok(f.calls.every((c) => !c.startsWith('runNow') || c === `runNow:777:${DISPATCH}`))
  assert.deepEqual(f.sleeps, [5, 30])
  assert.deepEqual(f.armed, [`${DISPATCH}:7`])
})

test('a transient failure that never recovers fails the runs WITHOUT pausing the owner', async () => {
  const f = fakes(async () => ({ status: 429, text: '' }))
  await f.d.onDispatch(dispatchOf())
  assert.equal(f.calls.filter((c) => c.startsWith('runNow')).length, 3)
  assert.equal(f.calls.at(-1), `fail:${DISPATCH}:ana@example.com:rate_limited:keep`)
  assert.deepEqual(f.armed, [])
})

test('an SP that lost its permission pauses the owner with sp_permission_missing', async () => {
  const f = fakes(async () => ({ status: 403, text: P6 }))
  await f.d.onDispatch(dispatchOf())
  assert.equal(f.calls.at(-1), `fail:${DISPATCH}:ana@example.com:sp_permission_missing:pause`)
})

// ---- watchdog ----
function wd(o: { fail?: (id: string, code: string) => Promise<boolean>; getRun?: SpRunner['getRun'] } = {}) {
  const dbCalls: string[] = []
  const timers: { fn: () => unknown; ms: number; cleared: boolean }[] = []
  const degraded = createDegradedTracker()
  const w = createWatchdog({
    runner: { getRun: o.getRun ?? (async () => ({ status: 200, state: { result_state: 'FAILED', state_message: 'boom' } })) },
    db: {
      async failUnfired(id, owner, code) {
        dbCalls.push(`${id}:${owner}:${code}`)
        return o.fail ? o.fail(id, code) : true
      },
    },
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false }
      timers.push(t)
      return t
    },
    clearTimer: (h) => void ((h as { cleared: boolean }).cleared = true),
    degraded,
    log: quiet,
  })
  return { w, dbCalls, timers, degraded }
}

test('watchdog: armed at dispatch + 30 min; a fire that arrived costs ZERO database calls', async () => {
  const x = wd()
  x.w.arm(DISPATCH, 'ana@example.com', 42)
  assert.equal(x.timers[0]!.ms, 30 * 60_000)
  x.w.fired(DISPATCH)
  assert.equal(x.timers[0]!.cleared, true)
  assert.deepEqual(x.dbCalls, [])
  if (!x.timers[0]!.cleared) await x.timers[0]!.fn()
  assert.deepEqual(x.dbCalls, [])
})

test('watchdog: no fire -> the runs fail as bridge_run_failed (one guarded database call) and the degraded streak grows', async () => {
  const x = wd()
  x.w.arm(DISPATCH, 'ana@example.com', 42)
  await x.timers[0]!.fn()
  assert.deepEqual(x.dbCalls, [`${DISPATCH}:ana@example.com:bridge_run_failed`])
  for (let i = 0; i < 2; i++) {
    x.w.arm(`d${i}`, 'ana@example.com', 43)
    await x.timers.at(-1)!.fn()
  }
  assert.equal(x.degraded.isDegraded(), true)
})

test('watchdog keys on "no fire", not on the Jobs run state: a run that ended SUCCESS but never fired still fails', async () => {
  const x = wd({ getRun: async () => ({ status: 200, state: { result_state: 'SUCCESS' } }) })
  x.w.arm(DISPATCH, 'ana@example.com', 42)
  await x.timers[0]!.fn()
  assert.deepEqual(x.dbCalls, [`${DISPATCH}:ana@example.com:bridge_run_failed`])
})

test('watchdog: the run state only refines the code (owner_inactive, rate_limited)', async () => {
  const a = wd({ getRun: async () => ({ status: 200, state: { result_state: 'FAILED', state_message: P10 } }) })
  a.w.arm(DISPATCH, 'ana@example.com', 42)
  await a.timers[0]!.fn()
  assert.deepEqual(a.dbCalls, [`${DISPATCH}:ana@example.com:owner_inactive`])
  const b = wd({ getRun: async () => ({ status: 200, state: { result_state: 'FAILED', state_message: 'Too many requests, rate limit exceeded' } }) })
  b.w.arm(DISPATCH, 'ana@example.com', 42)
  await b.timers[0]!.fn()
  assert.deepEqual(b.dbCalls, [`${DISPATCH}:ana@example.com:rate_limited`])
})

test('watchdog: another replica already took the fire -> the guarded write reports false and nothing is counted', async () => {
  const x = wd({ fail: async () => false })
  for (let i = 0; i < 4; i++) {
    x.w.arm(`d${i}`, 'ana@example.com', 1)
    await x.timers.at(-1)!.fn()
  }
  assert.equal(x.degraded.isDegraded(), false)
})

test('watchdog: a fire taken by ANOTHER replica cannot be known here: exactly ONE guarded call per dispatch, a no-op write, nothing counted', async () => {
  const x = wd({ fail: async () => false })
  x.w.arm(DISPATCH, 'ana@example.com', 1)
  await x.timers[0]!.fn()
  assert.equal(x.dbCalls.length, 1)
  assert.equal(x.degraded.isDegraded(), false)
})

test('watchdog: a fire before run-now returns prevents a later arm from touching the database', async () => {
  const x = wd({ fail: async () => false })
  x.w.fired(DISPATCH)
  x.w.arm(DISPATCH, 'ana@example.com', 1)
  await x.timers[0]!.fn()
  assert.deepEqual(x.dbCalls, [])
})

test('watchdog: a fire during the run-state lookup prevents the pending expiry write', async () => {
  let enterLookup!: () => void
  const lookupEntered = new Promise<void>((resolve) => { enterLookup = resolve })
  let resolveLookup!: (result: Awaited<ReturnType<SpRunner['getRun']>>) => void
  const lookup = new Promise<Awaited<ReturnType<SpRunner['getRun']>>>((resolve) => { resolveLookup = resolve })
  const x = wd({
    fail: async () => false,
    getRun: async () => {
      enterLookup()
      return lookup
    },
  })
  x.w.arm(DISPATCH, 'ana@example.com', 1)
  const expiry = x.timers[0]!.fn()
  await lookupEntered
  x.w.fired(DISPATCH)
  resolveLookup({ status: 200, state: { result_state: 'SUCCESS' } })
  await expiry
  assert.deepEqual(x.dbCalls, [])
})

test('watchdog: no job run id (run-now never answered) still fails the runs', async () => {
  const x = wd()
  x.w.arm(DISPATCH, 'ana@example.com', null)
  await x.timers[0]!.fn()
  assert.deepEqual(x.dbCalls, [`${DISPATCH}:ana@example.com:bridge_run_failed`])
})
