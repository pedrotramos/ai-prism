import test from 'node:test'
import assert from 'node:assert/strict'
import { startScheduleEngine } from './engine.ts'
import { createDispatcher } from './dispatch.ts'

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test('a remote envelope-off commit after claim commit prevents its later bridge trigger', async () => {
  const timerArmed = deferred()
  const claimStarted = deferred()
  const claimRelease = deferred()
  const markCalled = deferred()
  let timer
  let claimCommitted = false
  let offCommitted = false
  let markCallsAfterOff = 0
  let runNowCallsAfterOff = 0
  const dispatcher = createDispatcher({
    runner: {
      async runNow() {
        if (claimCommitted && offCommitted) runNowCallsAfterOff++
        return { status: 200, text: '', runId: 7 }
      },
      async getRun() { return { status: 200 } },
    },
    db: {
      async markDispatching() {
        if (claimCommitted && offCommitted) markCallsAfterOff++
        markCalled.resolve()
        // the real markDispatching is conditional on the PERSISTED switch in its own statement (server/db/agentScheduler.ts, proved in scheduleFire.pg.test.ts):
        // once the off is committed it moves nothing and answers false, wherever the replica's cache stands
        return !offCommitted
      },
      async recordJobRun() {},
      async failDispatch() {},
    },
    watchdog: { arm() {}, fired() {}, stop() {} },
    sleep: async () => {},
    backoffMs: [],
    log: { info() {}, warn() {} },
  })
  const engine = startScheduleEngine({
    env: { SCHEDULES_ENABLED: '1' },
    now: () => 10_000,
    setTimer(fn) {
      timer = fn
      timerArmed.resolve()
      return 1
    },
    clearTimer() {},
    log: { info() {}, warn() {}, error() {}, debug() {} },
    db: {
      async loadState() { return { enabled: true, nextDueAt: new Date(0) } },
      async claim() {
        claimStarted.resolve()
        await claimRelease.promise
        return {
          dispatches: [{ dispatchId: 'd1', ownerEmail: 'owner@example.test', slotAt: new Date(0).toISOString(), bridgeJobId: 1, bridgeState: 'active', runs: [] }],
          skipped: 0,
          locked: false,
          recovered: 0,
          nextDueAt: null,
          enabled: true,
        }
      },
      async finishRun() { return true },
      async skipDispatches() { return 1 },
    },
    onDispatch: dispatcher.onDispatch,
  })

  try {
    await timerArmed.promise
    timer()
    await claimStarted.promise

    // The claim transaction releases its advisory lock at commit. A remote
    // admin writer can commit off before this replica receives the claim result.
    claimCommitted = true
    offCommitted = true
    claimRelease.resolve()
    await markCalled.promise
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) // let the dispatcher go on, if it were going to
    // the dispatch was refused at the gate (one call, answered false), and Jobs was never called after the off commit
    assert.deepEqual([markCallsAfterOff, runNowCallsAfterOff], [1, 0])
  } finally {
    await engine.stop()
  }
})
