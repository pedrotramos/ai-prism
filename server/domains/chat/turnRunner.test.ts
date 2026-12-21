// runner-t2 (v2-scope, design-runner.md §4.1/§4.2/§5): the TurnRunner that detaches a turn from its HTTP request, without a database.
// The store is an in-memory fake with the same shape as server/db/turnRuns.ts, the clock is node:test's fake timers, and every "how much work"
// claim counts calls (never wall time, memory `feedback_perf_tests_count_work`). The routes and the real database are in turnRunner.routes.test.ts.
//
//   node --test server/domains/chat/turnRunner.test.ts
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { createTurnRunner, runnerEnabled, TURN_FLUSH_MS, TURN_MAX_MS_DEFAULT, type RunStore } from './turnRunner.ts'
import { SSE_PING_MS } from '../../sse.ts'
import { parseSseEvents } from '../../../shared/sse.ts'

type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any -- fakes and parsed frames are untyped JSON probed field by field
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const tick = () => new Promise((r) => setImmediate(r))
const settle = async (n = 6) => {
  for (let i = 0; i < n; i++) await tick()
}
const OWNER = 'a@test.invalid'

class FakeRes extends EventEmitter {
  headersSent = false
  writableEnded = false
  statusCode = 200
  chunks: string[] = []
  headers: Record<string, string> = {}
  setHeader(k: string, v: string) {
    this.headers[k] = v
  }
  flushHeaders() {
    this.headersSent = true
  }
  write(c: string) {
    this.chunks.push(c)
    return true
  }
  status(c: number) {
    this.statusCode = c
    return this
  }
  json(b: unknown) {
    this.chunks.push(JSON.stringify(b))
    this.writableEnded = true
    return this
  }
  end() {
    this.writableEnded = true
    return this
  }
  /** the parsed events with the `id:` of their own block */
  frames() {
    return parseSseEvents(this.chunks.join(''))
  }
}

function memStore() {
  let n = 0
  const runs = new Map<string, Loose>()
  const appends: Loose[] = []
  const fin: Loose[] = []
  const store = {
    appends,
    fin,
    runs,
    async createTurnRun(owner: string, _t: string, i: Loose) {
      for (const r of runs.values()) if (r.sessionId === String(i.sessionId) && r.status === 'running') return 'busy' as const
      const runId = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
      runs.set(runId, { owner, sessionId: String(i.sessionId), status: 'running', events: [] as Loose[], lastSeq: 0, cancel: false, instance: i.instanceId })
      return { runId }
    },
    async appendTurnEvents(_o: string, _t: string, runId: string, _inst: string, batch: Loose) {
      const r = runs.get(runId)
      appends.push({ runId, ...batch })
      if (!r || r.status !== 'running') return { cancelRequested: false, leaseHeld: false }
      batch.events.forEach((e: Loose, k: number) => r.events.push({ seq: batch.seqFrom + k, event: e }))
      r.lastSeq = batch.seqTo
      return { cancelRequested: r.cancel, leaseHeld: true }
    },
    async touchTurnRun(_o: string, _t: string, runId: string) {
      const r = runs.get(runId)
      return { cancelRequested: !!r?.cancel, leaseHeld: !!r && r.status === 'running' }
    },
    async finishTurnRun(_o: string, _t: string, runId: string, _inst: string, f: Loose) {
      const r = runs.get(runId)
      fin.push({ runId, ...f })
      if (!r || r.status !== 'running') return false
      r.status = f.status
      return true
    },
    async requestCancel(owner: string, _t: string, runId: string) {
      const r = runs.get(runId)
      if (!r || r.owner !== owner) return 'not_found' as const
      if (r.status !== 'running') return 'not_running' as const
      r.cancel = true
      return 'cancelling' as const
    },
    async readTurnEvents(owner: string, _t: string, runId: string, after: number) {
      const r = runs.get(runId)
      if (!r || r.owner !== owner) return null
      return { events: r.events.filter((e: Loose) => e.seq > after), status: r.status, lastSeq: r.lastSeq }
    },
    async recoverExpired() {
      return 0
    },
    async activeTurnForSession() {
      return null
    },
  }
  return store as typeof store & RunStore
}

const tokenFrame = (v: string) => `data: ${JSON.stringify({ type: 'token', value: v })}\n\n`
const frame = (e: Loose) => `data: ${JSON.stringify(e)}\n\n`
const begin = async (runner: ReturnType<typeof createTurnRunner>, real: FakeRes, over: Loose = {}) => {
  const res = runner.response(real as Loose)
  const run = await res.begin({ ownerEmail: OWNER, token: 'tok', sessionId: '7', route: 'chat', ...over })
  return { res, run }
}

test('TURN_RUNNER=0 turns the runner off; anything else (or nothing) leaves it on', () => {
  assert.equal(runnerEnabled({ TURN_RUNNER: '0' }), false)
  assert.equal(runnerEnabled({}), true)
  assert.equal(runnerEnabled({ TURN_RUNNER: '1' }), true)
  assert.equal(TURN_MAX_MS_DEFAULT, 600_000)
})

test('the first frame is {type:"run", runId, seq:1}, every frame carries id:, and the stream opens with retry:', async () => {
  const store = memStore()
  const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet })
  const real = new FakeRes()
  const { res, run } = await begin(runner, real)
  res.write(tokenFrame('a'))
  res.write(tokenFrame('b'))
  assert.match(real.chunks[0] as string, /^retry: \d+\n\n$/)
  const frames = real.frames()
  assert.deepEqual(frames.map((f) => f.id), [1, 2, 3])
  assert.deepEqual(frames[0]!.event, { type: 'run', runId: run.runId, seq: 1 })
  assert.deepEqual(frames.slice(1).map((f) => f.event.value), ['a', 'b'])
  await run.finish({ status: 'succeeded', errorCode: null, messageId: null })
})

test('a disconnect only detaches: the close handlers (the turn’s cancel) do not fire, the turn keeps writing, and the run is not finished', async () => {
  const store = memStore()
  const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet })
  const real = new FakeRes()
  const { res, run } = await begin(runner, real)
  let closed = 0
  res.on('close', () => closed++)
  res.write(tokenFrame('a'))
  const before = real.chunks.length
  real.emit('close') // the browser went away
  res.write(tokenFrame('b'))
  assert.equal(closed, 0, 'a client leaving is not a cancel')
  assert.equal(real.chunks.length, before, 'nothing more is written to a gone client')
  assert.equal(res.writableEnded, false)
  await run.finish({ status: 'succeeded', errorCode: null, messageId: '9' })
  const stored = store.runs.get(run.runId).events.map((e: Loose) => e.event)
  assert.deepEqual(stored.filter((e: Loose) => e.type === 'token').map((e: Loose) => e.value), ['a', 'b'], 'the events written after the disconnect are persisted')
  assert.equal(store.fin[0].status, 'succeeded')
  assert.equal(store.fin[0].messageId, '9')
})

test('flush batching counts work: 1,000 token events in one second make at most ceil(1000/250)+2 appends, in order, none lost', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  try {
    const store = memStore()
    const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet })
    const { res, run } = await begin(runner, new FakeRes())
    await settle()
    const base = store.appends.length
    for (let i = 0; i < 1000; i++) {
      res.write(tokenFrame(String(i)))
      mock.timers.tick(1)
      if (i % 50 === 0) await settle(2) // let a flush that is due land
    }
    mock.timers.tick(TURN_FLUSH_MS)
    await settle()
    await run.finish({ status: 'succeeded', errorCode: null, messageId: null })
    const flushes = store.appends.length - base
    assert.ok(flushes <= Math.ceil(1000 / TURN_FLUSH_MS) + 2, `${flushes} appends for 1,000 tokens`)
    const seqs = store.runs.get(run.runId).events.map((e: Loose) => e.seq)
    assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, k) => k + 1), 'contiguous, no gap, no repeat')
    assert.equal(store.runs.get(run.runId).events.filter((e: Loose) => e.event.type === 'token').length, 1000)
  } finally {
    mock.timers.reset()
  }
})

test('a non-token event (tool_call, blocks, usage, done…) flushes at once; a token waits for the window', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  try {
    const store = memStore()
    const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet })
    const { res, run } = await begin(runner, new FakeRes())
    await settle()
    const base = store.appends.length
    res.write(tokenFrame('a'))
    await settle()
    assert.equal(store.appends.length, base, 'a token alone waits for the window')
    res.write(frame({ type: 'tool_call', id: 't1', name: 'x', args: {} }))
    await settle()
    assert.equal(store.appends.length, base + 1, 'the tool call flushed the pending token with it')
    assert.ok(store.runs.get(run.runId).events.some((e: Loose) => e.event.type === 'tool_call'))
    await run.finish({ status: 'succeeded', errorCode: null, messageId: null })
  } finally {
    mock.timers.reset()
  }
})

test('a batch past 64 KB flushes without waiting for the window', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  try {
    const store = memStore()
    const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet })
    const { res, run } = await begin(runner, new FakeRes())
    await settle()
    const base = store.appends.length
    res.write(tokenFrame('x'.repeat(70_000)))
    await settle()
    assert.equal(store.appends.length, base + 1)
    await run.finish({ status: 'succeeded', errorCode: null, messageId: null })
  } finally {
    mock.timers.reset()
  }
})

test(': ping every 15 s on an idle stream, and no more once the client is gone', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  try {
    const store = memStore()
    const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet })
    const real = new FakeRes()
    const { run } = await begin(runner, real)
    const pings = () => real.chunks.filter((c) => c === ': ping\n\n').length
    mock.timers.tick(SSE_PING_MS - 1)
    assert.equal(pings(), 0)
    mock.timers.tick(1)
    assert.equal(pings(), 1)
    mock.timers.tick(SSE_PING_MS)
    assert.equal(pings(), 2)
    real.emit('close')
    mock.timers.tick(3 * SSE_PING_MS)
    assert.equal(pings(), 2)
    await run.finish({ status: 'succeeded', errorCode: null, messageId: null })
  } finally {
    mock.timers.reset()
  }
})

test('409 turn_busy: a second run on a chat that has a live one is refused with the code; 429 turn_limit past TURN_MAX_ACTIVE_PER_USER, per owner', async () => {
  const store = memStore()
  const runner = createTurnRunner({ store, instanceId: 'i1', maxActivePerUser: 2, log: quiet })
  const a = await begin(runner, new FakeRes(), { sessionId: '1' })
  await assert.rejects(begin(runner, new FakeRes(), { sessionId: '1' }), (e: Loose) => e.code === 'turn_busy')
  const b = await begin(runner, new FakeRes(), { sessionId: '2' })
  await assert.rejects(begin(runner, new FakeRes(), { sessionId: '3' }), (e: Loose) => e.code === 'turn_limit')
  const other = await begin(runner, new FakeRes(), { sessionId: '4', ownerEmail: 'b@test.invalid' })
  await a.run.finish({ status: 'succeeded', errorCode: null, messageId: null })
  const again = await begin(runner, new FakeRes(), { sessionId: '5' })
  for (const x of [b, other, again]) await x.run.finish({ status: 'succeeded', errorCode: null, messageId: null })
})

test('stop: cancel() fires the close handlers (the turn aborts) with keep-the-partial, asks the store, and the answer can still commit', async () => {
  const store = memStore()
  const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet })
  const { res, run } = await begin(runner, new FakeRes())
  let closed = 0
  res.on('close', () => closed++)
  assert.equal(await runner.cancel(OWNER, 'tok', run.runId), 'cancelling')
  assert.equal(closed, 1)
  assert.deepEqual(res.stopped, { reason: 'stop', keep: true })
  assert.equal(res.writableEnded, false, 'the response stays writable: the partial answer is committed and streamed')
  assert.equal(await runner.cancel('b@test.invalid', 'tok', run.runId), 'not_found', 'another owner never reaches the run')
  await run.finish({ status: 'cancelled', errorCode: null, messageId: '3' })
  assert.equal(store.fin[0].status, 'cancelled')
})

test('a stop asked on another process arrives on the next flush (cancelRequested) and stops this one the same way', async () => {
  const store = memStore()
  const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet })
  const { res, run } = await begin(runner, new FakeRes())
  let closed = 0
  res.on('close', () => closed++)
  store.runs.get(run.runId).cancel = true // another replica's POST /cancel
  res.write(frame({ type: 'tool_call', id: 't', name: 'x', args: {} })) // a flush
  await settle()
  assert.equal(closed, 1)
  assert.equal(res.stopped?.reason, 'stop')
  await run.finish({ status: 'cancelled', errorCode: null, messageId: null })
})

test('the lease is lost (recovered or deleted elsewhere): the turn is told to stop WITHOUT committing', async () => {
  const store = memStore()
  const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet })
  const { res, run } = await begin(runner, new FakeRes())
  let closed = 0
  res.on('close', () => closed++)
  store.runs.get(run.runId).status = 'interrupted'
  res.write(frame({ type: 'tool_call', id: 't', name: 'x', args: {} }))
  await settle()
  assert.equal(closed, 1)
  assert.deepEqual(res.stopped, { reason: 'lease_lost', keep: false })
  await run.finish({ status: 'failed', errorCode: 'lease_lost', messageId: null })
})

test('TURN_MAX_MS: a run past its ceiling is stopped with keep-the-partial and reason "timeout"', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  try {
    const store = memStore()
    const runner = createTurnRunner({ store, instanceId: 'i1', maxMs: 5000, log: quiet })
    const { res, run } = await begin(runner, new FakeRes())
    let closed = 0
    res.on('close', () => closed++)
    mock.timers.tick(4999)
    assert.equal(closed, 0)
    mock.timers.tick(1)
    assert.equal(closed, 1)
    assert.deepEqual(res.stopped, { reason: 'timeout', keep: true })
    await run.finish({ status: 'failed', errorCode: 'turn_timeout', messageId: null })
  } finally {
    mock.timers.reset()
  }
})

test('attach after a reload: replays seq > after from the run in memory, then the live events, in order with no gap or duplicate; a stranger gets not_found', async () => {
  const store = memStore()
  const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet })
  const { res, run } = await begin(runner, new FakeRes())
  for (const v of ['a', 'b', 'c']) res.write(tokenFrame(v))
  const got: Loose[] = []
  let ended: string | null = null
  const detach = await runner.attach(OWNER, 'tok', run.runId, 2, { send: (e: Loose) => got.push(e), end: (s: string) => (ended = s) })
  assert.equal(typeof detach, 'function')
  res.write(tokenFrame('d'))
  assert.deepEqual(got.map((e) => e.seq), [3, 4, 5], 'seq 1..2 were already seen; 3.. replayed, then the live one')
  assert.deepEqual(got.map((e) => e.event.value), ['b', 'c', 'd'])
  assert.equal(await runner.attach('b@test.invalid', 'tok', run.runId, 0, { send() {}, end() {} }), 'not_found')
  await run.finish({ status: 'succeeded', errorCode: null, messageId: null })
  assert.equal(ended, 'succeeded')
})

test('attach tells the subscriber where the replay ends: after the stored events, before the first live one', async () => {
  const store = memStore()
  const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet })
  const { res, run } = await begin(runner, new FakeRes())
  for (const v of ['a', 'b']) res.write(tokenFrame(v))
  const order: string[] = []
  await runner.attach(OWNER, 'tok', run.runId, 0, { send: (e: Loose) => order.push(e.event.type === 'token' ? e.event.value : e.event.type), end: () => order.push('end'), replayEnd: () => order.push('|') })
  res.write(tokenFrame('c'))
  await run.finish({ status: 'succeeded', errorCode: null, messageId: null })
  const at = (x: string) => order.indexOf(x)
  assert.ok(at('a') >= 0 && at('a') < at('b') && at('b') < at('|') && at('|') < at('c'), order.join(','))
  assert.equal(order.filter((x) => x === '|').length, 1)
})

test('cross-process attach: a run held by ANOTHER runner is replayed from the store and followed by polling until it ends', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  try {
    const store = memStore() // the shared "database"
    const a = createTurnRunner({ store, instanceId: 'A', log: quiet })
    const b = createTurnRunner({ store, instanceId: 'B', pollMs: 500, log: quiet })
    const { res, run } = await begin(a, new FakeRes())
    res.write(frame({ type: 'tool_call', id: 't', name: 'x', args: {} })) // flushed
    await settle()
    const got: Loose[] = []
    let ended: string | null = null
    await b.attach(OWNER, 'tok', run.runId, 0, { send: (e: Loose) => got.push(e), end: (s: string) => (ended = s) })
    await settle()
    assert.deepEqual(got.map((e) => e.seq), [1, 2])
    res.write(frame({ type: 'blocks', blocks: [] }))
    await settle()
    mock.timers.tick(500)
    await settle()
    assert.deepEqual(got.map((e) => e.seq), [1, 2, 3])
    await run.finish({ status: 'succeeded', errorCode: null, messageId: null })
    mock.timers.tick(500)
    await settle()
    assert.equal(ended, 'succeeded')
    assert.deepEqual(got.map((e) => e.seq), [1, 2, 3])
  } finally {
    mock.timers.reset()
  }
})

test('a flush that fails because the token expired logs the code token_expired (Q4) and the turn keeps streaming live; the batch is retried', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  try {
    const store = memStore()
    const realAppend = store.appendTurnEvents.bind(store) as (...a: Loose[]) => Promise<Loose>
    let fail = true
    store.appendTurnEvents = (async (...a: Loose[]) => {
      if (fail) throw Object.assign(new Error('invalid access token: expired'), { code: '28P01' })
      return realAppend(...a)
    }) as Loose
    const warned: Array<[string, Loose]> = []
    const runner = createTurnRunner({ store, instanceId: 'i1', log: { ...quiet, warn: (m: string, f: Loose) => warned.push([m, f]) } })
    const real = new FakeRes()
    const { res, run } = await begin(runner, real)
    res.write(frame({ type: 'tool_call', id: 't', name: 'x', args: {} }))
    await settle()
    assert.ok(warned.some(([, f]) => f?.code === 'token_expired'), JSON.stringify(warned))
    assert.ok(real.frames().some((f) => f.event.type === 'tool_call'), 'the client still got it live')
    fail = false
    mock.timers.tick(TURN_FLUSH_MS)
    await settle()
    assert.ok(store.runs.get(run.runId).events.some((e: Loose) => e.event.type === 'tool_call'), 'retried and stored')
    await run.finish({ status: 'succeeded', errorCode: null, messageId: null })
  } finally {
    mock.timers.reset()
  }
})

test('drain (SIGTERM): every live run is stopped with keep-the-partial and finished, bounded by the deadline', async () => {
  const store = memStore()
  const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet })
  const x = await begin(runner, new FakeRes(), { sessionId: '1' })
  const y = await begin(runner, new FakeRes(), { sessionId: '2' })
  let closed = 0
  for (const r of [x.res, y.res]) r.on('close', () => closed++)
  const done = runner.drain(50)
  assert.equal(closed, 2)
  assert.deepEqual(x.res.stopped, { reason: 'shutdown', keep: true })
  await x.run.finish({ status: 'cancelled', errorCode: null, messageId: null })
  await y.run.finish({ status: 'cancelled', errorCode: null, messageId: null })
  await done
  assert.equal(runner.activeCount(OWNER), 0)
})

test('a pre-stream refusal (400/403/409 before the run) goes straight to the real response, and no run exists', async () => {
  const store = memStore()
  const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet })
  const real = new FakeRes()
  const res = runner.response(real as Loose)
  res.status(409).json({ error: 'turn_in_flight' })
  assert.equal(real.statusCode, 409)
  assert.equal(store.runs.size, 0)
  assert.equal(res.headersSent, real.headersSent)
})

test('concurrent starts cannot exceed the per-user active-run cap', async () => {
  const store = memStore()
  let callers = 0
  let release!: () => void
  const barrier = new Promise<void>((resolve) => (release = resolve))
  store.countActiveTurnRuns = async () => {
    callers++
    if (callers === 2) release()
    await barrier
    return 0 // both database reads observe no active runs before either insert
  }
  const runner = createTurnRunner({ store, instanceId: 'i1', maxActivePerUser: 1, log: quiet })
  const results = await Promise.allSettled([
    begin(runner, new FakeRes(), { sessionId: '101' }),
    begin(runner, new FakeRes(), { sessionId: '102' }),
  ])
  const admitted = results.filter((r) => r.status === 'fulfilled')
  const refused = results.filter((r) => r.status === 'rejected')
  try {
    assert.equal(admitted.length, 1, 'two simultaneous requests for different chats must still respect a limit of one')
    assert.equal(refused.length, 1)
    if (refused[0]?.status === 'rejected') assert.equal(refused[0].reason?.code, 'turn_limit')
  } finally {
    for (const r of admitted) if (r.status === 'fulfilled') await r.value.run.finish({ status: 'succeeded', errorCode: null, messageId: null })
  }
})

// ---- RS-5: the drain deadline must never abandon a run ---------------------------------------------------------------

test('drain deadline: a run whose engine ignores the stop still ends cancelled and durable, with the partial saved and a structured warning', async () => {
  const store = memStore()
  const warns: Loose[] = []
  const saved: Loose[] = []
  const runner = createTurnRunner({
    store,
    instanceId: 'i1',
    log: { info() {}, warn: (msg: string, f?: Loose) => warns.push({ msg, ...f }) },
    salvage: async (run: Loose) => {
      saved.push({ runId: run.runId, partial: run.events.filter((e: Loose) => e.type === 'token').map((e: Loose) => e.value).join('') })
      return 99
    },
  } as Loose)
  const x = await begin(runner, new FakeRes(), { sessionId: '1', lang: 'en' })
  x.res.write(`data: ${JSON.stringify({ type: 'token', value: 'partial text' })}\n\n`)
  await runner.drain(40) // nothing ever calls run.finish: the engine ignores the stop
  assert.equal(runner.activeCount(OWNER), 0, 'the run left the registry')
  const f = store.fin.find((r: Loose) => r.runId === x.run.runId)
  assert.deepEqual({ status: f?.status, errorCode: f?.errorCode, messageId: f?.messageId }, { status: 'cancelled', errorCode: 'shutdown_deadline', messageId: 99 })
  assert.deepEqual(saved.map((s) => s.partial), ['partial text'])
  assert.ok(warns.some((w) => w.msg === 'turn: drain deadline reached' && w.remaining === 1), 'a structured warning carries the count')
})

test('drain deadline: a store that hangs cannot hold the drain past deadline + the final-commit grace', async () => {
  const store = memStore()
  store.finishTurnRun = () => new Promise(() => {}) as Loose
  const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet, finalCommitMs: 60 } as Loose)
  await begin(runner, new FakeRes(), { sessionId: '1' })
  const t0 = Date.now()
  await runner.drain(40)
  assert.ok(Date.now() - t0 < 1000, `drain returned in ${Date.now() - t0} ms`)
})

// ---- RS-5 r2: one drain, `done` before the final commit, a hung store cannot leave a run registered -------------------------------------

const frames = (real: Loose): Loose[] =>
  (real.chunks as string[] | undefined)?.join('').split('\n\n').filter((f) => f.includes('data: ')).map((f) => JSON.parse(f.slice(f.indexOf('data: ') + 6))) ?? []

test('drain is idempotent: a second call awaits the first one, so each run is salvaged and finished once', async () => {
  const store = memStore()
  let salvaged = 0
  const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet, finalCommitMs: 500, salvage: async () => (++salvaged, 7) } as Loose)
  await begin(runner, new FakeRes(), { sessionId: '1' })
  const first = runner.drain(30)
  const second = runner.drain(30)
  assert.equal(first, second, 'the second call returns the first one\'s promise')
  await Promise.all([first, second])
  assert.equal(salvaged, 1)
  assert.equal(store.fin.filter((f: Loose) => f.status === 'cancelled').length, 1)
  await runner.drain(30) // a later call after the drain ended starts a new (empty) one
})

test('drain deadline: the client gets a `done` frame BEFORE the final commit returns, and the stream ends', async () => {
  const store = memStore()
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const runner = createTurnRunner({ store, instanceId: 'i1', log: quiet, finalCommitMs: 2000, salvage: async () => (await gate, 5) } as Loose)
  const real = new FakeRes()
  const x = await begin(runner, real, { sessionId: '1' })
  x.res.write(`data: ${JSON.stringify({ type: 'token', value: 'hi' })}\n\n`)
  const drained = runner.drain(30)
  await new Promise((r) => setTimeout(r, 120)) // past the deadline: the salvage is parked on `gate`
  assert.ok(frames(real).some((f) => f.type === 'done'), 'done reached the client while the commit is still pending')
  release()
  await drained
  assert.ok(real.writableEnded, 'the stream ended')
  assert.equal(frames(real).filter((f) => f.type === 'done').length, 1, 'one done')
})

test('drain deadline: a client that already left is recorded as gone, not written to', async () => {
  const store = memStore()
  const infos: Loose[] = []
  const runner = createTurnRunner({
    store,
    instanceId: 'i1',
    log: { info: (msg: string, f?: Loose) => infos.push({ msg, ...f }), warn() {}, error() {} },
    finalCommitMs: 500,
    salvage: async () => 3,
  } as Loose)
  const real = new FakeRes()
  const x = await begin(runner, real, { sessionId: '1' })
  real.emit('close') // the browser went away; the turn goes on
  await runner.drain(30)
  const gone = infos.find((i) => i.msg === 'turn: ended at the shutdown deadline')
  assert.ok(gone, 'an info line per forced run')
  assert.deepEqual({ run_id: gone.run_id, client_gone: gone.client_gone }, { run_id: x.run.runId, client_gone: true })
})

test('drain deadline: a store that hangs leaves no run registered; the abandoned run is logged with its id', async () => {
  const store = memStore()
  store.finishTurnRun = () => new Promise(() => {}) as Loose
  const warns: Loose[] = []
  const runner = createTurnRunner({ store, instanceId: 'i1', log: { info() {}, warn: (msg: string, f?: Loose) => warns.push({ msg, ...f }) }, finalCommitMs: 60 } as Loose)
  const x = await begin(runner, new FakeRes(), { sessionId: '1' })
  await runner.drain(40)
  assert.equal(runner.activeCount(OWNER), 0, 'a hung final store commit leaves no active run')
  const ab = warns.find((w) => w.msg === 'turn: run abandoned at shutdown')
  assert.equal(ab?.run_id, x.run.runId)
})
