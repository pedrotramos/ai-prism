// RS-7 (QA r1): shutdown() finishes inside AppKit's 10 s per-plugin budget even when a scheduler stop waits its full 10 s bound.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeLifecycle } from '../server/lifecycle.ts'

const base = (over = {}) => ({
  env: {},
  startAgentScheduler: () => ({ stop: () => new Promise((resolve) => setTimeout(resolve, 10_000).unref()) }),
  noteLegacySchedulesIdentity: () => {},
  wireScheduleFire: () => {},
  schedulesEngineGuard: async () => ({ ok: true }),
  startScheduleEngine: () => null,
  eventHub: { start: () => {}, close: async () => {} },
  drainTurns: async () => {},
  warn: () => {},
  ...over,
})

void test('shutdown finishes before the 10 s plugin budget when a scheduler stop reaches its 10 s bound', async () => {
  const warns = []
  const lifecycle = makeLifecycle(base({ warn: (m, meta) => warns.push([m, meta]) }))
  await lifecycle.setup()
  const t0 = performance.now()
  await lifecycle.shutdown()
  const ms = performance.now() - t0
  assert.ok(ms < 9_500, `shutdown took ${ms.toFixed(0)} ms; the hook deadline is 9.2 s and AppKit's budget 10 s`)
  assert.deepEqual(warns.map(([m, meta]) => [m, meta.steps]), [['appkit: shutdown deadline reached, abandoning unfinished steps', ['agent scheduler stop']]])
})

void test('a step that finishes in time is never reported as abandoned, and the deadline is the only wait', async () => {
  const warns = []
  const lifecycle = makeLifecycle(base({ deadlineMs: 200, warn: (m) => warns.push(m), startAgentScheduler: () => ({ stop: async () => {} }) }))
  await lifecycle.setup()
  await lifecycle.shutdown()
  assert.deepEqual(warns, [])
})

void test('the drain keeps running to its own end while a slow scheduler is abandoned at the deadline', async () => {
  const calls = []
  const lifecycle = makeLifecycle(base({ deadlineMs: 300, drainTurns: async () => { await new Promise((r) => setTimeout(r, 100)); calls.push('drained') } }))
  await lifecycle.setup()
  const t0 = performance.now()
  await lifecycle.shutdown()
  assert.deepEqual(calls, ['drained'])
  assert.ok(performance.now() - t0 < 1_000)
})
