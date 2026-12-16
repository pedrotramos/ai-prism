// The key rotation's start-up wiring (sched-g-t4): started once next to the engine, only when schedules are on and the key store is Unity Catalog; stopped on shutdown.
//   node --test server/scheduler/keyRotationWiring.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { startScheduleKeyRotation, stopScheduleKeyRotation } from './keyRotationWiring.ts'
import type { KeyRotation } from './keyRotation.ts'

function fake() {
  const c = { created: 0, started: 0, stopped: 0, invalidated: 0, onChange: null as null | (() => void) }
  const rotation: KeyRotation = {
    async tick() {
      throw new Error('not used')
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

test('SCHEDULES_ENABLED off: nothing is created, nothing starts', () => {
  stopScheduleKeyRotation()
  const { c, deps } = fake()
  assert.equal(startScheduleKeyRotation({ env: {}, ...deps } as never), null)
  assert.equal(startScheduleKeyRotation({ env: { SCHEDULES_ENABLED: '0' }, ...deps } as never), null)
  assert.deepEqual([c.created, c.started], [0, 0])
})

test('schedules on and the key store is UC: it starts ONCE (a second call does not start another), and a new key invalidates the provider cache', () => {
  stopScheduleKeyRotation()
  const { c, deps } = fake()
  const a = startScheduleKeyRotation({ env: { SCHEDULES_ENABLED: '1' }, ...deps } as never)
  const b = startScheduleKeyRotation({ env: { SCHEDULES_ENABLED: '1' }, ...deps } as never)
  assert.ok(a)
  assert.equal(a, b)
  assert.deepEqual([c.created, c.started], [1, 1])
  c.onChange?.()
  assert.equal(c.invalidated, 1)
  stopScheduleKeyRotation()
  assert.equal(c.stopped, 1)
  stopScheduleKeyRotation()
  assert.equal(c.stopped, 1, 'stop is idempotent')
})

test('the env ring (SCHEDULES_KEY_STORE=secret_scope) has nothing to rotate: not started', () => {
  stopScheduleKeyRotation()
  const { c, deps } = fake()
  deps.provider.kind = 'env'
  assert.equal(startScheduleKeyRotation({ env: { SCHEDULES_ENABLED: '1', SCHEDULES_KEY_STORE: 'secret_scope' }, ...deps } as never), null)
  assert.equal(c.created, 0)
})

test('the bridge identity needs no key ring: not started', () => {
  stopScheduleKeyRotation()
  const { c, deps } = fake()
  assert.equal(startScheduleKeyRotation({ env: { SCHEDULES_ENABLED: '1', SCHEDULES_IDENTITY: 'bridge' }, ...deps } as never), null)
  assert.equal(c.created, 0)
})
