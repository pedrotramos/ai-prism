// The key ring rotates itself (sched-g-t1, design-schedules-jobs.md §15.15.4): the advisory-lock leader creates k1, creates k(N+1) when the primary is
// older than 90 days, and retires kN when no row carries it or 97 days after its successor, marking the rows that still carry it grant_expired.
// This file drives the logic with an in-memory store and a fake UC API; the SQL, the lock and the RLS are proven on a real Postgres in
// server/db/scheduleTokenKeys.rls.test.ts.
//   node --test server/scheduler/keyRotation.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { createFakeUcSecrets } from '../../tests/helpers/ucSecretsFake.mjs'
import { ROTATE_AFTER_MS, RETIRE_AFTER_MS, RETIRE_MIN_SUCCESSOR_AGE_MS, createKeyRotation } from './keyRotation.ts'
import { sealRefreshToken } from '../db/scheduleGrants.ts'
import { createUcTokenKeyProvider } from '../tokenKeyStore.ts'
import type { KeyRotationStore, KeyRotationTx } from './keyRotation.ts'

const MIN = 60_000
const DAY = 24 * 60 * MIN
const T0 = new Date('2027-01-01T00:00:00Z')
const name = (id: string) => `schedules_token_key_${id}`
function clock(start = T0) {
  let t = start.getTime()
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) }
}

// an in-memory KeyRotationStore: metadata, owners, and which owner's active grant carries which key
function memoryStore(o: { exclusive?: boolean; stuck?: boolean; carriersThrow?: boolean } = {}) {
  const meta = new Map<string, { createdAt: Date; retiredAt: Date | null }>()
  const carrying = new Map<string, Set<string>>() // key id -> owners
  const expired: { owner: string; keyId: string }[] = []
  let held = false
  const tx: KeyRotationTx = {
    keys: async () => [...meta.entries()].map(([id, m]) => ({ id, createdAt: m.createdAt, retiredAt: m.retiredAt })),
    recordCreated: async (id, at) => void (meta.has(id) || meta.set(id, { createdAt: at, retiredAt: null })),
    recordRetired: async (id, at) => void (meta.get(id)!.retiredAt = at),
    ownersCarrying: async (id) => {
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
  return { store, meta, carrying, expired, tx }
}
const lines: string[] = []
const log = { info: (m: string) => lines.push(`info ${m}`), warn: (m: string) => lines.push(`warn ${m}`) }
const setup = (o: { exclusive?: boolean; random?: () => Buffer; stuck?: boolean; carriersThrow?: boolean } = {}) => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now })
  const mem = memoryStore({ exclusive: o.exclusive, stuck: o.stuck, carriersThrow: o.carriersThrow })
  const invalidated: number[] = []
  const rot = createKeyRotation({ api: fake.api, store: mem.store, catalog: 'cat', schema: 'sch', now: c.now, randomKey: o.random, log, onChange: () => void invalidated.push(1) })
  return { c, fake, mem, rot, invalidated }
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
    const mk = () => createKeyRotation({ api: fake.api, store: mem.store, catalog: 'cat', schema: 'sch', now: c.now, log })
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
  assert.deepEqual((await rot.tick()).retired, [], 'k2 is 10 minutes old: a replica may still encrypt with k1')
  c.advance(30 * MIN)
  const r = await rot.tick()
  assert.deepEqual(r.retired, ['k1'])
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

test('a delete that fails leaves the metadata alone and the next tick retries it', async () => {
  const { c, fake, mem, rot } = setup()
  await rot.tick()
  c.advance(ROTATE_AFTER_MS)
  await rot.tick()
  c.advance(31 * MIN)
  fake.failOn('remove', 'uc_unavailable', 1)
  const bad = await rot.tick()
  assert.equal(bad.error, 'uc_unavailable')
  assert.equal(mem.meta.get('k1')!.retiredAt, null)
  assert.deepEqual((await rot.tick()).retired, ['k1'])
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
  const rot = createKeyRotation({ api: fake.api, store: mem.store, catalog: 'cat', schema: 'sch', now: c.now, log })
  const r = await rot.tick()
  assert.equal(r.created, null)
  assert.equal(mem.meta.get('k3')!.createdAt.getTime(), T0.getTime() - 10 * DAY)
})

test('the id space is bounded: at k999 a rotation stops with a code instead of minting k1000', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: name('k999'), value: randomBytes(32).toString('base64'), createdAt: new Date(T0.getTime() - 200 * DAY) }] })
  const rot = createKeyRotation({ api: fake.api, store: memoryStore().store, catalog: 'cat', schema: 'sch', now: c.now, log })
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

test('r2/1 if the carriers cannot be determined nothing is deleted (fail closed): a result code, no remove, metadata untouched', async () => {
  const { c, fake, mem, rot } = setup({ carriersThrow: true })
  await rot.tick()
  c.advance(ROTATE_AFTER_MS)
  await rot.tick()
  c.advance(RETIRE_AFTER_MS + DAY) // even long past the 97-day deadline
  const r = await rot.tick()
  assert.equal(r.error, 'rotation_failed')
  assert.deepEqual(r.retired, [])
  assert.equal(fake.names('remove').includes(name('k1')), false)
  assert.equal(mem.meta.get('k1')!.retiredAt, null)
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

test('r3 repro: a future create_time keeps the old primary after the retirement gate and can seal with the deleted key', async () => {
  const { c, fake, mem, rot } = setup()
  await rot.tick()
  const provider = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now })
  assert.equal((await provider.ring()).primaryId, 'k1')

  c.advance(ROTATE_AFTER_MS)
  assert.equal((await rot.tick()).created, 'k2')
  const list = fake.api.list.bind(fake.api)
  fake.api.list = async (catalog, schema) => (await list(catalog, schema)).map((entry) =>
    entry.name === name('k2') ? { ...entry, createdAt: new Date(c.now().getTime() + 60 * MIN) } : entry
  )

  assert.equal((await provider.ring()).primaryId, 'k1')
  c.advance(RETIRE_MIN_SUCCESSOR_AGE_MS + 1)
  const cached = await provider.ring()
  assert.equal(cached.primaryId, 'k2', 'after first-seen plus 15 minutes, a future timestamp must fall back to first-seen')

  const retired = await rot.tick()
  assert.deepEqual(retired.retired, ['k1'])
  const sealed = sealRefreshToken(cached, 'late@test.invalid', 'c'.repeat(64), 'refresh-token')
  assert.equal(sealed.keyId, 'k2')
  assert.equal(fake.store.has(name('k1')), false)
  assert.equal(mem.carrying.has('k1'), false)
})

// ---- r3: the retire gate against what a replica can still hold ---------------------------------------------------------------------------------------------------

test('r3 invariant: the retire gate outlasts the provider cache plus the adoption delay, so a replica that reads at least every 10 minutes holds the successor as primary before the key goes', async () => {
  const { ADOPT_DELAY_MS, KEY_CACHE_TTL_MS } = await import('../tokenKeyStore.ts')
  assert.ok(RETIRE_MIN_SUCCESSOR_AGE_MS >= ADOPT_DELAY_MS + KEY_CACHE_TTL_MS, `${RETIRE_MIN_SUCCESSOR_AGE_MS} >= ${ADOPT_DELAY_MS + KEY_CACHE_TTL_MS}`)
})

test('r3 sweep: whatever the phase of a replica’s refreshes (a create_time that is future, absent or true), its cached primary at the moment k1 is deleted is not k1', async () => {
  for (const flavour of ['future', 'absent', 'true'] as const) {
    for (const phaseMin of [0, 1, 4, 7, 9.9]) {
      const { c, fake, rot } = setup()
      await rot.tick()
      const provider = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now })
      await provider.ring()
      c.advance(ROTATE_AFTER_MS)
      await rot.tick() // k2 created at T_c
      const tc = c.now().getTime()
      const list = fake.api.list.bind(fake.api)
      fake.api.list = async (catalog, schema) =>
        (await list(catalog, schema)).map((e) => (e.name === name('k2') && flavour !== 'true' ? { ...e, createdAt: flavour === 'future' ? new Date(tc + 60 * MIN) : null } : e))
      // the replica reads every 10 minutes from `phase` after the creation, and holds what it read last
      let held = (await provider.ring()).primaryId // read at T_c, before the replica's first look at k2 changes anything: k1
      let now = 0
      const phase = Math.round(phaseMin * MIN)
      const reads: number[] = []
      for (let t = phase; t <= RETIRE_MIN_SUCCESSOR_AGE_MS + 1; t += 10 * MIN) reads.push(t)
      for (const t of reads) {
        c.advance(t - now)
        now = t
        held = (await provider.ring()).primaryId
      }
      c.advance(RETIRE_MIN_SUCCESSOR_AGE_MS + 1 - now)
      const r = await rot.tick()
      assert.deepEqual(r.retired, ['k1'], `${flavour} ${phaseMin}`)
      assert.equal(held, 'k2', `${flavour} @${phaseMin}min: the replica's primary when k1 is deleted`)
    }
  }
})
