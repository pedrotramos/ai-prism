// The routing policy store (v2-scope routing T2): a 30 s cache over app_settings['model_routing'], invalidated by a save.
// The database is injected here; the RLS and the audit row are proven in server/rls.test.js (real Postgres).
//   node --test server/db/modelRouting.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRoutingPolicyStore, ROUTING_POLICY_TTL_MS, writeRoutingPolicyTx } from './modelRouting.ts'
import { DEFAULT_ROUTING_POLICY } from '../domains/chat/modelRoutingPolicy.ts'

const FULL = { complex: 'a', balanced: 'b', fast: 'c' }

test('an absent key reads as the default (shadow); a stored value is normalized', async () => {
  let stored: unknown = undefined
  const s = createRoutingPolicyStore({ read: async () => stored })
  assert.deepEqual(await s.get('u@x', 't'), DEFAULT_ROUTING_POLICY)
  s.invalidate()
  stored = { mode: 'on', tiers: FULL }
  assert.deepEqual(await s.get('u@x', 't'), { mode: 'on', tiers: FULL })
  s.invalidate()
  stored = { mode: 'bogus' }
  assert.equal((await s.get('u@x', 't')).mode, 'shadow')
})

test('cached for 30 s (one read), re-read after the TTL, re-read after invalidate()', async () => {
  let reads = 0
  let now = 1_000
  const s = createRoutingPolicyStore({ read: async () => (reads++, { mode: 'off', tiers: FULL }), now: () => now })
  assert.equal(ROUTING_POLICY_TTL_MS, 30_000)
  await s.get('u@x', 't')
  await s.get('other@x', 't')
  assert.equal(reads, 1, 'org-wide: not per user')
  now += ROUTING_POLICY_TTL_MS - 1
  await s.get('u@x', 't')
  assert.equal(reads, 1)
  now += 2
  await s.get('u@x', 't')
  assert.equal(reads, 2)
  s.invalidate()
  await s.get('u@x', 't')
  assert.equal(reads, 3)
})

test('a failing read never fails the caller: the last good value (or the default) is served', async () => {
  let fail = false
  let now = 0
  const s = createRoutingPolicyStore({ read: async () => { if (fail) throw new Error('db down'); return { mode: 'on', tiers: FULL } }, now: () => now })
  fail = true
  assert.deepEqual(await s.get('u@x', 't'), DEFAULT_ROUTING_POLICY)
  fail = false
  now += 31_000
  assert.equal((await s.get('u@x', 't')).mode, 'on')
  fail = true
  now += 31_000
  assert.equal((await s.get('u@x', 't')).mode, 'on', 'the last good value')
})

test('writeRoutingPolicyTx: the upsert and ONE model_routing.update audit row on the same client; no e-mail in the row', async () => {
  const q: { sql: string; params: unknown[] }[] = []
  const c = { query: async (sql: string, params: unknown[] = []) => (q.push({ sql, params }), { rows: [], rowCount: 1 }) }
  await writeRoutingPolicyTx(c, 'ana@example.com', { mode: 'on', tiers: FULL })
  assert.equal(q.length, 2)
  assert.match(q[0]!.sql, /INSERT INTO app_settings/)
  assert.equal(q[0]!.params[0], 'model_routing')
  assert.deepEqual(JSON.parse(q[0]!.params[1] as string), { mode: 'on', tiers: FULL })
  assert.match(q[1]!.sql, /INSERT INTO admin_audit/)
  assert.equal(q[1]!.params[1], 'model_routing.update')
  assert.deepEqual(JSON.parse(q[1]!.params[3] as string), { mode: 'on', tiers: FULL })
  assert.ok(!JSON.stringify(q).includes('ana@example.com'), 'the actor is a hash, never the e-mail')
})

test('an invalidated in-flight read cannot repopulate the old policy', async () => {
  const oldP = { mode: 'off', tiers: FULL }
  const newP = { mode: 'on', tiers: FULL }
  let release!: (v: unknown) => void
  let stored: unknown = oldP
  let reads = 0
  const s = createRoutingPolicyStore({ read: async () => (reads++ === 0 ? new Promise((r) => { release = r }) : stored), now: () => 1000 })
  const inFlight = s.get('u@x', 't')
  stored = newP
  s.invalidate()
  release(oldP)
  assert.equal((await inFlight).mode, 'off', 'the in-flight caller still gets what it read')
  assert.equal((await s.get('u@x', 't')).mode, 'on', 'but the cache does not keep it')
})

test('a stored policy with __proto__ / constructor keys is read as plain data', async () => {
  const raw = JSON.parse('{"mode":"on","__proto__":{"mode":"off"},"constructor":{"x":1},"tiers":{"complex":"a","balanced":"b","fast":"c","__proto__":{"fast":"evil"}}}')
  const s = createRoutingPolicyStore({ read: async () => raw })
  const p = await s.get('u@x', 't')
  assert.deepEqual(p, { mode: 'on', tiers: FULL })
  assert.equal(({} as Record<string, unknown>).mode, undefined, 'Object.prototype untouched')
})
