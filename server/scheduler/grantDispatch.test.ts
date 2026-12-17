// grantDispatch (sched-g-t4, design-schedules-jobs.md §15.4 "mint", §15.8): a due slot is fired IN PROCESS with the owner's minted token. Every dependency is a fake
// (token endpoint behind `mint`, the database, the turn): no Postgres, no network. The SQL of the new fire claim is proven in scheduleFire.pg.test.ts.
//
//   node --test server/scheduler/grantDispatch.test.ts
//
//   - the minted token (never an SP token) reaches the fire claim and the turn; the run is finished; the dispatch is `fired` by the claim
//   - the admin's envelope off => ZERO mints (and nothing started; the claimed dispatch is released)
//   - EVERY GrantCode is mapped: a permanent one fails the dispatch and pauses the owner's schedules (paused_system, the code is the visible reason); only the token
//     endpoint's outage retries (then fails the runs without pausing); lease_lost and owner_inactive pause and NEVER fall back to the SP (D61)
//   - the database calls of a slot, counted through the engine's SchedulerDb: the claim + ONE grant read (the mint) + the fire claim (the prompt) + the finish
//   - runFiredRuns re-mints ONCE when the token would expire mid-turn, instead of failing the rest as token_expired
//   - no token, refresh token or secret in any log line (log capture)
import test from 'node:test'
import assert from 'node:assert/strict'
import { createGrantDispatcher, createScheduleDispatchRouter, grantClaimGate, grantDisposition, schedulesIdentity } from './grantDispatch.ts'
import type { GrantDispatchDeps } from './grantDispatch.ts'
import { runFiredRuns } from './fireRuns.ts'
import type { ScheduleRunOutcome, StartedTurn, TurnStarter } from './fireRuns.ts'
import { startScheduleEngine } from './engine.ts'
import type { ClaimedDispatch, ScheduleDb } from './engine.ts'
import type { FiredRun } from '../db/scheduleFire.ts'

const OWNER = 'ceo@example.com'
const D1 = '0b6f3f5e-5a0e-4a52-9a3b-111111111111'
const ACCESS = 'access-token-' + 'A'.repeat(24)
const quiet = { info() {}, warn() {} }
const run = (id: string): FiredRun => ({ runId: id, scheduleId: `s${id}`, name: `Resumo ${id}`, prompt: `Responda ${id}`, language: null, model: null, tools: [] })
const dispatch = (runs: string[] = ['r1']): ClaimedDispatch => ({
  dispatchId: D1,
  ownerEmail: OWNER,
  slotAt: '2026-12-16T15:00:00.000Z',
  bridgeJobId: null,
  bridgeState: null,
  runs: runs.map((r) => ({ runId: r, scheduleId: `s${r}`, slotAt: '2026-12-16T15:00:00.000Z' })),
})
const okTurn = (): StartedTurn => ({ runId: 'tr', done: Promise.resolve({ status: 'succeeded', errorCode: null, sessionId: '9', turnRunId: 'tr', costUsd: 0.01, unpriced: false }) })

function harness(over: Partial<GrantDispatchDeps> & { mintResults?: Array<Awaited<ReturnType<GrantDispatchDeps['mint']>>>; claim?: 'started' | 'gone'; runs?: string[] } = {}) {
  const calls: string[] = []
  const minted: string[] = []
  const fired: { owner: string; token: string; id: string }[] = []
  const started: { owner: string; token: string; runId: string }[] = []
  const finished: { runId: string; out: ScheduleRunOutcome }[] = []
  const failed: { id: string; owner: string; code: string; pauseOwner: boolean }[] = []
  const skipped: string[][] = []
  const results = [...(over.mintResults ?? [])]
  const runs = over.runs ?? ['r1']
  const deps: GrantDispatchDeps = {
    mint: async (owner) => {
      calls.push('mint')
      minted.push(owner)
      return results.shift() ?? { ok: true, token: ACCESS, expiresAt: Date.now() + 3600_000 }
    },
    envelopeEnabled: () => true,
    db: {
      fire: async (owner, token, id) => {
        calls.push('fire')
        fired.push({ owner, token, id })
        return over.claim === 'gone' ? { kind: 'gone' } : { kind: 'started', runs: runs.map(run) }
      },
      failDispatch: async (id, owner, code, o) => {
        calls.push('failDispatch')
        failed.push({ id, owner, code, pauseOwner: o.pauseOwner })
        return true
      },
      skipDispatches: async (ids, code) => {
        calls.push('skip')
        skipped.push(code ? [...ids, code] : ids)
        return ids.length
      },
    },
    startTurn: (async (i) => {
      calls.push('turn')
      started.push({ owner: i.ownerEmail, token: i.token, runId: i.run.runId })
      return okTurn()
    }) as TurnStarter,
    finish: async (_owner, runId, out) => {
      calls.push('finish')
      finished.push({ runId, out })
      return true
    },
    sleep: async () => {},
    log: quiet,
    ...over,
  }
  return { d: createGrantDispatcher(deps), calls, minted, fired, started, finished, failed, skipped }
}

test('a due slot: one mint for the owner, the fire claim and the turn carry the MINTED token, the run is finished', async () => {
  const h = harness({ runs: ['r1', 'r2'] })
  await h.d.onDispatch(dispatch(['r1', 'r2']))
  assert.deepEqual(h.minted, [OWNER])
  assert.deepEqual(h.fired, [{ owner: OWNER, token: ACCESS, id: D1 }])
  assert.deepEqual(h.started.map((s) => [s.owner, s.token, s.runId]), [[OWNER, ACCESS, 'r1'], [OWNER, ACCESS, 'r2']])
  assert.deepEqual(h.finished.map((f) => [f.runId, f.out.status]), [['r1', 'succeeded'], ['r2', 'succeeded']])
  assert.deepEqual(h.failed, [])
})

test('a fire claim that finds nothing to start (already fired, gone) starts nothing and fails nothing', async () => {
  const h = harness({ claim: 'gone' })
  await h.d.onDispatch(dispatch())
  assert.deepEqual(h.calls, ['mint', 'fire'])
})

test('the envelope off => ZERO mints, nothing started, the claimed dispatch is released', async () => {
  const h = harness({ envelopeEnabled: () => false })
  await h.d.onDispatch(dispatch())
  assert.deepEqual(h.minted, [])
  assert.deepEqual(h.calls, ['skip'])
  assert.deepEqual(h.skipped, [[D1]])
})

test('every GrantCode has a disposition; the token endpoint outage, a lost lease and an unavailable key ring are transient; the integration missing is a hold', () => {
  const entries = Object.entries(grantDisposition)
  assert.deepEqual(
    entries.map(([c]) => c).sort(),
    ['admin_off', 'app_access_revoked', 'grant_expired', 'grant_identity_mismatch', 'grant_revoked', 'grant_scope_invalid', 'grant_undecryptable', 'key_unavailable', 'lease_lost', 'not_authorized', 'oauth_not_configured', 'owner_inactive', 'token_endpoint_unavailable']
  )
  assert.deepEqual(entries.filter(([, v]) => v === 'retry').map(([c]) => c).sort(), ['key_unavailable', 'lease_lost', 'token_endpoint_unavailable'])
  assert.deepEqual(entries.filter(([, v]) => v === 'skip').map(([c]) => c).sort(), ['admin_off', 'oauth_not_configured'])
})

for (const code of Object.entries(grantDisposition).filter(([, v]) => v === 'pause').map(([c]) => c)) {
  test(`${code}: the dispatch fails with that code, the owner's schedules pause (paused_system), no turn, never the SP`, async () => {
    const h = harness({ mintResults: [{ ok: false, code: code as never, transient: false }] })
    await h.d.onDispatch(dispatch())
    assert.deepEqual(h.failed, [{ id: D1, owner: OWNER, code, pauseOwner: true }])
    assert.deepEqual(h.calls, ['mint', 'failDispatch'], 'one mint, no fire claim, no turn, no retry')
  })
}

test('the token endpoint is down: retried with the backoff, then the runs fail WITHOUT pausing the owner', async () => {
  const waits: number[] = []
  const down = { ok: false as const, code: 'token_endpoint_unavailable' as const, transient: true }
  const h = harness({ mintResults: [down, down, down], sleep: async (ms) => void waits.push(ms), backoffMs: [5, 30] })
  await h.d.onDispatch(dispatch())
  assert.deepEqual(h.minted.length, 3)
  assert.deepEqual(waits, [5, 30])
  assert.deepEqual(h.failed, [{ id: D1, owner: OWNER, code: 'token_endpoint_unavailable', pauseOwner: false }])
  assert.equal(h.started.length, 0)
})

test('the token endpoint recovers on the second try: the slot runs', async () => {
  const h = harness({ mintResults: [{ ok: false, code: 'token_endpoint_unavailable', transient: true }], backoffMs: [1, 1] })
  await h.d.onDispatch(dispatch())
  assert.equal(h.minted.length, 2)
  assert.equal(h.started.length, 1)
  assert.deepEqual(h.failed, [])
})

test('a mint that throws is a transient outage, and what it threw is never logged', async () => {
  const lines: string[] = []
  const h = harness({
    mint: async () => {
      throw new Error(`boom ${ACCESS}`)
    },
    backoffMs: [],
    log: { info: (m, f) => void lines.push(m + JSON.stringify(f ?? {})), warn: (m, f) => void lines.push(m + JSON.stringify(f ?? {})) },
  })
  await h.d.onDispatch(dispatch())
  assert.deepEqual(h.failed, [{ id: D1, owner: OWNER, code: 'token_endpoint_unavailable', pauseOwner: false }])
  assert.ok(lines.length > 0)
  assert.ok(!lines.join('\n').includes(ACCESS))
})

test('the app-access check: an owner who lost the app pauses as app_access_revoked, with no turn', async () => {
  const h = harness({ appAccess: async () => false })
  await h.d.onDispatch(dispatch())
  assert.deepEqual(h.failed, [{ id: D1, owner: OWNER, code: 'app_access_revoked', pauseOwner: true }])
  assert.deepEqual(h.calls, ['mint', 'failDispatch'])
})

test('the app-access check throws: the dispatch fails closed, WITHOUT pausing the owner, no turn', async () => {
  const h = harness({
    appAccess: async () => {
      throw new Error('acl unreadable')
    },
  })
  await h.d.onDispatch(dispatch())
  assert.deepEqual(h.failed, [{ id: D1, owner: OWNER, code: 'app_access_check_failed', pauseOwner: false }])
  assert.equal(h.started.length, 0)
})

test('no app-access check configured (T0 Q-h unknown): the slot is not blocked', async () => {
  const h = harness()
  await h.d.onDispatch(dispatch())
  assert.equal(h.started.length, 1)
})

test('SCHEDULES_IDENTITY: grant by default, bridge only when it says so', () => {
  assert.equal(schedulesIdentity({}), 'grant')
  assert.equal(schedulesIdentity({ SCHEDULES_IDENTITY: 'grant' }), 'grant')
  assert.equal(schedulesIdentity({ SCHEDULES_IDENTITY: 'bridge' }), 'bridge')
  assert.equal(schedulesIdentity({ SCHEDULES_IDENTITY: ' Bridge ' }), 'bridge')
  assert.equal(schedulesIdentity({ SCHEDULES_IDENTITY: 'sp' }), 'grant', 'an unknown value never selects another identity')
})

test('the router sends a dispatch to the path the flag names, read at dispatch time', async () => {
  const seen: string[] = []
  let mode: 'grant' | 'bridge' = 'grant'
  const r = createScheduleDispatchRouter({ identity: () => mode, bridge: { onDispatch: async () => void seen.push('bridge') }, grant: { onDispatch: async () => void seen.push('grant') } })
  await r.onDispatch(dispatch())
  mode = 'bridge'
  await r.onDispatch(dispatch())
  assert.deepEqual(seen, ['grant', 'bridge'])
})

test('database calls of one slot, through the engine: the claim + ONE grant read + the fire claim + the finish (counts, not timings)', async () => {
  const calls: string[] = []
  let wake: (() => unknown) | null = null
  let claimed = false
  const db: ScheduleDb = {
    loadState: async () => (calls.push('loadState'), { enabled: true, nextDueAt: new Date(1_000) }),
    claim: async () => {
      calls.push('claim')
      const dispatches = claimed ? [] : [dispatch()]
      claimed = true
      return { dispatches, skipped: 0, locked: false, recovered: 0, nextDueAt: null, enabled: true }
    },
    finishRun: async () => (calls.push('finishRun'), true),
  }
  const dispatcher = createGrantDispatcher({
    mint: async () => (calls.push('grantRead'), { ok: true, token: ACCESS, expiresAt: Date.now() + 3600_000 }),
    envelopeEnabled: () => true,
    db: { fire: async () => (calls.push('fire'), { kind: 'started' as const, runs: [run('r1')] }), failDispatch: async () => true, skipDispatches: async () => 0 },
    startTurn: (async () => okTurn()) as TurnStarter,
    finish: (owner, runId, out) => db.finishRun(owner, runId, out),
    sleep: async () => {},
    log: quiet,
  })
  const engine = startScheduleEngine({
    env: { SCHEDULES_ENABLED: '1' },
    now: () => 2_000,
    setTimer: (fn) => ((wake = fn), { unref() {} }),
    clearTimer: () => {},
    onDispatch: (d) => dispatcher.onDispatch(d),
    db,
    log: { info() {}, warn() {}, error() {}, debug() {} } as never,
  })
  const settle = async () => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r))
  }
  await settle()
  await (wake as unknown as () => unknown)()
  await settle()
  await engine!.stop()
  assert.deepEqual(calls, ['loadState', 'claim', 'grantRead', 'fire', 'finishRun'])
})

// ---- runFiredRuns: re-mint once ------------------------------------------------------------------------------------------------------------------------
test('runFiredRuns re-mints ONCE when the token would expire before the next turn ends, and the later runs use the new token', async () => {
  let t = 0
  const used: string[] = []
  let mints = 0
  const out: Record<string, ScheduleRunOutcome> = {}
  await runFiredRuns({
    ownerEmail: OWNER,
    token: 'tok-1',
    tokenExpiresAt: 12 * 60_000, // 12 minutes: the first turn fits, the second would end after expiry
    remint: async () => {
      mints++
      return { token: 'tok-2', expiresAt: t + 3600_000 }
    },
    runs: [run('a'), run('b'), run('c')],
    now: () => t,
    startTurn: (async (i: { token: string }) => {
      used.push(i.token)
      t += 5 * 60_000
      return okTurn()
    }) as TurnStarter,
    finish: async (_o, id, o) => void (out[id] = o),
  })
  assert.equal(mints, 1)
  assert.deepEqual(used, ['tok-1', 'tok-2', 'tok-2'])
  assert.deepEqual(Object.values(out).map((o) => o.status), ['succeeded', 'succeeded', 'succeeded'])
})

test('runFiredRuns: a second expiry after the one re-mint fails the rest as token_expired (never loops, never runs with a dead token)', async () => {
  let t = 0
  let mints = 0
  const used: string[] = []
  const out: Record<string, ScheduleRunOutcome> = {}
  await runFiredRuns({
    ownerEmail: OWNER,
    token: 'tok-1',
    tokenExpiresAt: 1_000,
    remint: async () => (mints++, { token: 'tok-2', expiresAt: t + 1_000 }),
    runs: [run('a'), run('b')],
    now: () => t,
    startTurn: (async (i: { token: string }) => (used.push(i.token), okTurn())) as TurnStarter,
    finish: async (_o, id, o) => void (out[id] = o),
  })
  assert.equal(mints, 1)
  assert.deepEqual(used, [])
  assert.deepEqual(Object.values(out).map((o) => o.errorCode), ['token_expired', 'token_expired'])
})

test('runFiredRuns: a failed re-mint fails the run as token_expired', async () => {
  const out: Record<string, ScheduleRunOutcome> = {}
  await runFiredRuns({
    ownerEmail: OWNER,
    token: 'tok-1',
    tokenExpiresAt: 0,
    remint: async () => null,
    runs: [run('a')],
    now: () => 0,
    startTurn: (async () => okTurn()) as TurnStarter,
    finish: async (_o, id, o) => void (out[id] = o),
  })
  assert.equal(out.a!.errorCode, 'token_expired')
})

test('runFiredRuns without tokenExpiresAt keeps the fire route behaviour (fixed 50 min window)', async () => {
  let t = 0
  const out: Record<string, ScheduleRunOutcome> = {}
  await runFiredRuns({
    ownerEmail: OWNER,
    token: 'tok',
    runs: [run('a'), run('b')],
    now: () => t,
    startTurn: (async () => ((t += 51 * 60_000), okTurn())) as TurnStarter,
    finish: async (_o, id, o) => void (out[id] = o),
  })
  assert.deepEqual([out.a!.status, out.b!.errorCode], ['succeeded', 'token_expired'])
})

// ---- log capture -----------------------------------------------------------------------------------------------------------------------------------------
test('log capture: a whole slot (success and a failing turn) writes no token to stdout or stderr', async () => {
  const chunks: string[] = []
  const so = process.stdout.write.bind(process.stdout)
  const se = process.stderr.write.bind(process.stderr)
  const grab = (c: unknown) => (chunks.push(String(c)), true)
  process.stdout.write = grab as never
  process.stderr.write = grab as never
  try {
    const h = harness({
      startTurn: (async () => {
        throw Object.assign(new Error(`gateway said bearer ${ACCESS}`), { code: 'turn_boom' })
      }) as TurnStarter,
      log: undefined,
    })
    await h.d.onDispatch(dispatch())
    const h2 = harness({ mintResults: [{ ok: false, code: 'owner_inactive', transient: false }], log: undefined })
    await h2.d.onDispatch(dispatch())
  } finally {
    process.stdout.write = so
    process.stderr.write = se
  }
  const all = chunks.join('')
  assert.ok(all.length > 0, 'the capture saw the warnings')
  assert.ok(!all.includes(ACCESS))
})

test('lease_lost is transient: retried with the same backoff, then the runs fail WITHOUT pausing the owner', async () => {
  const waits: number[] = []
  const lost = { ok: false as const, code: 'lease_lost' as const, transient: true }
  const h = harness({ mintResults: [lost, lost, lost], sleep: async (ms) => void waits.push(ms), backoffMs: [5, 30] })
  await h.d.onDispatch(dispatch())
  assert.equal(h.minted.length, 3)
  assert.deepEqual(waits, [5, 30])
  assert.deepEqual(h.failed, [{ id: D1, owner: OWNER, code: 'lease_lost', pauseOwner: false }])
  assert.equal(h.started.length, 0)
})

test('lease_lost then a good mint: the slot runs, nothing fails', async () => {
  const h = harness({ mintResults: [{ ok: false, code: 'lease_lost', transient: true }], backoffMs: [1] })
  await h.d.onDispatch(dispatch())
  assert.equal(h.started.length, 1)
  assert.deepEqual(h.failed, [])
})

test('claim gate: the grant path claims only when the integration is configured; the bridge path is never gated by it', () => {
  assert.equal(grantClaimGate({ identity: () => 'grant', configured: () => false })(), false)
  assert.equal(grantClaimGate({ identity: () => 'grant', configured: () => true })(), true)
  assert.equal(grantClaimGate({ identity: () => 'bridge', configured: () => false })(), true)
})

test('key_unavailable is transient: retried, then the runs fail WITHOUT pausing the owner', async () => {
  const k = { ok: false as const, code: 'key_unavailable' as const, transient: true }
  const h = harness({ mintResults: [k, k, k], backoffMs: [1, 1] })
  await h.d.onDispatch(dispatch())
  assert.equal(h.minted.length, 3)
  assert.deepEqual(h.failed, [{ id: D1, owner: OWNER, code: 'key_unavailable', pauseOwner: false }])
})

test('oauth_not_configured at the mint (the integration was deleted: invalid_client) is a HOLD: the slot is skipped with that code, nothing fails, NOTHING is paused', async () => {
  const h = harness({ mintResults: [{ ok: false, code: 'oauth_not_configured', transient: false }] })
  await h.d.onDispatch(dispatch())
  assert.deepEqual(h.failed, [], 'no failed dispatch, so no failure counted and no pause')
  assert.deepEqual(h.skipped, [[D1, 'oauth_not_configured']])
  assert.deepEqual(h.calls, ['mint', 'skip'])
})

test('the offline gateway self-check is told the minted token (once per dispatch) and a failing check never fails the slot', async () => {
  const seen: string[] = []
  const h = harness({ selfCheck: async (t: string) => void seen.push(t) })
  await h.d.onDispatch(dispatch())
  assert.deepEqual(seen, [ACCESS])
  assert.equal(h.started.length, 1)
  const g = harness({
    selfCheck: async () => {
      throw new Error(`boom ${ACCESS}`)
    },
  })
  await g.d.onDispatch(dispatch())
  assert.equal(g.started.length, 1)
})

// ---- the envelope at the moment of the call (sched-g envelope-kill) ---------------------------------------------------------------------------------------------
test('admin_off from the mint (the persisted fence inside it) is a HOLD: the slot is skipped with that code, nothing fails, nothing pauses', async () => {
  const h = harness({ mintResults: [{ ok: false, code: 'admin_off', transient: false }] })
  await h.d.onDispatch(dispatch())
  assert.deepEqual(h.failed, [])
  assert.deepEqual(h.skipped, [[D1, 'admin_off']])
})

test('the DB-backed envelope is read BEFORE every mint attempt: a stale replica cache (ON) with the persisted switch OFF presents no credential and runs nothing', async () => {
  let reads = 0
  const h = harness({ envelopeGate: async () => (reads++, false) })
  await h.d.onDispatch(dispatch())
  assert.equal(reads, 1)
  assert.deepEqual(h.minted, [])
  assert.deepEqual(h.calls, ['skip'])
})

test('a RETRY re-checks the envelope before minting again: OFF during the backoff stops the slot (one mint, no self-check, no fire, no turn)', async () => {
  let on = true
  const seen: string[] = []
  const down = { ok: false as const, code: 'token_endpoint_unavailable' as const, transient: true }
  const h = harness({ mintResults: [down], envelopeEnabled: () => on, sleep: async () => void (on = false), backoffMs: [1], selfCheck: async () => void seen.push('selfCheck') })
  await h.d.onDispatch(dispatch())
  assert.equal(h.minted.length, 1, 'only the attempt that began while ON')
  assert.deepEqual(seen, [])
  assert.deepEqual(h.fired, [])
  assert.equal(h.started.length, 0)
  assert.deepEqual(h.skipped, [[D1]])
})

test('OFF while a mint is in flight: the token that comes back is DROPPED (no self-check, no app-access call, no fire, no turn)', async () => {
  let on = true
  const seen: string[] = []
  const h = harness({
    envelopeEnabled: () => on,
    mint: async () => {
      on = false
      return { ok: true, token: ACCESS, expiresAt: Date.now() + 3600_000 }
    },
    selfCheck: async () => void seen.push('selfCheck'),
    appAccess: async () => (seen.push('appAccess'), true),
  })
  await h.d.onDispatch(dispatch())
  assert.deepEqual(seen, [])
  assert.deepEqual(h.fired, [])
  assert.equal(h.started.length, 0)
  assert.deepEqual(h.skipped, [[D1]])
})
