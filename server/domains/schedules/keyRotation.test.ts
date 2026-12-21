// The key ring rotates itself (sched-g-t1, design-schedules-jobs.md §15.15.4, r4: the DATABASE is the fence): the advisory-lock leader creates k1, creates
// k(N+1) when the newest key is older than 90 days, and retires kN in this order: (1) CLOSE THE FENCE (retired_at: no seal can use kN any more), (2) look
// for carriers, expiring the rest to grant_expired 97 days after the successor, (3) delete the UC secret only when no carrier remains.
// This file drives the logic with an in-memory store and a fake UC API; the SQL, the lock and the RLS are proven on a real Postgres in
// server/db/scheduleTokenKeys.rls.test.ts.
//   node --test server/domains/schedules/keyRotation.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { createFakeUcSecrets } from '../../../tests/helpers/ucSecretsFake.mjs'
import { createFakeSecretScopes } from '../../../tests/helpers/secretScopesFake.mjs'
import { ROTATE_AFTER_MS, RETIRE_AFTER_MS, RETIRE_MIN_SUCCESSOR_AGE_MS, createKeyRotation } from './keyRotation.ts'
import { sealUnderFence } from '../../db/scheduleGrants.ts'
import { createKeyRingProvider } from '../../tokenKeyStore.ts'
import { createScopeKeyStore, createUcKeyStore, parseScopeRef, ucRef } from '../../keyStores.ts'
import type { KeyBackend } from '../../keyStores.ts'
import type { KeyRotationStore, KeyRotationTx } from './keyRotation.ts'

const MIN = 60_000
const DAY = 24 * 60 * MIN
const T0 = new Date('2027-01-01T00:00:00Z')
const name = (id: string) => `schedules_token_key_${id}`
const SCOPE = 'aiprism-ai-prism-schedule-keys'
const UCLOC = 'cat.sch'
function clock(start = T0) {
  let t = start.getTime()
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) }
}

// an in-memory KeyRotationStore: metadata, owners, and which owner's active grant carries which key
function memoryStore(o: { exclusive?: boolean; stuck?: boolean; carriersThrow?: boolean; busy?: boolean; recordGate?: (id: string, where: { backend: KeyBackend; ref: string }) => Promise<void> } = {}) {
  const events: string[] = []
  const meta = new Map<string, { createdAt: Date; retiredAt: Date | null; backend: KeyBackend; storeRef: string | null }>()
  const carrying = new Map<string, Set<string>>() // key id -> owners
  const expired: { owner: string; keyId: string }[] = []
  let held = false
  const tx: KeyRotationTx = {
    keys: async () => [...meta.entries()].map(([id, m]) => ({ id, createdAt: m.createdAt, retiredAt: m.retiredAt, backend: m.backend, storeRef: m.storeRef })),
    recordCreated: async (id, at, where) => {
      if (o.recordGate) await o.recordGate(id, where)
      if (!meta.has(id)) {
        meta.set(id, { createdAt: at, retiredAt: null, backend: where.backend, storeRef: where.ref })
        events.push(`record:${id}`)
      }
      const m = meta.get(id)!
      return { backend: m.backend, ref: m.storeRef ?? where.ref }
    },
    setRef: async (id, ref) => {
      const m = meta.get(id)
      if (m && m.storeRef === null) m.storeRef = ref
    },
    closeFence: async (id, at) => {
      if (o.busy) return 'busy'
      const m = meta.get(id)!
      if (!m.retiredAt) {
        m.retiredAt = at
        events.push(`fence:${id}`)
      }
      return 'closed'
    },
    ownersCarrying: async (id) => {
      events.push(`carriers:${id}`)
      if (o.carriersThrow) throw new Error('the carriers function is not available')
      return [...(carrying.get(id) ?? [])]
    },
    expireGrants: async (owners, id) => {
      for (const ow of owners) {
        if (!o.stuck) carrying.get(id)?.delete(ow)
        expired.push({ owner: ow, keyId: id })
      }
      return owners.length
    }
  }
  const store: KeyRotationStore = {
    async lead(fn) {
      if (o.exclusive !== false) {
        if (held) return null
        held = true
      }
      try {
        return await fn(tx)
      } finally {
        held = false
      }
    }
  }
  const isLive = (id: string) => meta.has(id) && meta.get(id)!.retiredAt === null
  return { store, meta, carrying, expired, tx, events, isLive }
}
const lines: string[] = []
const log = { info: (m: string) => lines.push(`info ${m}`), warn: (m: string) => lines.push(`warn ${m}`) }
type SetupOpts = { exclusive?: boolean; random?: () => Buffer; stuck?: boolean; carriersThrow?: boolean; busy?: boolean; backend?: KeyBackend; recordGate?: (id: string, where: { backend: KeyBackend; ref: string }) => Promise<void> }
const setup = (o: SetupOpts = {}) => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now })
  const scopes = createFakeSecretScopes({ now: c.now })
  const mem = memoryStore({ exclusive: o.exclusive, stuck: o.stuck, carriersThrow: o.carriersThrow, busy: o.busy, recordGate: o.recordGate })
  const remove = fake.api.remove.bind(fake.api)
  fake.api.remove = async (cat: string, sch: string, n: string) => {
    mem.events.push(`remove:${n.replace('schedules_token_key_', '')}`)
    return remove(cat, sch, n)
  }
  const stores = { uc: createUcKeyStore(fake.api), secret_scope: createScopeKeyStore(scopes.api, { principal: () => scopes.principal }) }
  const configured = o.backend === 'secret_scope' ? { backend: 'secret_scope' as const, location: SCOPE } : { backend: 'uc' as const, location: UCLOC }
  const invalidated: number[] = []
  const mk = (over: Partial<Parameters<typeof createKeyRotation>[0]> = {}) =>
    createKeyRotation({ stores, configured, ucLocation: UCLOC, store: mem.store, now: c.now, randomKey: o.random, log, onChange: () => void invalidated.push(1), ...over })
  const rot = mk()
  /** the ring provider a replica would run: the rows of the in-memory table are what aip_token_key_refs would return */
  const provider = (over: { configured?: { backend: KeyBackend; location: string } } = {}) =>
    createKeyRingProvider({
      stores,
      configured: over.configured ?? configured,
      ucLocation: UCLOC,
      refs: async () => [...mem.meta].map(([id, m]) => ({ id, backend: m.backend, ref: m.storeRef, live: m.retiredAt === null })),
      now: c.now,
      log
    })
  return { c, fake, scopes, stores, mem, rot, mk, provider, invalidated, configured }
}

test('an empty schema: the leader creates k1 (32 random bytes, base64, a comment, expire_time = created + 180 d) and records it', async () => {
  const { fake, mem, rot, invalidated } = setup()
  const r = await rot.tick()
  assert.deepEqual([r.leader, r.created, r.retired, r.error], [true, 'k1', [], null])
  const s = fake.store.get(name('k1'))!
  assert.equal(Buffer.from(s.value, 'base64').length, 32)
  assert.match(s.comment ?? '', /^AI Prism: schedule token key, created and rotated by the app; do not edit$/)
  assert.equal(s.expireTime!.getTime(), T0.getTime() + 180 * DAY)
  assert.deepEqual([...mem.meta.keys()], ['k1'])
  assert.equal(mem.meta.get('k1')!.createdAt.getTime(), T0.getTime())
  assert.equal(invalidated.length, 1, 'the provider cache is told')
  const again = await rot.tick()
  assert.deepEqual([again.created, again.retired], [null, []], 'nothing to do the second time')
})

test('two replicas race on k1: one secret, one metadata row, no error on either side (the lock, and a 409 when the lock is not enough)', async () => {
  for (const exclusive of [true, false]) {
    const c = clock()
    const fake = createFakeUcSecrets({ now: c.now })
    const mem = memoryStore({ exclusive })
    const mk = () => createKeyRotation({ stores: { uc: createUcKeyStore(fake.api) }, configured: { backend: 'uc', location: UCLOC }, ucLocation: UCLOC, store: mem.store, now: c.now, log })
    const [a, b] = await Promise.all([mk().tick(), mk().tick()])
    assert.deepEqual([...fake.store.keys()], [name('k1')], `exclusive=${exclusive}`)
    assert.deepEqual([...mem.meta.keys()], ['k1'])
    assert.equal(a.error, null)
    assert.equal(b.error, null)
    assert.equal([a, b].filter((r) => r.created === 'k1').length >= 1, true)
    if (exclusive) assert.equal([a, b].filter((r) => r.leader).length >= 1, true)
  }
})

test('a follower (not the leader) does nothing and calls nothing', async () => {
  const { fake, mem, rot } = setup()
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const leading = mem.store.lead(async () => gate) // somebody else is leader
  const r = await rot.tick()
  assert.equal(r.leader, false)
  assert.equal(fake.calls.length, 0)
  release()
  await leading
})

test('the primary younger than 90 days is not rotated; at 90 days k2 is created, recorded and the provider told; k1 is kept', async () => {
  const { c, fake, mem, rot, invalidated } = setup()
  await rot.tick()
  c.advance(ROTATE_AFTER_MS - MIN)
  assert.equal((await rot.tick()).created, null)
  c.advance(MIN)
  const r = await rot.tick()
  assert.equal(ROTATE_AFTER_MS, 90 * DAY)
  assert.equal(r.created, 'k2')
  assert.deepEqual([...fake.store.keys()].sort(), [name('k1'), name('k2')])
  assert.deepEqual([...mem.meta.keys()].sort(), ['k1', 'k2'])
  assert.deepEqual(r.retired, [], 'k1 stays: its successor is brand new')
  assert.equal(invalidated.length, 2)
})

test('retire: k1 goes when no row carries it and its successor has been around long enough; it never goes sooner', async () => {
  const { c, fake, mem, rot } = setup()
  await rot.tick()
  c.advance(ROTATE_AFTER_MS)
  await rot.tick() // k2 created
  c.advance(10 * MIN)
  assert.deepEqual((await rot.tick()).fenced, [], 'k2 is 10 minutes old: the fence stays open (an optimisation: replicas converge first; safety does not depend on it)')
  c.advance(30 * MIN)
  const r = await rot.tick()
  assert.deepEqual([r.fenced, r.retired], [['k1'], ['k1']])
  assert.deepEqual(mem.events.filter((e) => !e.startsWith('record:')), ['fence:k1', 'carriers:k1', 'remove:k1'], 'the order is the contract: CLOSE THE FENCE, look for carriers, only then delete')
  assert.deepEqual([...fake.store.keys()], [name('k2')])
  assert.ok(mem.meta.get('k1')!.retiredAt)
  assert.equal(mem.meta.get('k2')!.retiredAt, null)
  assert.deepEqual((await rot.tick()).retired, [], 'idempotent')
})

test('retire waits while a row still carries the key, then at 97 days after the successor marks those rows grant_expired and deletes it', async () => {
  const { c, fake, mem, rot } = setup()
  await rot.tick()
  mem.carrying.set('k1', new Set(['ana@test.invalid', 'bob@test.invalid']))
  c.advance(ROTATE_AFTER_MS)
  await rot.tick() // k2 created at day 90
  c.advance(RETIRE_AFTER_MS - MIN)
  const early = await rot.tick()
  // (k2 is 97 days old at the end of this window, so the 90-day rotation has already created k3: that is the real timeline, k1@0 k2@90 k3@180+)
  assert.deepEqual([early.retired, early.expiredGrants, fake.store.has(name('k1')), fake.store.has(name('k2'))], [[], 0, true, true])
  assert.equal(RETIRE_AFTER_MS, 97 * DAY)
  c.advance(MIN)
  const r = await rot.tick()
  assert.deepEqual(r.retired, ['k1'])
  assert.equal(r.expiredGrants, 2)
  assert.deepEqual(mem.expired.map((e) => e.owner).sort(), ['ana@test.invalid', 'bob@test.invalid'])
  assert.ok(mem.expired.every((e) => e.keyId === 'k1'))
  assert.deepEqual([fake.store.has(name('k1')), fake.store.has(name('k2'))], [false, true])
})

test('a row that moved to k2 before the deadline is not touched: only the owners that still carry k1 are expired', async () => {
  const { c, mem, rot } = setup()
  await rot.tick()
  mem.carrying.set('k1', new Set(['ana@test.invalid', 'bob@test.invalid']))
  c.advance(ROTATE_AFTER_MS)
  await rot.tick()
  mem.carrying.get('k1')!.delete('ana@test.invalid') // ana's next mint re-encrypted her row under k2
  c.advance(RETIRE_AFTER_MS)
  const r = await rot.tick()
  assert.equal(r.expiredGrants, 1)
  assert.deepEqual(mem.expired, [{ owner: 'bob@test.invalid', keyId: 'k1' }])
})

test('a key is never deleted before its successor exists: the lone key, a failed create and the newest key are all kept', async () => {
  const { c, fake, mem, rot } = setup()
  await rot.tick()
  c.advance(400 * DAY) // very old, nothing carries it
  fake.failOn('create', 'uc_unavailable', 1)
  const failed = await rot.tick() // wants k2, cannot create it
  assert.equal(failed.error, 'uc_unavailable')
  assert.equal(fake.count('remove'), 0, 'no successor: no delete')
  assert.deepEqual([...fake.store.keys()], [name('k1')])
  assert.equal(mem.meta.get('k1')!.retiredAt, null)
  const ok = await rot.tick() // creates k2; k2 is new, so k1 still stays
  assert.equal(ok.created, 'k2')
  assert.equal(fake.count('remove'), 0)
  c.advance(31 * MIN)
  await rot.tick()
  const order = fake.calls.filter((x) => x.op === 'create' || x.op === 'remove').map((x) => `${x.op}:${x.name}`)
  assert.ok(order.indexOf(`create:${name('k2')}`) < order.indexOf(`remove:${name('k1')}`), order.join(' '))
  assert.equal(fake.names('remove').includes(name('k2')), false, 'the newest key is never deleted')
})

test('a delete that fails leaves the fence CLOSED and the next tick retries the delete without closing it again', async () => {
  const { c, fake, mem, rot } = setup()
  await rot.tick()
  c.advance(ROTATE_AFTER_MS)
  await rot.tick()
  c.advance(31 * MIN)
  fake.failOn('remove', 'uc_unavailable', 1)
  const bad = await rot.tick()
  assert.equal(bad.error, 'uc_unavailable')
  assert.ok(mem.meta.get('k1')!.retiredAt, 'the fence closed before the delete was tried')
  assert.deepEqual((await rot.tick()).retired, ['k1'])
  assert.deepEqual(mem.events.filter((e) => !e.startsWith('record:')), ['fence:k1', 'carriers:k1', 'remove:k1', 'carriers:k1', 'remove:k1'])
})

test('rotateNow creates the next key whatever the age of the primary, through the same path', async () => {
  const { c, fake, rot, invalidated } = setup()
  await rot.tick()
  c.advance(DAY)
  const r = await rot.rotateNow()
  assert.equal(r.created, 'k2')
  assert.deepEqual([...fake.store.keys()].sort(), [name('k1'), name('k2')])
  assert.equal(invalidated.length, 2)
  const noRotate = await rot.tick()
  assert.equal(noRotate.created, null)
})

test('a key that exists in UC but not in the metadata (a leader that died between the two) is recorded, not duplicated', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: name('k3'), value: randomBytes(32).toString('base64'), createdAt: new Date(T0.getTime() - 10 * DAY) }] })
  const mem = memoryStore()
  const rot = createKeyRotation({ stores: { uc: createUcKeyStore(fake.api) }, configured: { backend: 'uc', location: UCLOC }, ucLocation: UCLOC, store: mem.store, now: c.now, log })
  const r = await rot.tick()
  assert.equal(r.created, null)
  assert.equal(mem.meta.get('k3')!.createdAt.getTime(), T0.getTime() - 10 * DAY)
})

test('the id space is bounded: at k999 a rotation stops with a code instead of minting k1000', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: name('k999'), value: randomBytes(32).toString('base64'), createdAt: new Date(T0.getTime() - 200 * DAY) }] })
  const rot = createKeyRotation({ stores: { uc: createUcKeyStore(fake.api) }, configured: { backend: 'uc', location: UCLOC }, ucLocation: UCLOC, store: memoryStore().store, now: c.now, log })
  const r = await rot.tick()
  assert.equal(r.error, 'key_ring_exhausted')
  assert.equal(fake.count('create'), 0)
})

test('a UC failure is a result code, never a throw, and a forbidden app is told apart', async () => {
  for (const [op, code] of [['list', 'uc_unavailable'], ['list', 'uc_forbidden'], ['create', 'uc_forbidden']] as const) {
    const { fake, rot } = setup()
    fake.failOn(op, code)
    const r = await rot.tick()
    assert.equal(r.error, code, `${op} ${code}`)
    assert.equal(r.leader, true)
  }
})

test('no key bytes reach the logs, the result or an error: capture around create, rotate, retire and failures', async () => {
  const known = randomBytes(32)
  const seen: string[] = []
  const orig: Record<string, unknown> = {}
  for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    orig[m] = console[m]
    console[m] = (...a: unknown[]) => void seen.push(a.map(String).join(' '))
  }
  const ow = process.stdout.write
  process.stdout.write = ((s: unknown) => (seen.push(String(s)), true)) as typeof process.stdout.write
  lines.length = 0
  const results: unknown[] = []
  try {
    const { c, fake, rot } = setup({ random: () => Buffer.from(known) })
    results.push(await rot.tick())
    c.advance(ROTATE_AFTER_MS)
    results.push(await rot.tick())
    c.advance(31 * MIN)
    fake.failOn('remove', 'uc_unavailable', 1)
    results.push(await rot.tick(), await rot.tick(), await rot.rotateNow())
  } finally {
    process.stdout.write = ow
    for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) (console as unknown as Record<string, unknown>)[m] = orig[m]
  }
  const all = [...seen, ...lines, JSON.stringify(results)].join('\n')
  for (const s of [known.toString('base64'), known.toString('hex'), known.toString('base64url')]) assert.equal(all.includes(s), false)
  assert.ok(lines.length > 0, 'it does log, with codes and ids')
})

test('start() runs a tick at once and then on the interval; stop() ends it; neither keeps the process alive', async () => {
  const { fake, rot } = setup()
  const t = rot.start(5)
  await new Promise((r) => setTimeout(r, 40))
  rot.stop()
  assert.ok(fake.count('list') >= 2, 'ticked more than once')
  const n = fake.count('list')
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(fake.count('list'), n, 'stopped')
  assert.equal(t, undefined)
})

// ---- QA r2 blocker 1: a key is never deleted while any grant row may still carry it --------------------------------------------------------------------------------

test('r2/1 if the carriers cannot be determined nothing is deleted (fail closed): a result code, no remove (the fence is already closed, which only protects)', async () => {
  const { c, fake, mem, rot } = setup({ carriersThrow: true })
  await rot.tick()
  c.advance(ROTATE_AFTER_MS)
  await rot.tick()
  c.advance(RETIRE_AFTER_MS + DAY) // even long past the 97-day deadline
  const r = await rot.tick()
  assert.equal(r.error, 'rotation_failed')
  assert.deepEqual(r.retired, [])
  assert.equal(fake.names('remove').includes(name('k1')), false)
  assert.ok(mem.meta.get('k1')!.retiredAt)
})

test('r2/1 after expiring the carriers the key is checked AGAIN: a grant that still carries it (a write that raced the expiry) blocks the delete', async () => {
  const { c, fake, mem, rot } = setup({ stuck: true })
  await rot.tick()
  mem.carrying.set('k1', new Set(['ana@test.invalid']))
  c.advance(ROTATE_AFTER_MS)
  await rot.tick()
  c.advance(RETIRE_AFTER_MS)
  const r = await rot.tick()
  assert.equal(r.expiredGrants, 1, 'it tried')
  assert.deepEqual(r.retired, [])
  assert.equal(fake.names('remove').includes(name('k1')), false, 'still carried: kept')
  assert.equal(r.error, 'key_still_carried')
})

// ---- r4: the database fence ---------------------------------------------------------------------------------------------------------------------------------------

test('r4 retire with carriers: the fence closes at once (no new carrier can appear), the UC key stays until the carriers drain, and a drained key is then deleted without waiting for 97 days', async () => {
  const { c, fake, mem, rot } = setup()
  await rot.tick()
  mem.carrying.set('k1', new Set(['ana@test.invalid']))
  c.advance(ROTATE_AFTER_MS)
  await rot.tick()
  c.advance(RETIRE_MIN_SUCCESSOR_AGE_MS + MIN)
  const first = await rot.tick()
  assert.deepEqual([first.fenced, first.retired], [['k1'], []])
  assert.equal(mem.isLive('k1'), false, 'a seal with k1 now fails at the database')
  assert.equal(fake.store.has(name('k1')), true, 'still there: ana carries it and needs it to decrypt')
  mem.carrying.get('k1')!.delete('ana@test.invalid') // her next mint re-sealed the row under k2
  const second = await rot.tick()
  assert.deepEqual([second.fenced, second.retired], [[], ['k1']])
})

test('r4 a fence that cannot be closed (a seal holds the key row: busy) deletes nothing, looks at nothing and reports a code', async () => {
  const { c, fake, mem, rot } = setup({ busy: true })
  await rot.tick()
  c.advance(ROTATE_AFTER_MS)
  await rot.tick()
  c.advance(RETIRE_AFTER_MS + DAY)
  const r = await rot.tick()
  assert.equal(r.error, 'retire_busy')
  assert.deepEqual([r.fenced, r.retired], [[], []])
  assert.equal(fake.names('remove').length, 0)
  assert.equal(mem.events.some((e) => e.startsWith('carriers')), false)
  assert.equal(mem.isLive('k1'), true)
})

test('r4 a chain k1, k2, k3: both older keys are fenced once their successors are live and old enough; the newest never is', async () => {
  const { c, fake, mem, rot } = setup()
  await rot.tick()
  c.advance(ROTATE_AFTER_MS)
  await rot.tick() // k2
  c.advance(ROTATE_AFTER_MS)
  await rot.tick() // k3
  c.advance(RETIRE_MIN_SUCCESSOR_AGE_MS + MIN)
  await rot.tick()
  assert.deepEqual(mem.events.filter((e) => e.startsWith('fence:')), ['fence:k1', 'fence:k2'], 'k1 when k3 was created (k2 was old), k2 once k3 was old enough')
  assert.deepEqual([...fake.store.keys()], [name('k3')])
  assert.equal(mem.isLive('k3'), true, 'the newest key is never fenced')
})

// the three QA repros (r3 future create_time; r4 timestamp crossing the skew window; r4 idle replica with no timestamp) as REGRESSIONS: a replica holds a ring whose
// primary is k1, the leader fences and deletes k1, and the late write must end up under k2 whatever the timestamps say: the fence rejects k1 and the writer reloads.
async function lateWrite(timestamp: 'future' | 'plausible-later' | 'absent') {
  const { c, fake, mem, rot, provider: mkProvider } = setup()
  await rot.tick()
  const provider = mkProvider()
  const cached = await provider.ring() // the replica reads: k1 is the primary
  assert.equal(cached.primaryId, 'k1')
  c.advance(ROTATE_AFTER_MS)
  assert.equal((await rot.tick()).created, 'k2')
  const list = fake.api.list.bind(fake.api)
  const at = (offset: number | null) => (offset === null ? null : new Date(c.now().getTime() + offset))
  fake.api.list = async (catalog: string, schema: string) =>
    (await list(catalog, schema)).map((e) => (e.name === name('k2') ? { ...e, createdAt: timestamp === 'future' ? at(60 * MIN) : timestamp === 'plausible-later' ? at(RETIRE_MIN_SUCCESSOR_AGE_MS) : at(null) } : e))
  c.advance(RETIRE_MIN_SUCCESSOR_AGE_MS + 1)
  const retired = await rot.tick()
  assert.deepEqual(retired.retired, ['k1'])
  assert.equal(fake.store.has(name('k1')), false)
  // the replica's write, in flight with the ring it read before: k1 is fenced, so it reloads and seals under k2
  const sealed = await sealUnderFence(cached, 'late@test.invalid', 'c'.repeat(64), 'refresh-token', { fence: async (id) => mem.isLive(id), reload: () => provider.ring({ fresh: true }) })
  return { sealedKeyId: sealed.keyId, cachedPrimary: cached.primaryId }
}
for (const timestamp of ['future', 'plausible-later', 'absent'] as const) {
  test(`r4 regression (QA r3/r4 repro, create_time ${timestamp}): the cached k1 ring is fenced out at write time and the grant is sealed under k2`, async () => {
    assert.deepEqual(await lateWrite(timestamp), { sealedKeyId: 'k2', cachedPrimary: 'k1' })
  })
}

test('r4 regression: a write whose reload still returns a fenced key writes nothing (key_unavailable)', async () => {
  const { c, mem, rot, provider: mkProvider } = setup()
  await rot.tick()
  const provider = mkProvider()
  const cached = await provider.ring()
  c.advance(ROTATE_AFTER_MS)
  await rot.tick()
  c.advance(RETIRE_MIN_SUCCESSOR_AGE_MS + 1)
  await rot.tick()
  const stuck = cached // a reload that hands back the same stale ring (UC read lagging)
  await assert.rejects(sealUnderFence(cached, 'late@test.invalid', 'c'.repeat(64), 'refresh-token', { fence: async (id) => mem.isLive(id), reload: async () => stuck }), { code: 'key_unavailable' })
})

// ---- sched-k-secret-scope (design §15.20.4, §15.20.5): the rotation runs in the CONFIGURED backend --------------------------------------------------------------------
const nameOf = (ref: string) => ref.slice(ref.lastIndexOf('/') + 1)
const rawKey = () => randomBytes(32)
const seedScopeKey = async (s: ReturnType<typeof setup>, id: string, nonce: string, record = true) => {
  await s.stores.secret_scope.prepare(SCOPE)
  const k = await s.stores.secret_scope.create(SCOPE, id, rawKey().toString('base64'), { comment: 'c', expireTime: new Date(), nonce })
  if (record) await s.mem.tx.recordCreated(id, s.c.now(), { backend: 'secret_scope', ref: k.ref })
  return k.ref
}
const seedUcKey = async (s: ReturnType<typeof setup>, id: string, o: { record?: boolean; ref?: string | null } = {}) => {
  await s.fake.api.create('cat', 'sch', name(id), rawKey().toString('base64'), { comment: 'c', expireTime: new Date() })
  if (o.record !== false) await s.mem.tx.recordCreated(id, s.c.now(), { backend: 'uc', ref: o.ref === undefined ? ucRef(UCLOC, id) : (o.ref as string) })
}

test('K2 scope backend: the FIRST tick self-creates the scope as the app SP, writes k1 under a unique name as 32 raw bytes, and records backend + ref', async () => {
  const s = setup({ backend: 'secret_scope' })
  const r = await s.rot.tick()
  assert.deepEqual([r.leader, r.created, r.error], [true, 'k1', null])
  assert.deepEqual(s.scopes.scopes.get(SCOPE)!.acls, [{ principal: s.scopes.principal, permission: 'MANAGE' }], 'MANAGE went to the app SP (no initial_manage_principal)')
  const names = s.scopes.keysOf(SCOPE)
  assert.equal(names.length, 1)
  assert.deepEqual([parseScopeRef(`${SCOPE}/${names[0]}`)?.id, Buffer.from(s.scopes.valueOf(SCOPE, names[0]!)!, 'base64').length], ['k1', 32])
  const m = s.mem.meta.get('k1')!
  assert.deepEqual([m.backend, m.storeRef], ['secret_scope', `${SCOPE}/${names[0]}`])
  assert.equal(s.fake.calls.length, 0, 'the UC API was never touched')
  const again = await s.rot.tick()
  assert.deepEqual([again.created, again.retired, again.error], [null, [], null])
  assert.deepEqual(s.scopes.keysOf(SCOPE), names, 'no second key, nothing overwritten')
  assert.equal(s.scopes.count('put'), 1)
})

test('K2 two leaders race on k1 and one is stuck in its put (a lost lock): ONE live name remains and the live value is never overwritten', async () => {
  const s = setup({ backend: 'secret_scope', exclusive: false })
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  let puts = 0
  s.scopes.gate('put', async () => {
    if (puts++ === 0) await gate // leader A's put is in flight
  })
  const a = s.rot.tick()
  await new Promise((r) => setTimeout(r, 25))
  const b = await s.mk().tick() // leader B runs a whole tick meanwhile
  assert.equal(b.created, 'k1')
  const live = s.mem.meta.get('k1')!.storeRef!
  const liveValue = s.scopes.valueOf(SCOPE, nameOf(live))
  release()
  const ra = await a
  assert.equal(ra.created, null, 'A lost: its record did not win')
  assert.deepEqual(s.scopes.keysOf(SCOPE), [nameOf(live)], 'what A wrote under its own name was deleted; the live key is the only one left')
  assert.equal(s.scopes.valueOf(SCOPE, nameOf(live)), liveValue, 'the live value was never overwritten')
  assert.equal(s.mem.meta.get('k1')!.storeRef, live)
})

test('K2 a leader that wrote its key and lost the lock BEFORE recording it: the next leader adopts that name, and the stale leader’s late record keeps it (it is the winner)', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  let recs = 0
  const s = setup({
    backend: 'secret_scope',
    exclusive: false,
    recordGate: async () => {
      if (recs++ === 0) await gate
    }
  })
  const a = s.rot.tick() // writes its key, then blocks before it records
  await new Promise((r) => setTimeout(r, 25))
  assert.equal(s.scopes.keysOf(SCOPE).length, 1)
  const b = await s.mk().tick() // sees the unrecorded name and adopts it
  assert.equal(b.error, null)
  const adopted = s.mem.meta.get('k1')!.storeRef!
  assert.equal(nameOf(adopted), s.scopes.keysOf(SCOPE)[0])
  release()
  await a
  assert.deepEqual(s.scopes.keysOf(SCOPE), [nameOf(adopted)], 'the stale leader did not delete the key the row now names')
  assert.equal(s.mem.meta.get('k1')!.storeRef, adopted)
})

test('K2 orphans in the configured scope: with no row for the id exactly ONE is adopted and the rest deleted; with a row they are deleted; a foreign key is never touched', async () => {
  const s = setup({ backend: 'secret_scope' })
  await s.stores.secret_scope.prepare(SCOPE)
  await seedScopeKey(s, 'k1', 'bbbbbbbbbbbb', false)
  await seedScopeKey(s, 'k1', 'aaaaaaaaaaaa', false)
  await s.scopes.api.put(SCOPE, 'somebody-elses-key', Buffer.alloc(32, 5))
  const r = await s.rot.tick()
  assert.equal(r.error, null)
  assert.equal(s.mem.meta.get('k1')!.storeRef, `${SCOPE}/schedules_token_key_k1_aaaaaaaaaaaa`, 'the lowest name is adopted')
  assert.deepEqual(s.scopes.keysOf(SCOPE), ['schedules_token_key_k1_aaaaaaaaaaaa', 'somebody-elses-key'])
  // a row exists now: a new orphan for the same id is deleted, the live key is untouched
  const liveValue = s.scopes.valueOf(SCOPE, 'schedules_token_key_k1_aaaaaaaaaaaa')
  await seedScopeKey(s, 'k1', 'cccccccccccc', false)
  await s.rot.tick()
  assert.deepEqual(s.scopes.keysOf(SCOPE), ['schedules_token_key_k1_aaaaaaaaaaaa', 'somebody-elses-key'])
  assert.equal(s.scopes.valueOf(SCOPE, 'schedules_token_key_k1_aaaaaaaaaaaa'), liveValue)
  assert.equal(s.scopes.valueOf(SCOPE, 'somebody-elses-key'), Buffer.alloc(32, 5).toString('base64'))
})

test('K2 a squatted scope is key_store_exposed: nothing is created, nothing is written, no ACL is touched; once the scope is clean the next tick creates the key', async () => {
  const s = setup({ backend: 'secret_scope' })
  s.scopes.squat(SCOPE)
  const r = await s.rot.tick()
  assert.deepEqual([r.leader, r.created, r.error], [true, null, 'key_store_exposed'])
  assert.equal(s.scopes.count('put'), 0)
  assert.equal(s.mem.meta.size, 0)
  assert.equal(s.scopes.ops().some((o) => /Acl/.test(o) && o !== 'listAcls'), false)
  assert.equal(s.scopes.scopes.get(SCOPE)!.acls[0]!.principal, 'someone-else', 'the squatter’s ACL is untouched')
  s.scopes.scopes.set(SCOPE, { acls: [{ principal: s.scopes.principal, permission: 'MANAGE' }], keys: new Map() }) // an admin fixed it
  assert.equal((await s.rot.tick()).created, 'k1')
})

test('K2 an EXTRA ACL entry on the scope is key_store_exposed too: no new key (not even a forced rotation), the old key stays, and the app never removes the entry', async () => {
  const s = setup({ backend: 'secret_scope' })
  await s.rot.tick()
  const before = s.scopes.keysOf(SCOPE)
  s.scopes.addAcl(SCOPE, 'users', 'READ')
  const r = await s.rot.rotateNow()
  assert.deepEqual([r.created, r.error], [null, 'key_store_exposed'])
  assert.deepEqual(s.scopes.keysOf(SCOPE), before)
  assert.equal(s.scopes.scopes.get(SCOPE)!.acls.length, 2)
  s.c.advance(ROTATE_AFTER_MS + DAY)
  assert.equal((await s.rot.tick()).error, 'key_store_exposed', 'a due rotation waits as well')
  s.scopes.scopes.get(SCOPE)!.acls.pop()
  assert.equal((await s.rot.tick()).created, 'k2')
})

test('K2 the scope listing failing (or the ACL read) creates nothing and deletes nothing, with a fixed code', async () => {
  const s = setup({ backend: 'secret_scope' })
  await s.rot.tick()
  s.c.advance(ROTATE_AFTER_MS + DAY)
  s.scopes.failOn('list', 'scope_unavailable', 1)
  const r1 = await s.rot.tick()
  assert.deepEqual([r1.created, r1.error], [null, 'scope_unavailable'])
  s.scopes.failOn('listAcls', 'scope_unavailable', 1)
  const r2 = await s.rot.tick()
  assert.deepEqual([r2.created, r2.error], [null, 'scope_unavailable'])
  assert.equal(s.scopes.count('remove'), 0)
  assert.equal((await s.rot.tick()).created, 'k2')
})

test('K2 switch uc -> scope drains fully: a FORCED rotation into the scope, the old fence closes after 30 min, carriers keep the old key until they move, then it is deleted from UC', async () => {
  const s = setup()
  await s.rot.tick() // k1 in UC
  s.mem.carrying.set('k1', new Set(['ana@test.invalid']))
  s.c.advance(DAY)
  const toScope = s.mk({ configured: { backend: 'secret_scope', location: SCOPE } })
  const first = await toScope.tick()
  assert.equal(first.created, 'k2', 'the newest live key is in the wrong backend: rotate NOW, no 90-day wait')
  assert.deepEqual([s.mem.meta.get('k2')!.backend, parseScopeRef(s.mem.meta.get('k2')!.storeRef!)?.location], ['secret_scope', SCOPE])
  assert.equal(s.fake.store.has(name('k1')), true)
  assert.equal(s.mem.isLive('k1'), true, 'the fence of the old key stays open for now')
  assert.equal((await toScope.tick()).created, null, 'no thrash: one forced rotation, not one per tick')
  s.c.advance(RETIRE_MIN_SUCCESSOR_AGE_MS + MIN)
  const second = await toScope.tick()
  assert.deepEqual([second.fenced, second.retired], [['k1'], []])
  assert.equal(s.mem.isLive('k1'), false)
  assert.equal(s.fake.store.has(name('k1')), true, 'ana still carries it')
  s.mem.carrying.get('k1')!.delete('ana@test.invalid') // her next mint re-sealed her row under k2
  const third = await toScope.tick()
  assert.deepEqual(third.retired, ['k1'])
  assert.equal(s.fake.store.has(name('k1')), false)
  assert.equal(s.scopes.keysOf(SCOPE).length, 1, 'only k2 remains')
  assert.deepEqual(s.mem.events.filter((e) => /^(fence|carriers|remove):k1$/.test(e)).slice(0, 3), ['fence:k1', 'carriers:k1', 'carriers:k1'], 'fence first, carriers second')
  assert.equal(s.mem.events.lastIndexOf('remove:k1') > s.mem.events.lastIndexOf('fence:k1'), true)
})

test('K2 switch scope -> uc drains fully, and the EMPTIED scope is deleted (a scope with a foreign key is not)', async () => {
  for (const foreign of [false, true]) {
    const s = setup({ backend: 'secret_scope' })
    await s.rot.tick() // k1 in the scope
    if (foreign) await s.scopes.api.put(SCOPE, 'somebody-elses-key', Buffer.alloc(32, 1))
    s.c.advance(DAY)
    const toUc = s.mk({ configured: { backend: 'uc', location: UCLOC } })
    assert.equal((await toUc.tick()).created, 'k2')
    assert.deepEqual([s.mem.meta.get('k2')!.backend, s.mem.meta.get('k2')!.storeRef], ['uc', ucRef(UCLOC, 'k2')])
    s.c.advance(RETIRE_MIN_SUCCESSOR_AGE_MS + MIN)
    const r = await toUc.tick()
    assert.deepEqual([r.fenced, r.retired], [['k1'], ['k1']])
    assert.equal(s.scopes.keysOf(SCOPE).includes(nameOf(s.mem.meta.get('k1')!.storeRef!)), false)
    assert.equal(s.scopes.count('deleteScope'), foreign ? 0 : 1, `foreign=${foreign}`)
    assert.equal(s.scopes.scopes.has(SCOPE), foreign)
    assert.equal(s.fake.store.has(name('k2')), true)
  }
})

test('K2 a different LOCATION in the same backend (another UC schema, another scope name) is a mismatch too', async () => {
  const s = setup()
  await s.rot.tick()
  s.c.advance(DAY)
  const other = s.mk({ configured: { backend: 'uc', location: 'cat.other' } })
  assert.equal((await other.tick()).created, 'k2')
  assert.equal(s.mem.meta.get('k2')!.storeRef, ucRef('cat.other', 'k2'))
})

test('K2 key ids stay global and monotonic across backends: the next id is max(row ids, listed ids) + 1', async () => {
  const s = setup()
  await seedScopeKey(s, 'k5', 'dddddddddddd')
  const r = await s.rot.tick() // configured uc, the newest live key is in the scope: forced
  assert.equal(r.created, 'k6')
  assert.deepEqual([...s.mem.meta.keys()].sort(), ['k5', 'k6'])
  const s2 = setup()
  await seedUcKey(s2, 'k7', { record: false }) // an unrecorded key higher than any row: adopted, not reused
  await s2.mem.tx.recordCreated('k2', s2.c.now(), { backend: 'uc', ref: ucRef(UCLOC, 'k2') })
  await s2.rot.tick()
  assert.equal(s2.mem.meta.has('k7'), true)
  s2.c.advance(ROTATE_AFTER_MS + DAY)
  assert.equal((await s2.rot.tick()).created, 'k8')
})

test('K2 an unreadable OLD location costs only its keys: the rotation into the configured backend still happens, and the failure is a code', async () => {
  const s = setup()
  await s.rot.tick() // k1 in UC
  s.c.advance(DAY)
  s.fake.failOn('list', 'uc_forbidden', 10)
  const r = await s.mk({ configured: { backend: 'secret_scope', location: SCOPE } }).tick()
  assert.equal(r.created, 'k2')
  assert.equal(r.error, 'uc_forbidden')
  assert.equal(s.fake.store.has(name('k1')), true, 'the old key was not touched')
  assert.equal(s.mem.isLive('k1'), true)
})

test('K2 rotateNow works in the scope backend, and a row from before 0057 (no ref) gets its derived ref backfilled by the leader', async () => {
  const s = setup()
  await seedUcKey(s, 'k1', { ref: null })
  assert.equal(s.mem.meta.get('k1')!.storeRef, null)
  const r = await s.rot.tick()
  assert.equal(r.error, null)
  assert.equal(s.mem.meta.get('k1')!.storeRef, ucRef(UCLOC, 'k1'))
  const t = setup({ backend: 'secret_scope' })
  await t.rot.tick()
  t.c.advance(DAY)
  const now = await t.rot.rotateNow()
  assert.equal(now.created, 'k2')
  assert.equal(parseScopeRef(t.mem.meta.get('k2')!.storeRef!)?.id, 'k2')
})

test('K2 no key bytes, value or response body in the logs, stdio, results or errors: both clients, racing leaders, exposure and failures', async () => {
  const known = rawKey()
  const secrets = [known.toString('base64'), known.toString('hex'), known.toString('base64url')]
  const seen: string[] = []
  const orig: Record<string, unknown> = {}
  for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    orig[m] = console[m]
    console[m] = (...a: unknown[]) => void seen.push(a.map(String).join(' '))
  }
  const ow = process.stdout.write
  process.stdout.write = ((x: unknown) => (seen.push(String(x)), true)) as typeof process.stdout.write
  lines.length = 0
  const results: unknown[] = []
  try {
    for (const backend of ['uc', 'secret_scope'] as const) {
      const s = setup({ backend, random: () => Buffer.from(known), exclusive: false })
      results.push(await s.rot.tick(), await s.mk().tick())
      s.c.advance(ROTATE_AFTER_MS)
      results.push(await s.rot.tick())
      s.c.advance(RETIRE_MIN_SUCCESSOR_AGE_MS + MIN)
      s.scopes.failOn('remove', 'scope_unavailable', 1)
      s.fake.failOn('remove', 'uc_unavailable', 1)
      results.push(await s.rot.tick(), await s.rot.tick(), await s.rot.rotateNow())
      if (backend === 'secret_scope') {
        s.scopes.addAcl(SCOPE, 'users', 'READ')
        results.push(await s.rot.rotateNow())
      }
    }
    const sq = setup({ backend: 'secret_scope', random: () => Buffer.from(known) })
    sq.scopes.squat(SCOPE)
    results.push(await sq.rot.tick())
  } finally {
    process.stdout.write = ow
    for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) (console as unknown as Record<string, unknown>)[m] = orig[m]
  }
  const all = [...seen, ...lines, JSON.stringify(results)].join('\n')
  for (const x of secrets) assert.equal(all.includes(x), false)
  assert.ok(lines.length > 0, 'it does log, with codes and ids')
})
