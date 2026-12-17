import test from 'node:test'
import assert from 'node:assert/strict'
import { startScheduleEngine } from './engine.ts'

test('envelope off never asks keep-alive to mint', async () => {
  let mintCalls = 0
  let releaseBoot!: () => void
  const bootArmed = new Promise<void>((resolve) => {
    releaseBoot = resolve
  })
  const engine = startScheduleEngine({
    env: { SCHEDULES_ENABLED: '1' },
    now: () => Date.parse('2026-12-16T00:00:00Z'),
    setTimer: () => {
      releaseBoot()
      return { unref() {} }
    },
    clearTimer: () => {},
    db: {
      loadState: async () => ({ enabled: false, nextDueAt: null }),
      claim: async () => ({ dispatches: [], skipped: 0, locked: false, recovered: 0, nextDueAt: null, enabled: false }),
      finishRun: async () => true,
    },
    onDispatch: () => {},
    claimGate: () => true,
    keepAlive: {
      owners: async () => ['owner@example.test'],
      run: async () => {
        mintCalls++
        return { ok: true, minted: true }
      },
    },
  })

  assert.ok(engine)
  await bootArmed
  await engine!.stop()
  assert.equal(mintCalls, 0)
})
