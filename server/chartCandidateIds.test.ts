// The one allocation of `candidate_N` ids (shared by the turn routes and the CH9 chart eval): numbered from the session counter, in arrival order.
import test from 'node:test'
import assert from 'node:assert/strict'
import { allocateCandidateIds } from './chartCandidateIds.ts'

type Loose = Record<string, unknown>

test('ids start at the counter, advance it, and the items join the state', () => {
  const state = { nextId: 1, items: [] as Loose[] }
  const a = [{ title: 'a' }, { title: 'b' }] as Loose[]
  allocateCandidateIds(state, a)
  assert.deepEqual(a.map((c) => c.id), ['candidate_1', 'candidate_2'])
  assert.equal(state.nextId, 3)
  assert.equal(state.items.length, 2)
})

test('a state that already has candidates continues the numbering (no collision)', () => {
  const state = { nextId: 4, items: [{ id: 'candidate_3' }] as Loose[] }
  const b = [{ title: 'c' }] as Loose[]
  allocateCandidateIds(state, b)
  assert.equal(b[0]!.id, 'candidate_4')
  assert.equal(state.nextId, 5)
  assert.deepEqual(state.items.map((c) => c.id), ['candidate_3', 'candidate_4'])
})

test('nothing to allocate leaves the state alone', () => {
  const state = { nextId: 7, items: [] as Loose[] }
  allocateCandidateIds(state, [])
  assert.deepEqual(state, { nextId: 7, items: [] })
})
