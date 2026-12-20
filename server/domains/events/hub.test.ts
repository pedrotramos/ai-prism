// F5 (design-2-1 §4.10): the EventHub with a fake store and fake timers. No database, no wall clock: work is counted, never timed.
//
//   node --test server/domains/events/hub.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventHub, HubFullError } from './hub.ts'
import type { EventStore, EventSink } from './hub.ts'

type Row = { seq: number; kind: string; payload: Record<string, unknown>; at: string }

/** An in-memory store: per-user rows with 1-based seq, counting every call. */
function fakeStore() {
  const rows = new Map<string, Row[]>()
  const calls = { read: 0, heads: 0, headsEmails: [] as string[][] }
  let fail = false
  const store: EventStore = {
    async read(email, _token, after, limit) {
      calls.read++
      if (fail) throw new Error('db down')
      const all = rows.get(email) ?? []
      const events = all.filter((r) => r.seq > after).slice(0, limit)
      return { events, head: all.length ? all[all.length - 1].seq : 0, oldest: all.length ? all[0].seq : null }
    },
    async heads(emails) {
      calls.heads++
      calls.headsEmails.push([...emails])
      if (fail) throw new Error('db down')
      return new Map(emails.map((e) => [e, (rows.get(e) ?? []).at(-1)?.seq ?? 0]))
    },
  }
  const publish = (email: string, kind = 'schedule_run_finished', payload: Record<string, unknown> = { scheduleId: '1', runId: 'r', sessionId: null, status: 'succeeded' }) => {
    const list = rows.get(email) ?? []
    const seq = (list.at(-1)?.seq ?? 0) + 1
    list.push({ seq, kind, payload, at: '2026-01-01T00:00:00.000Z' })
    rows.set(email, list)
    return seq
  }
  const dropBefore = (email: string, seq: number) => rows.set(email, (rows.get(email) ?? []).filter((r) => r.seq >= seq))
  return { store, calls, publish, dropBefore, setFail: (v: boolean) => (fail = v), rows }
}

/** Manual timers: advance(ms) runs what is due, in order, and lets the promises settle. */
function fakeClock() {
  let now = 0
  let id = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const setTimer = ((fn: () => void, ms: number) => {
    timers.set(++id, { at: now + ms, fn })
    return id
  }) as unknown as typeof setTimeout
  const clearTimer = ((h: number) => void timers.delete(h)) as unknown as typeof clearTimeout
  const settle = () => new Promise<void>((r) => setImmediate(r))
  async function advance(ms: number) {
    const end = now + ms
    for (;;) {
      const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!next) break
      now = next[1].at
      timers.delete(next[0])
      next[1].fn()
      await settle()
    }
    now = end
    await settle()
  }
  return { setTimer, clearTimer, now: () => now, advance, pending: () => timers.size }
}

function sink() {
  const sent: Array<{ seq: number; ev: any }> = []
  const ctl: any[] = []
  let ended = false
  const s: EventSink = {
    send: (seq, ev) => void sent.push({ seq, ev }),
    control: (ev) => void ctl.push(ev),
    end: () => void (ended = true),
  }
  return { s, sent, ctl, ended: () => ended }
}

function make(o: Partial<ConstructorParameters<typeof EventHub>[0]> = {}) {
  const fs = fakeStore()
  const clock = fakeClock()
  const hub = new EventHub({ pollMs: 3000, maxLifeMs: 600_000, maxPerUser: 4, maxTotal: 2000, store: fs.store, setTimer: clock.setTimer, clearTimer: clock.clearTimer, random: () => 0.5, ...o })
  return { hub, fs, clock }
}

test('replay after the cursor, then ready{head}; a later publish reaches the subscriber on the next poll', async () => {
  const { hub, fs, clock } = make()
  fs.publish('a@x'); fs.publish('a@x'); fs.publish('a@x')
  const k = sink()
  const off = await hub.subscribe('a@x', 't', 1, k.s)
  assert.deepEqual(k.sent.map((x) => x.seq), [2, 3])
  assert.equal(k.sent[0].ev.type, 'schedule_run_finished')
  assert.equal(k.sent[0].ev.seq, 2)
  assert.deepEqual(k.ctl, [{ type: 'ready', v: 1, head: 3 }])
  fs.publish('a@x')
  await clock.advance(3000)
  assert.deepEqual(k.sent.map((x) => x.seq), [2, 3, 4])
  off()
})

test('gap: the oldest retained row is past the cursor + 1 -> resync gap, then ready at head, nothing replayed', async () => {
  const { hub, fs } = make()
  for (let i = 0; i < 6; i++) fs.publish('a@x')
  fs.dropBefore('a@x', 5)
  const k = sink()
  await hub.subscribe('a@x', 't', 2, k.s)
  assert.deepEqual(k.ctl.map((c) => c.type + (c.reason ? ':' + c.reason : '')), ['resync:gap', 'ready'])
  assert.equal(k.ctl[1].head, 6)
  assert.equal(k.sent.length, 0)
})

test('reset: a cursor beyond the head (restored database) -> resync reset', async () => {
  const { hub, fs } = make()
  fs.publish('a@x')
  const k = sink()
  await hub.subscribe('a@x', 't', 99, k.s)
  assert.deepEqual(k.ctl.map((c) => c.type + (c.reason ? ':' + c.reason : '')), ['resync:reset', 'ready'])
  assert.equal(k.ctl[1].head, 1)
})

test('a cursor of 0 on a fresh stream is no gap, even when old rows were swept', async () => {
  const { hub, fs } = make()
  for (let i = 0; i < 4; i++) fs.publish('a@x')
  fs.dropBefore('a@x', 3)
  const k = sink()
  await hub.subscribe('a@x', 't', 0, k.s)
  assert.deepEqual(k.ctl.map((c) => c.type), ['ready'])
  assert.deepEqual(k.sent.map((x) => x.seq), [3, 4])
})

test('the replay is capped at 200: past it the server sends resync gap', async () => {
  const { hub, fs } = make()
  for (let i = 0; i < 250; i++) fs.publish('a@x')
  const k = sink()
  await hub.subscribe('a@x', 't', 1, k.s)
  assert.equal(k.ctl[0].type, 'resync')
  assert.equal(k.ctl[0].reason, 'gap')
  assert.equal(k.ctl.at(-1).head, 250)
})

test('isolation: a user never receives another user\'s events', async () => {
  const { hub, fs, clock } = make()
  const a = sink(), b = sink()
  await hub.subscribe('a@x', 't', 0, a.s)
  await hub.subscribe('b@x', 't', 0, b.s)
  fs.publish('a@x')
  await clock.advance(3000)
  assert.equal(a.sent.length, 1)
  assert.equal(b.sent.length, 0)
})

test('maxPerUser: the 5th tab supersedes the oldest (bye superseded, ended); the others stay', async () => {
  const { hub } = make({ maxPerUser: 4 })
  const ks = [sink(), sink(), sink(), sink(), sink()]
  for (const k of ks) await hub.subscribe('a@x', 't', 0, k.s)
  assert.deepEqual(ks[0].ctl.at(-1), { type: 'bye', reason: 'superseded' })
  assert.equal(ks[0].ended(), true)
  for (const k of ks.slice(1)) assert.equal(k.ended(), false)
  assert.equal(hub.stats().subscribers, 4)
})

test('maxTotal: a subscribe past the cap rejects with HubFullError and registers nothing', async () => {
  const { hub } = make({ maxTotal: 2 })
  await hub.subscribe('a@x', 't', 0, sink().s)
  await hub.subscribe('b@x', 't', 0, sink().s)
  await assert.rejects(hub.subscribe('c@x', 't', 0, sink().s), HubFullError)
  assert.equal(hub.stats().subscribers, 2)
})

test('rotation: bye rotate and end at maxLifeMs with jitter (±20%), per subscriber', async () => {
  const lo = make({ maxLifeMs: 1000, random: () => 0 })
  const kl = sink()
  await lo.hub.subscribe('a@x', 't', 0, kl.s)
  await lo.clock.advance(799)
  assert.equal(kl.ended(), false)
  await lo.clock.advance(2)
  assert.deepEqual(kl.ctl.at(-1), { type: 'bye', reason: 'rotate' })
  assert.equal(kl.ended(), true)
  const hi = make({ maxLifeMs: 1000, random: () => 1 })
  const kh = sink()
  await hi.hub.subscribe('a@x', 't', 0, kh.s)
  await hi.clock.advance(1199)
  assert.equal(kh.ended(), false)
  await hi.clock.advance(2)
  assert.equal(kh.ended(), true)
})

test('0 store calls with 0 subscribers over 10 ticks; and no timer is armed at all', async () => {
  const { hub, fs, clock } = make()
  hub.start()
  await clock.advance(3000 * 10)
  assert.equal(fs.calls.heads + fs.calls.read, 0)
  assert.equal(clock.pending(), 0)
})

test('exactly 1 heads call per tick with N users, and it names all of them', async () => {
  const { hub, fs, clock } = make()
  for (let i = 0; i < 7; i++) await hub.subscribe(`u${i}@x`, 't', 0, sink().s)
  const before = fs.calls.heads
  await clock.advance(3000 * 10)
  assert.equal(fs.calls.heads - before, 10)
  assert.equal(new Set(fs.calls.headsEmails.at(-1)).size, 7)
})

test('reads only the users whose head moved', async () => {
  const { hub, fs, clock } = make()
  await hub.subscribe('a@x', 't', 0, sink().s)
  await hub.subscribe('b@x', 't', 0, sink().s)
  const r0 = fs.calls.read
  fs.publish('b@x')
  await clock.advance(3000)
  assert.equal(fs.calls.read - r0, 1)
})

test('unsubscribe of the last subscriber stops the poller (0 heads calls afterwards)', async () => {
  const { hub, fs, clock } = make()
  const off = await hub.subscribe('a@x', 't', 0, sink().s)
  off()
  const h = fs.calls.heads
  await clock.advance(30_000)
  assert.equal(fs.calls.heads, h)
  assert.equal(clock.pending(), 0)
})

test('notifyLocal: a poke delivers within the 100 ms coalescing window, before the next poll, once for many pokes', async () => {
  const { hub, fs, clock } = make()
  const k = sink()
  await hub.subscribe('a@x', 't', 0, k.s)
  fs.publish('a@x')
  hub.notifyLocal('a@x'); hub.notifyLocal('a@x'); hub.notifyLocal('a@x')
  const r0 = fs.calls.read
  await clock.advance(100)
  assert.equal(k.sent.length, 1)
  assert.equal(fs.calls.read - r0, 1)
  await clock.advance(3000)
  assert.equal(k.sent.length, 1, 'the poll after the poke does not deliver it twice')
})

test('notifyLocal for a user with no subscriber here is a no-op (no store call)', async () => {
  const { hub, fs, clock } = make()
  hub.notifyLocal('nobody@x')
  await clock.advance(1000)
  assert.equal(fs.calls.read + fs.calls.heads, 0)
})

test('a failing store on a tick is swallowed and retried on the next one; subscribers survive', async () => {
  const { hub, fs, clock } = make()
  const k = sink()
  await hub.subscribe('a@x', 't', 0, k.s)
  fs.setFail(true)
  fs.publish('a@x')
  await clock.advance(3000)
  assert.equal(k.ended(), false)
  fs.setFail(false)
  await clock.advance(3000)
  assert.equal(k.sent.length, 1)
})

test('a subscribe whose replay fails rejects (the route answers 503) and leaves nothing registered', async () => {
  const { hub, fs } = make()
  fs.setFail(true)
  await assert.rejects(hub.subscribe('a@x', 't', 0, sink().s), /db down/)
  assert.equal(hub.stats().subscribers, 0)
})

test('pollMs 0 = single-instance mode: no poller; notifyLocal still delivers', async () => {
  const { hub, fs, clock } = make({ pollMs: 0 })
  const k = sink()
  await hub.subscribe('a@x', 't', 0, k.s)
  fs.publish('a@x')
  await clock.advance(30_000)
  assert.equal(fs.calls.heads, 0)
  assert.equal(k.sent.length, 0)
  hub.notifyLocal('a@x')
  await clock.advance(100)
  assert.equal(k.sent.length, 1)
})

test('close(shutdown): every subscriber gets bye shutdown and is ended; the poller stops', async () => {
  const { hub, clock } = make()
  const a = sink(), b = sink()
  await hub.subscribe('a@x', 't', 0, a.s)
  await hub.subscribe('b@x', 't', 0, b.s)
  await hub.close('shutdown')
  for (const k of [a, b]) {
    assert.deepEqual(k.ctl.at(-1), { type: 'bye', reason: 'shutdown' })
    assert.equal(k.ended(), true)
  }
  assert.equal(clock.pending(), 0)
  assert.equal(hub.stats().subscribers, 0)
})

test('events carry ids and statuses only: the frame is {type, seq, at, ...payload}', async () => {
  const { hub, fs } = make()
  fs.publish('a@x', 'turn_finished', { runId: 'r1', sessionId: '9', status: 'succeeded' })
  const k = sink()
  await hub.subscribe('a@x', 't', 0, k.s)
  assert.deepEqual(k.sent[0].ev, { type: 'turn_finished', seq: 1, at: '2026-01-01T00:00:00.000Z', runId: 'r1', sessionId: '9', status: 'succeeded' })
})
