// D52 (v2-scope runner-t2): the database must be able to suspend, so NO timer queries it. The hourly sweeps (retention, ephemeral, shares, turns)
// run lazily: the first authenticated request after an hour starts them in the background (server/maintenance.ts createLazyMaintenance).
// Time is the injected clock (node:test fake Date), and "no database call" is a counted stub, never a sleep.
//
//   node --test server/maintenance.test.ts
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createLazyMaintenance, MAINTENANCE_INTERVAL_MS } from './maintenance.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOUR = 60 * 60 * 1000
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const tick = () => new Promise((r) => setImmediate(r))

function harness(over: Record<string, unknown> = {}) {
  let queries = 0
  let now = 1_000_000_000_000
  const calls: number[] = []
  const lazy = createLazyMaintenance({
    run: async () => {
      queries++ // a round is the only thing that queries the database
      calls.push(now)
    },
    now: () => now,
    log: quiet,
    ...over,
  } as Parameters<typeof createLazyMaintenance>[0])
  return { lazy, calls, queries: () => queries, advance: (ms: number) => (now += ms) }
}

test('the interval is one hour', () => {
  assert.equal(MAINTENANCE_INTERVAL_MS, HOUR)
})

test('no request, no database call: ten hours of fake time with no touch never run a round (there is no timer)', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  try {
    const h = harness()
    mock.timers.tick(10 * HOUR)
    await tick()
    assert.equal(h.queries(), 0)
    assert.equal(h.calls.length, 0)
  } finally {
    mock.timers.reset()
  }
})

test('the first request after an hour starts exactly ONE round, even with two concurrent requests', async () => {
  const h = harness()
  h.lazy.touch()
  h.lazy.touch()
  await tick()
  assert.equal(h.calls.length, 1)
  // …and the same after another hour
  h.advance(HOUR + 1)
  h.lazy.touch()
  h.lazy.touch()
  await tick()
  assert.equal(h.calls.length, 2)
})

test('a request inside the hour starts none', async () => {
  const h = harness()
  h.lazy.touch()
  await tick()
  assert.equal(h.calls.length, 1)
  h.advance(HOUR - 1000)
  h.lazy.touch()
  await tick()
  assert.equal(h.calls.length, 1)
  h.advance(1000)
  h.lazy.touch()
  await tick()
  assert.equal(h.calls.length, 2)
})

test('the request is not delayed by the round: touch() returns at once (undefined) while the round never settles', async () => {
  let started = false
  const h = harness({ run: () => ((started = true), new Promise(() => {})) })
  assert.equal(h.lazy.touch(), undefined, 'synchronous, nothing to await')
  assert.equal(started, false, 'the round starts after the request has been let through, not inside touch()')
  await tick()
  assert.equal(started, true)
})

test('a round that is still running is not started twice, and a failing round is logged, never thrown (and not retried inside the hour)', async () => {
  const warned: string[] = []
  let n = 0
  const h = harness({
    run: async () => {
      n++
      throw new Error('db down')
    },
    log: { ...quiet, warn: (m: string) => warned.push(m) },
  })
  h.lazy.touch()
  await tick()
  await tick()
  assert.equal(n, 1)
  assert.equal(warned.length, 1)
  h.advance(60_000)
  h.lazy.touch()
  await tick()
  assert.equal(n, 1, 'no hammering a database that is down')

  let release!: () => void
  let started = 0
  const g = harness({ run: () => ((started++), new Promise<void>((r) => (release = r))) })
  g.lazy.touch()
  await tick()
  g.advance(2 * HOUR)
  g.lazy.touch()
  await tick()
  assert.equal(started, 1, 'the first round is still running')
  release()
})

test('no timer anywhere starts the sweeps: server/index.js does not call startRetentionScheduler and retention.ts exports no scheduler or setInterval', () => {
  const index = fs.readFileSync(path.join(HERE, 'index.js'), 'utf8')
  const retention = fs.readFileSync(path.join(HERE, 'retention.ts'), 'utf8')
  assert.doesNotMatch(index, /startRetentionScheduler/)
  assert.doesNotMatch(retention, /startRetentionScheduler|setInterval|SCHEDULER_INTERVAL_MS/)
})

test('authenticated requests are the trigger: auth.ts touches the lazy maintenance after it accepted the identity', () => {
  const auth = fs.readFileSync(path.join(HERE, 'middleware', 'auth.ts'), 'utf8')
  assert.match(auth, /touchMaintenance\(\)/)
  assert.ok(auth.indexOf('touchMaintenance()') > auth.indexOf("'Identidade do usuário não encontrada"), 'only after both the token and the e-mail were accepted')
})
