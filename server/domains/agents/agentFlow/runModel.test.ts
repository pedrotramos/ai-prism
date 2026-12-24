// The model of a node with no model of its own: the user's catalog is read FIRST (the chat does the same), and a model that
// the workspace does not serve is not picked while another offered one is.
//   node --test server/domains/agents/agentFlow/runModel.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveRunModel } from './runModel.ts'

const who = { email: 'a@example.com', token: 'obo' }

test('the catalog is loaded for the caller before the default is picked', async () => {
  const order: string[] = []
  const m = await resolveRunModel(who, {
    loadCatalog: async (w) => (order.push(`load:${w.email}`), [{ id: 'a' }, { id: 'b' }]),
    listEndpoints: async () => (order.push('list'), []),
  })
  assert.equal(m, 'a')
  assert.deepEqual(order, ['load:a@example.com', 'list'])
})

test('the first offered model is skipped when the workspace does not serve it', async () => {
  const m = await resolveRunModel(who, { loadCatalog: async () => [{ id: 'gone' }, { id: 'here' }], listEndpoints: async () => [{ id: 'here' }, { id: 'other' }] })
  assert.equal(m, 'here')
})

test('an unreadable or empty endpoint list is not evidence: the first offered model stays', async () => {
  assert.equal(await resolveRunModel(who, { loadCatalog: async () => [{ id: 'a' }], listEndpoints: async () => [] }), 'a')
  assert.equal(await resolveRunModel(who, { loadCatalog: async () => [{ id: 'a' }], listEndpoints: async () => { throw new Error('x') } }), 'a')
})

test('no offered model is served: the first offered one stays (the error then says why)', async () => {
  assert.equal(await resolveRunModel(who, { loadCatalog: async () => [{ id: 'a' }, { id: 'b' }], listEndpoints: async () => [{ id: 'zzz' }] }), 'a')
})
