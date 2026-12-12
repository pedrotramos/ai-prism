// versioning-v4 (QA round 1, B2 and B3): the store the chat cards read the artifact's head from. A delayed /state response must never overwrite a newer
// artifact_version, a fresh read never joins an older one in flight, and the legacy-copy marker passes through.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHeadStore } from './artifactHeadStore.ts'
import type { HeadState } from './artifactHeadStore.ts'

const st = (versionNo: number, revision: number, extra: Partial<HeadState> = {}): HeadState => ({ phase: 'idle', phaseUntil: null, versionNo, revision, draft: false, ...extra })
const latch = <T>() => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)))
  return { promise, resolve, reject }
}
const tick = () => new Promise((r) => setImmediate(r))

test('a delayed /state response does not overwrite a newer artifact_version', async () => {
  const first = latch<HeadState>()
  let calls = 0
  const store = createHeadStore({ read: () => (++calls === 1 ? first.promise : Promise.resolve(st(2, 2))) })
  const seen: number[] = []
  store.subscribe('deck', '9', (s) => seen.push(s.versionNo))
  const initial = store.load('deck', '9') // the old read, in flight
  await tick()
  await store.noteVersion('deck', '9', 2) // the event: a fresh read, which must not join the old one
  assert.equal(calls, 2)
  first.resolve(st(1, 1)) // the old response lands last
  await initial
  assert.equal(store.peek('deck', '9')?.versionNo, 2)
  assert.deepEqual(seen, [2])
})

test('a fresh read never joins an older read in flight', async () => {
  const gate = latch<HeadState>()
  let calls = 0
  const store = createHeadStore({ read: () => (++calls === 1 ? gate.promise : Promise.resolve(st(3, 3))) })
  void store.load('deck', '1')
  await tick()
  const fresh = await store.refresh('deck', '1')
  assert.equal(calls, 2)
  assert.equal(fresh?.versionNo, 3)
  gate.resolve(st(1, 1))
  await tick()
  assert.equal(store.peek('deck', '1')?.versionNo, 3)
})

test('load joins a read in flight and serves the cache inside the TTL', async () => {
  let calls = 0
  let t = 1000
  const store = createHeadStore({ read: async () => (calls++, st(1, 1)), now: () => t, ttlMs: 30_000 })
  await Promise.all([store.load('deck', '1'), store.load('deck', '1')])
  assert.equal(calls, 1)
  await store.load('deck', '1')
  assert.equal(calls, 1)
  t += 31_000
  await store.load('deck', '1')
  assert.equal(calls, 2)
})

test('a failed read keeps what the store already knows', async () => {
  let n = 0
  const store = createHeadStore({
    read: async () => {
      if (++n === 2) throw new Error('offline')
      return st(4, 4)
    },
  })
  await store.refresh('deck', '1')
  assert.equal((await store.refresh('deck', '1'))?.versionNo, 4)
  assert.equal(store.peek('deck', '1')?.versionNo, 4)
})

test('the legacy-copy marker (supersededBy) passes through to the subscribers', async () => {
  const store = createHeadStore({ read: async () => st(1, 1, { supersededBy: '10' }) })
  let got: unknown
  store.subscribe('deck', '9', (s) => (got = s.supersededBy))
  await store.load('deck', '9')
  assert.equal(got, '10')
})

test('artifacts are independent', async () => {
  const store = createHeadStore({ read: async (_k, id) => st(id === 'a' ? 1 : 7, 1) })
  await store.load('deck', 'a')
  await store.load('deck', 'b')
  assert.equal(store.peek('deck', 'a')?.versionNo, 1)
  assert.equal(store.peek('deck', 'b')?.versionNo, 7)
})
