// The key rotation's wiring (sched-g-t4, D52): the engine PIGGYBACKS its tick on a database wake that already happens; it is never started on a timer of its own
// (no boot run, no interval, no leader lock outside such a tick). Only when schedules are on, the identity is the grant and the key store is Unity Catalog.
//   node --test server/scheduler/keyRotationWiring.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { scheduleKeyRotation, resetScheduleKeyRotation } from './keyRotationWiring.ts'
import type { KeyRotation } from './keyRotation.ts'

function fake() {
  const c = { created: 0, started: 0, stopped: 0, ticked: 0, invalidated: 0, onChange: null as null | (() => void) }
  const rotation: KeyRotation = {
    async tick() {
      c.ticked++
      return {} as never
    },
    async rotateNow() {
      throw new Error('not used')
    },
    start() {
      c.started++
    },
    stop() {
      c.stopped++
    },
  }
  const deps = {
    provider: { kind: 'uc' as 'uc' | 'env', invalidate: () => void c.invalidated++ },
    create: (o: { onChange?: () => void }) => {
      c.created++
      c.onChange = o.onChange ?? null
      return rotation
    },
  }
  return { c, deps }
}

test('SCHEDULES_ENABLED off: nothing is created', () => {
  resetScheduleKeyRotation()
  const { c, deps } = fake()
  assert.equal(scheduleKeyRotation({ env: {}, ...deps } as never), null)
  assert.equal(scheduleKeyRotation({ env: { SCHEDULES_ENABLED: '0' }, ...deps } as never), null)
  assert.deepEqual([c.created, c.started], [0, 0])
})

test('schedules on and the key store is UC: ONE rotation is created (a second call returns the same), it is NEVER started on a timer, and a new key invalidates the provider cache', async () => {
  resetScheduleKeyRotation()
  const { c, deps } = fake()
  const a = scheduleKeyRotation({ env: { SCHEDULES_ENABLED: '1' }, ...deps } as never)
  const b = scheduleKeyRotation({ env: { SCHEDULES_ENABLED: '1' }, ...deps } as never)
  assert.ok(a)
  assert.equal(a, b)
  assert.deepEqual([c.created, c.started], [1, 0], 'no start(): no boot run, no interval')
  c.onChange?.()
  assert.equal(c.invalidated, 1)
  await a!.tick()
  assert.equal(c.ticked, 1, 'the engine ticks it, piggybacked')
})

test('the env ring (SCHEDULES_KEY_STORE=secret_scope) has nothing to rotate: not started', () => {
  resetScheduleKeyRotation()
  const { c, deps } = fake()
  deps.provider.kind = 'env'
  assert.equal(scheduleKeyRotation({ env: { SCHEDULES_ENABLED: '1', SCHEDULES_KEY_STORE: 'secret_scope' }, ...deps } as never), null)
  assert.equal(c.created, 0)
})

test('the bridge identity needs no key ring: not started', () => {
  resetScheduleKeyRotation()
  const { c, deps } = fake()
  assert.equal(scheduleKeyRotation({ env: { SCHEDULES_ENABLED: '1', SCHEDULES_IDENTITY: 'bridge' }, ...deps } as never), null)
  assert.equal(c.created, 0)
})
