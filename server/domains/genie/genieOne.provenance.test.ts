// A30-2: askGenieOne keeps what the provenance needs from the final structuredContent (deep_link, query_items).
//   node --test server/domains/genie/genieOne.provenance.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { askGenieOne } from './genie.ts'
import { startGenieOneFixture } from '../../../tests/helpers/genieOneFixture.mjs'

test('askGenieOne returns deep_link and every query item (item_id and sql) of the final state', async () => {
  const fixture = await startGenieOneFixture({
    text: 'Resposta',
    state: { conversation_id: 'a'.repeat(32), response_id: 'r1', deep_link: 'https://example.cloud.databricks.com/one/chat/threads/x', query_items: [{ item_id: 'q1', sql: 'SELECT 1 FROM a.b.c' }, { item_id: 'q2', sql: 'SELECT 2 FROM d.e.f' }] },
  })
  const prev = process.env.GENIE_ONE_MCP_URL
  process.env.GENIE_ONE_MCP_URL = fixture.url
  try {
    const r = await askGenieOne('tok', 'q?')
    assert.equal(r.deepLink, 'https://example.cloud.databricks.com/one/chat/threads/x')
    assert.deepEqual(r.queryItems, [{ item_id: 'q1', sql: 'SELECT 1 FROM a.b.c' }, { item_id: 'q2', sql: 'SELECT 2 FROM d.e.f' }])
  } finally {
    if (prev === undefined) delete process.env.GENIE_ONE_MCP_URL
    else process.env.GENIE_ONE_MCP_URL = prev
    await fixture.close()
  }
})

test('askGenieOne with no deep_link or query_items yields null and an empty list, never undefined fields that break the parser', async () => {
  const fixture = await startGenieOneFixture({ text: 'sem nada', state: { conversation_id: 'b'.repeat(32) } })
  const prev = process.env.GENIE_ONE_MCP_URL
  process.env.GENIE_ONE_MCP_URL = fixture.url
  try {
    const r = await askGenieOne('tok', 'q?')
    assert.equal(r.deepLink, null)
    assert.deepEqual(r.queryItems, [])
  } finally {
    if (prev === undefined) delete process.env.GENIE_ONE_MCP_URL
    else process.env.GENIE_ONE_MCP_URL = prev
    await fixture.close()
  }
})
