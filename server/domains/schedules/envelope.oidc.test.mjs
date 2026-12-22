import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { startScheduleEngine } from './engine.ts'
import { createGrantDispatcher } from './grantDispatch.ts'
import { schedulesEnvelopeEnabled } from './envelope.ts'
import { startFakeOidc } from '../../../tests/helpers/fakeOidc.mjs'



describe("envelopeOffOidc.qa", () => {
  const HOUR = 60 * 60 * 1000

  async function waitFor(condition, description, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs
    while (!condition()) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  async function presentRefresh(fake, refresh) {
    return fetch(`${fake.host}/oidc/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: fake.state.clientId,
        grant_type: 'refresh_token',
        refresh_token: refresh,
      }),
    })
  }

  test('envelope off at boot reaches no refresh-token endpoint; key rotation still runs', async () => {
    const fake = await startFakeOidc()
    const owner = 'boot-off@example.test'
    const refresh = fake.issueRefresh(owner)
    let stateReads = 0
    let ownerLists = 0
    let rotations = 0
    const engine = startScheduleEngine({
      env: { SCHEDULES_ENABLED: '1' },
      setTimer: () => ({ unref() {} }),
      clearTimer: () => {},
      db: {
        loadState: async () => {
          stateReads++
          return { enabled: false, nextDueAt: null }
        },
        claim: async () => ({ dispatches: [], skipped: 0, locked: false, recovered: 0, nextDueAt: null, enabled: false }),
        finishRun: async () => true,
      },
      onDispatch: () => {},
      keepAlive: {
        owners: async () => {
          ownerLists++
          return [owner]
        },
        run: async () => {
          const response = await presentRefresh(fake, refresh)
          return { ok: response.ok, minted: response.ok }
        },
      },
      rotation: { tick: async () => { rotations++ } },
    })

    try {
      assert.ok(engine)
      await waitFor(() => stateReads === 1 && rotations === 1, 'boot read and key rotation')
      await engine.stop()
      assert.equal(ownerLists, 0)
      assert.equal(fake.state.tokenCalls.length, 0)
    } finally {
      await engine?.stop()
      await fake.close()
    }
  })

  test('a local off signal during a keep-alive page prevents the next fake-OIDC call', async () => {
    const fake = await startFakeOidc()
    const owners = ['first@example.test', 'second@example.test']
    const refreshes = owners.map((owner) => fake.issueRefresh(owner))
    let engine
    const engineOptions = {
      env: { SCHEDULES_ENABLED: '1' },
      setTimer: () => ({ unref() {} }),
      clearTimer: () => {},
      db: {
        loadState: async () => ({ enabled: true, nextDueAt: null }),
        claim: async () => ({ dispatches: [], skipped: 0, locked: false, recovered: 0, nextDueAt: null, enabled: true }),
        finishRun: async () => true,
      },
      onDispatch: () => {},
      keepAlive: {
        owners: async () => owners,
        run: async (owner) => {
          const response = await presentRefresh(fake, refreshes[owners.indexOf(owner)])
          engine.signal({ enabled: false })
          return { ok: response.ok, minted: response.ok }
        },
      },
    }
    engine = startScheduleEngine(engineOptions)

    try {
      assert.ok(engine)
      await waitFor(() => fake.state.tokenCalls.length >= 1, 'first token call')
      await engine.stop()
      assert.equal(fake.state.tokenCalls.length, 1)
      assert.equal(fake.state.tokenCalls[0].refresh, refreshes[0])
    } finally {
      await engine?.stop()
      await fake.close()
    }
  })

  test('a committed remote OFF is not followed by a refresh when a claim returns locked', async () => {
    const fake = await startFakeOidc()
    const owner = 'locked-off@example.test'
    const refresh = fake.issueRefresh(owner)
    const start = Date.parse('2026-12-16T00:00:00Z')
    let now = start
    let timer
    let timers = 0
    let stateReads = 0
    let claims = 0
    let runs = 0
    let postOnRun = false
    let finishSecondRun
    const secondRun = new Promise((resolve) => { finishSecondRun = resolve })
    const engine = startScheduleEngine({
      env: { SCHEDULES_ENABLED: '1' },
      now: () => now,
      setTimer: (fn) => {
        timer = fn
        timers++
        return { unref() {} }
      },
      clearTimer: () => {},
      db: {
        loadState: async () => {
          stateReads++
          return { enabled: true, nextDueAt: new Date(start + 25 * HOUR) }
        },
        claim: async () => {
          claims++
          return { dispatches: [], skipped: 0, locked: true, recovered: 0, nextDueAt: null }
        },
        finishRun: async () => true,
      },
      onDispatch: () => {},
      keepAlive: {
        owners: async () => [owner],
        run: async () => {
          runs++
          if (postOnRun) {
            const response = await presentRefresh(fake, refresh)
            finishSecondRun()
            return { ok: response.ok, minted: response.ok }
          }
          return { ok: true, minted: false }
        },
      },
    })

    try {
      assert.ok(engine)
      await waitFor(() => stateReads === 1 && runs === 1 && typeof timer === 'function', 'initial enabled read and keep-alive')
      now = start + 25 * HOUR
      postOnRun = true
      const existingWake = timer
      const armedBefore = timers
      existingWake()
      // the tick re-arms its timer as its last step, right after the point where maintenance would start: a re-arm after the locked claim ends the tick; one turn of the loop flushes what it started
      await waitFor(() => claims === 1 && timers > armedBefore, 'the locked claim and the end of its tick')
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(runs, 1, 'a locked claim runs no keep-alive')
      assert.equal(fake.state.tokenCalls.length, 0)
      finishSecondRun()
    } finally {
      await engine?.stop()
      await fake.close()
    }
  })

  test('a grant dispatch does not present a refresh token after remote OFF while this replica cache is stale', async () => {
    const fake = await startFakeOidc()
    const refresh = fake.issueRefresh('stale-dispatch@example.test')
    let stateReads = 0
    let remoteEnabled = true
    let selfChecks = 0
    const engine = startScheduleEngine({
      env: { SCHEDULES_ENABLED: '1' },
      setTimer: () => ({ unref() {} }),
      clearTimer: () => {},
      db: {
        loadState: async () => {
          stateReads++
          return { enabled: true, nextDueAt: null }
        },
        claim: async () => ({ dispatches: [], skipped: 0, locked: false, recovered: 0, nextDueAt: null, enabled: remoteEnabled }),
        finishRun: async () => true,
      },
      onDispatch: () => {},
    })
    const dispatcher = createGrantDispatcher({
      envelopeEnabled: schedulesEnvelopeEnabled,
      // the DB-backed value, read at the moment of the call (production: readEnvelopePersisted): another replica's committed OFF is visible here, the local cache is not
      envelopeGate: async () => remoteEnabled,
      mint: async () => {
        const response = await presentRefresh(fake, refresh)
        return { ok: response.ok, token: 'user-access-token', expiresAt: Date.now() + HOUR }
      },
      db: {
        skipDispatches: async () => {},
        failDispatch: async () => {},
        fire: async () => ({ kind: 'gone' }),
      },
      selfCheck: async () => { selfChecks++ },
      startTurn: async () => {},
      finish: async () => {},
      backoffMs: [],
    })

    try {
      assert.ok(engine)
      await waitFor(() => stateReads === 1, 'the local envelope cache to load ON')
      remoteEnabled = false // another replica committed OFF; scheduleEvents has no cross-process delivery
      await dispatcher.onDispatch({ dispatchId: 'd-stale', ownerEmail: 'stale-dispatch@example.test' })
      assert.equal(fake.state.tokenCalls.length, 0)
      assert.equal(selfChecks, 0)
    } finally {
      await engine?.stop()
      await fake.close()
    }
  })

  test('a slot retry does not present another refresh token after the local envelope turns OFF', async () => {
    const fake = await startFakeOidc()
    const refresh = fake.issueRefresh('retry-off@example.test')
    fake.state.nextToken.push('503', 'ok')
    let stateReads = 0
    let selfChecks = 0
    let fireCalls = 0
    let engine
    engine = startScheduleEngine({
      env: { SCHEDULES_ENABLED: '1' },
      setTimer: () => ({ unref() {} }),
      clearTimer: () => {},
      db: {
        loadState: async () => {
          stateReads++
          return { enabled: true, nextDueAt: null }
        },
        claim: async () => ({ dispatches: [], skipped: 0, locked: false, recovered: 0, nextDueAt: null, enabled: true }),
        finishRun: async () => true,
      },
      onDispatch: () => {},
    })
    const dispatcher = createGrantDispatcher({
      envelopeEnabled: schedulesEnvelopeEnabled,
      mint: async () => {
        const response = await presentRefresh(fake, refresh)
        return response.ok
          ? { ok: true, token: 'user-access-token', expiresAt: Date.now() + HOUR }
          : { ok: false, code: 'token_endpoint_unavailable', transient: true }
      },
      db: {
        skipDispatches: async () => {},
        failDispatch: async () => {},
        fire: async () => { fireCalls++; return { kind: 'gone' } },
      },
      selfCheck: async () => { selfChecks++ },
      startTurn: async () => {},
      finish: async () => {},
      sleep: async () => { engine.signal({ enabled: false }) },
      backoffMs: [0],
    })

    try {
      assert.ok(engine)
      await waitFor(() => stateReads === 1, 'the local envelope cache to load ON')
      await dispatcher.onDispatch({ dispatchId: 'd-retry', ownerEmail: 'retry-off@example.test' })
      assert.deepEqual(
        { tokenCalls: fake.state.tokenCalls.length, selfChecks, fireCalls },
        { tokenCalls: 1, selfChecks: 0, fireCalls: 0 },
        'only the request that began while ON may reach the endpoint; no self-check or fire follows OFF',
      )
    } finally {
      await engine?.stop()
      await fake.close()
    }
  })
})
