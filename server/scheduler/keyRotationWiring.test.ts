// The key rotation's wiring (sched-g-t4, D52): the engine PIGGYBACKS its tick on a database wake that already happens; it is never started on a timer of its own
// (no boot run, no interval, no leader lock outside such a tick). Only when schedules are on and the identity is the grant. The key store is whichever the deploy chose
// (Unity Catalog secrets or the app's own secret scope, design §15.20): both rotate by themselves.
//   node --test server/scheduler/keyRotationWiring.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { scheduleKeyRotation, resetScheduleKeyRotation } from './keyRotationWiring.ts'
import type { KeyRotation } from './keyRotation.ts'

function fake() {
  const c = { created: 0, started: 0, stopped: 0, ticked: 0, invalidated: 0, onChange: null as null | (() => void), configured: null as null | { backend: string; location: string }, stores: [] as string[] }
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
    provider: { invalidate: () => void c.invalidated++ },
    create: (o: { onChange?: () => void; configured?: { backend: string; location: string }; stores?: Record<string, unknown> }) => {
      c.created++
      c.configured = o.configured ?? null
      c.stores = Object.keys(o.stores ?? {}).sort()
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

test('sched-k: SCHEDULES_KEY_STORE=secret_scope IS rotated now (the scope backend rotates by itself): ONE rotation, configured on the scope, both stores available to drain the other backend', () => {
  resetScheduleKeyRotation()
  const { c, deps } = fake()
  const r = scheduleKeyRotation({ env: { SCHEDULES_ENABLED: '1', SCHEDULES_KEY_STORE: 'secret_scope', SCHEDULES_KEY_SCOPE: 'aiprism-ai-prism-schedule-keys' }, ...deps } as never)
  assert.ok(r)
  assert.deepEqual([c.created, c.configured, c.stores], [1, { backend: 'secret_scope', location: 'aiprism-ai-prism-schedule-keys' }, ['secret_scope', 'uc']])
})

test('sched-k: the UC backend is configured with the app schema (or SCHEDULES_KEY_CATALOG/SCHEMA)', () => {
  resetScheduleKeyRotation()
  const { c, deps } = fake()
  scheduleKeyRotation({ env: { SCHEDULES_ENABLED: '1', TOOLS_CATALOG: 'cat', TOOLS_SCHEMA: 'sch' }, ...deps } as never)
  assert.deepEqual(c.configured, { backend: 'uc', location: 'cat.sch' })
})

test('sched-k: a key-store config the app cannot read fails CLOSED: no rotation is created', () => {
  resetScheduleKeyRotation()
  const { c, deps } = fake()
  assert.equal(scheduleKeyRotation({ env: { SCHEDULES_ENABLED: '1', SCHEDULES_KEY_STORE: 'secret-scope' }, ...deps } as never), null)
  assert.equal(scheduleKeyRotation({ env: { SCHEDULES_ENABLED: '1', SCHEDULES_KEY_STORE: 'secret_scope' }, ...deps } as never), null, 'no scope name and no app name')
  assert.equal(c.created, 0)
})

test('the bridge identity needs no key ring: not started', () => {
  resetScheduleKeyRotation()
  const { c, deps } = fake()
  assert.equal(scheduleKeyRotation({ env: { SCHEDULES_ENABLED: '1', SCHEDULES_IDENTITY: 'bridge' }, ...deps } as never), null)
  assert.equal(c.created, 0)
})

// ---- sched-k4 D1: the rotation runs only on a schema that is current -----------------------------------------------------------------------------------------------
// The live first deploy: the engine's boot tick ran BEFORE migration 0057 (applied on the first request), failed with rotation_failed and never came back: no k1 existed.
import { tickKeyRotation } from './keyRotationWiring.ts'

test('sched-k4 D1: rotation BEFORE migration: the tick is deferred (nothing is created, no leader lock, no store call); once the schema is current it runs', async () => {
  resetScheduleKeyRotation()
  const { c, deps } = fake()
  let current = false
  const d = { env: { SCHEDULES_ENABLED: '1' }, schemaCurrent: async () => current, ...deps } as never
  const first = await tickKeyRotation(d)
  assert.deepEqual(first, { deferred: 'schema_not_current' })
  assert.deepEqual([c.created, c.ticked], [0, 0], 'the rotation is not even created while the schema is behind')
  current = true // the first request applied 0057
  const second = await tickKeyRotation(d)
  assert.notDeepEqual(second, { deferred: 'schema_not_current' })
  assert.deepEqual([c.created, c.ticked], [1, 1])
})

test('sched-k4 D1: a schema check that fails is a deferral too (never a rotation on an unknown schema), and a rotation that is off stays null', async () => {
  resetScheduleKeyRotation()
  const { c, deps } = fake()
  const boom = { env: { SCHEDULES_ENABLED: '1' }, schemaCurrent: async () => Promise.reject(new Error('db down')), ...deps } as never
  assert.deepEqual(await tickKeyRotation(boom), { deferred: 'schema_not_current' })
  assert.equal(c.ticked, 0)
  assert.equal(await tickKeyRotation({ env: {}, schemaCurrent: async () => true, ...deps } as never), null)
})
