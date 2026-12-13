import { test } from 'node:test'
import assert from 'node:assert/strict'
import { adminShareErrorKey, approvalReason, connectorLabel, decisionReason, outlineGraph } from './adminSharesLogic.ts'

test('a reason is trimmed and must be 1..500 characters', () => {
  assert.deepEqual(decisionReason('  too risky  '), { ok: true, reason: 'too risky' })
  assert.deepEqual(decisionReason('   '), { ok: false, error: 'required' })
  assert.deepEqual(decisionReason('x'.repeat(501)), { ok: false, error: 'too_long' })
  assert.deepEqual(decisionReason('x'.repeat(500)), { ok: true, reason: 'x'.repeat(500) })
})

test('the decision errors of the admin queue have their own messages', () => {
  assert.equal(adminShareErrorKey('hash_mismatch'), 'agents.shares.err.hash_mismatch')
  assert.equal(adminShareErrorKey('own_request'), 'agents.shares.err.own_request')
  assert.equal(adminShareErrorKey('reason_required'), 'agents.shares.err.reason_required')
  assert.equal(adminShareErrorKey('not_found'), 'agents.shares.err.not_found')
  assert.equal(adminShareErrorKey('agents_disabled'), 'agents.shares.err.agents_disabled')
  assert.equal(adminShareErrorKey('x'), 'agents.shares.err.generic')
})

test('a connector line is plain text with its kind and target; a missing target is said so', () => {
  assert.deepEqual(connectorLabel({ kind: 'a2a', target: 'crm-agent', sends: true }), { kind: 'a2a', target: 'crm-agent' })
  assert.deepEqual(connectorLabel({ kind: 'mcp', target: null, sends: true }), { kind: 'mcp', target: null })
})

test('the read-only outline lists every node with what it leads to, and never throws on a malformed graph', () => {
  const out = outlineGraph({
    nodes: [
      { id: 'a', type: 'trigger_manual', config: {} },
      { id: 'b', type: 'llm', config: { prompt: 'secret prompt text' } },
    ],
    edges: [{ id: 'a->b', source: 'a', target: 'b' }],
  })
  assert.deepEqual(out.map((n) => [n.id, n.type, n.next]), [['a', 'trigger_manual', ['b']], ['b', 'llm', []]])
  assert.equal(out[1]!.detail, 'secret prompt text', 'the prompt is part of the definition the admin reviews')
  assert.deepEqual(outlineGraph(null), [])
  assert.deepEqual(outlineGraph({ nodes: 'x', edges: 3 }), [])
  assert.deepEqual(outlineGraph({ nodes: [{ id: 1 }, null, { id: 'ok', type: 't' }], edges: [{ source: 'ok', target: 'ghost' }] }).map((n) => n.id), ['ok'])
})

test('a very large graph is capped so the admin screen stays responsive', () => {
  const nodes = Array.from({ length: 500 }, (_, i) => ({ id: `n${i}`, type: 'llm', config: { prompt: 'p'.repeat(5000) } }))
  const out = outlineGraph({ nodes, edges: [] })
  assert.ok(out.length <= 200)
  assert.ok(out.every((n) => (n.detail ?? '').length <= 600))
})

// the reason box sits beside Approve too (gate r2, item 2): a typed reason must reach the request; an empty one stays optional on an approval
test('an approval reason is optional: blank is none, a typed one is trimmed, an over-long one is refused', () => {
  assert.deepEqual(approvalReason('   '), { ok: true, reason: null })
  assert.deepEqual(approvalReason(''), { ok: true, reason: null })
  assert.deepEqual(approvalReason('  looks fine  '), { ok: true, reason: 'looks fine' })
  assert.deepEqual(approvalReason('x'.repeat(501)), { ok: false, error: 'too_long' })
})
