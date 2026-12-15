// The activation dialog's logic (design-schedules-jobs.md 7.1, 14.2): which of the D60 states a bridge answer means, and the poller
// that watches for the activation (every 5 s, at most 5 min, only while the dialog is open). Pure: the clock and the fetch are injected.
//
//   node --test client/src/lib/scheduleBridge.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BROKEN_COPY, POLL_MAX_MS, POLL_MS, classifyBridge, createBridgePoller } from './scheduleBridge.ts'
import type { BridgeView } from './scheduleBridge.ts'

const view = (over: Partial<BridgeView> = {}): BridgeView => ({ state: 'none', capability: 'ok', degraded: false, activateUrl: 'https://h/#workspace/p', jobTags: {}, minVersion: 1, appName: 'ai-prism', ...over })

test('classify: every D60 state', () => {
  assert.deepEqual(classifyBridge(view({ capability: 'feature_off' })), { kind: 'feature_off' })
  assert.deepEqual(classifyBridge(view({ capability: 'admin_off' })), { kind: 'admin_off' })
  assert.deepEqual(classifyBridge(view()), { kind: 'not_activated', degraded: false })
  assert.deepEqual(classifyBridge(view({ state: 'pending' })), { kind: 'not_activated', degraded: false })
  assert.deepEqual(classifyBridge(view({ state: 'active' })), { kind: 'active', degraded: false })
  assert.deepEqual(classifyBridge(view({ state: 'active', degraded: true })), { kind: 'active', degraded: true })
  assert.deepEqual(classifyBridge(view({ state: 'broken', code: 'bridge_missing' })), { kind: 'broken', code: 'bridge_missing', degraded: false })
})

test('classify: the off capability wins over a stale state, and a 404 schedules_disabled is feature_off', () => {
  assert.equal(classifyBridge(view({ capability: 'admin_off', state: 'active' })).kind, 'admin_off')
  assert.deepEqual(classifyBridge(null, { status: 404, code: 'schedules_disabled' }), { kind: 'feature_off' })
  assert.deepEqual(classifyBridge(null, { status: 500 }), { kind: 'unavailable' })
})

test('classify: a broken answer without a code still reads as broken', () => {
  assert.deepEqual(classifyBridge(view({ state: 'broken' })), { kind: 'broken', code: 'unknown', degraded: false })
})

test('every BridgeCode T2 ships has broken copy, and it is one of the three message groups', () => {
  const codes = ['not_run_as_owner', 'sp_permission_too_broad', 'sp_permission_missing', 'script_outside_home', 'script_outdated', 'owner_inactive', 'bridge_missing', 'serverless_unavailable', 'bridge_unverified', 'unknown']
  for (const c of codes) assert.ok(['reactivate', 'contact_admin', 'unavailable'].includes(BROKEN_COPY[c] ?? ''), c)
  assert.equal(BROKEN_COPY.bridge_missing, 'reactivate')
  assert.equal(BROKEN_COPY.owner_inactive, 'reactivate')
})

function clock() {
  let t = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  let id = 0
  return {
    now: () => t,
    setTimer: (fn: () => void, ms: number) => { timers.set(++id, { at: t + ms, fn }); return id },
    clearTimer: (h: unknown) => void timers.delete(h as number),
    pending: () => timers.size,
    async advance(ms: number) {
      const end = t + ms
      const flush = () => new Promise<void>((r) => setImmediate(r))
      await flush()
      for (;;) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
        if (!next || next[1].at > end) break
        t = next[1].at
        timers.delete(next[0])
        next[1].fn()
        await flush()
      }
      t = end
    },
  }
}

function setup(answers: Array<BridgeView | Error>) {
  const c = clock()
  const log: string[] = []
  let calls = 0
  const p = createBridgePoller({
    fetchState: async () => {
      const a = answers[Math.min(calls, answers.length - 1)]!
      calls++
      if (a instanceof Error) throw a
      return a
    },
    onState: (v) => log.push(`state:${v.state}`),
    onTimeout: () => log.push('timeout'),
    setTimer: c.setTimer,
    clearTimer: c.clearTimer,
  })
  return { c, p, log, calls: () => calls }
}

test('polls once at start and then every 5 s', async () => {
  const s = setup([view()])
  s.p.start()
  await s.c.advance(0)
  assert.equal(s.calls(), 1)
  await s.c.advance(POLL_MS * 3)
  assert.equal(s.calls(), 4)
  s.p.stop()
})

test('stops on active: no request after the answer that says active', async () => {
  const s = setup([view(), view(), view({ state: 'active' })])
  s.p.start()
  await s.c.advance(POLL_MS * 10)
  assert.equal(s.calls(), 3)
  assert.equal(s.c.pending(), 0)
  assert.deepEqual(s.log.at(-1), 'state:active')
})

test('stops on stop(): requests are counted, not time', async () => {
  const s = setup([view()])
  s.p.start()
  await s.c.advance(POLL_MS * 2)
  const before = s.calls()
  s.p.stop()
  await s.c.advance(POLL_MS * 50)
  assert.equal(s.calls(), before)
  assert.equal(s.c.pending(), 0)
})

test('times out after 5 min, once, with no further requests', async () => {
  const s = setup([view()])
  s.p.start()
  await s.c.advance(POLL_MAX_MS + POLL_MS * 20)
  assert.equal(s.log.filter((l) => l === 'timeout').length, 1)
  assert.ok(s.calls() <= POLL_MAX_MS / POLL_MS + 1, `calls=${s.calls()}`)
  const n = s.calls()
  await s.c.advance(POLL_MS * 20)
  assert.equal(s.calls(), n)
  assert.equal(s.c.pending(), 0)
})

test('times out at 5 min even when a bridge request never settles', async () => {
  const c = clock()
  let calls = 0
  let timeouts = 0
  const p = createBridgePoller({
    fetchState: () => {
      calls++
      return new Promise<BridgeView>(() => {})
    },
    onState: () => {},
    onTimeout: () => { timeouts++ },
    setTimer: c.setTimer,
    clearTimer: c.clearTimer,
  })
  p.start()
  await c.advance(POLL_MAX_MS)
  assert.equal(calls, 1)
  assert.equal(timeouts, 1)
  assert.equal(c.pending(), 0)
  p.stop()
})

test('a failed request does not stop the poll', async () => {
  const s = setup([new Error('HTTP 500'), view({ state: 'active' })])
  s.p.start()
  await s.c.advance(POLL_MS * 2)
  assert.equal(s.log.at(-1), 'state:active')
})

test('stops when the feature is off: nothing to wait for', async () => {
  const s = setup([view({ capability: 'admin_off' })])
  s.p.start()
  await s.c.advance(POLL_MS * 5)
  assert.equal(s.calls(), 1)
})

test('start twice does not double the poll', async () => {
  const s = setup([view()])
  s.p.start()
  s.p.start()
  await s.c.advance(POLL_MS * 2)
  assert.equal(s.calls(), 3)
  s.p.stop()
})

test('the request in flight is aborted at the deadline and on stop()', async () => {
  const c = clock()
  const signals: AbortSignal[] = []
  const mk = () =>
    createBridgePoller({
      fetchState: (sig) => {
        signals.push(sig)
        return new Promise<BridgeView>(() => {})
      },
      onState: () => {},
      onTimeout: () => {},
      setTimer: c.setTimer,
      clearTimer: c.clearTimer,
    })
  const a = mk()
  a.start()
  await c.advance(POLL_MAX_MS)
  assert.equal(signals[0]!.aborted, true)
  const b = mk()
  b.start()
  await c.advance(0)
  assert.equal(signals[1]!.aborted, false)
  b.stop()
  assert.equal(signals[1]!.aborted, true)
})

test('an answer that arrives after stop() is ignored', async () => {
  const c = clock()
  let resolve!: (v: BridgeView) => void
  const seen: string[] = []
  const p = createBridgePoller({
    fetchState: () => new Promise<BridgeView>((r) => (resolve = r)),
    onState: (v) => seen.push(v.state),
    onTimeout: () => seen.push('timeout'),
    setTimer: c.setTimer,
    clearTimer: c.clearTimer,
  })
  p.start()
  p.stop()
  resolve(view({ state: 'active' }))
  await c.advance(POLL_MS)
  assert.deepEqual(seen, [])
  assert.equal(c.pending(), 0)
})
