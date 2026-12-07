// item 11 / T3: the shared agent types and the tool function name.
import test from 'node:test'
import assert from 'node:assert/strict'
import { agentToolFnName, AGENT_SOURCES } from './agents.ts'
import type { AgentKey } from './agents.ts'

test('sources are studio, a2a and unity', () => {
  assert.deepEqual([...AGENT_SOURCES].sort(), ['a2a', 'studio', 'unity'])
})

test('the name carries the source initial and is a valid tool function name', () => {
  assert.equal(agentToolFnName('studio:12'), 'agent_s_12')
  assert.equal(agentToolFnName('a2a:7'), 'agent_a_7')
  assert.match(agentToolFnName('unity:serving:my-endpoint.v2'), /^agent_u_[A-Za-z0-9_-]+$/)
})

test('at most 64 characters, and two long keys that share a prefix stay distinct', () => {
  const a = agentToolFnName(`unity:serving:${'x'.repeat(100)}1` as AgentKey)
  const b = agentToolFnName(`unity:serving:${'x'.repeat(100)}2` as AgentKey)
  assert.ok(a.length <= 64 && b.length <= 64)
  assert.notEqual(a, b)
})

test('deterministic', () => {
  assert.equal(agentToolFnName('unity:service:main.ag.bot'), agentToolFnName('unity:service:main.ag.bot'))
})

test('a collision with a taken name gets a numeric suffix, still within 64', () => {
  const first = agentToolFnName('unity:serving:a.b')
  const second = agentToolFnName('unity:serving:a_b', new Set([first]))
  assert.notEqual(second, first)
  assert.ok(second.length <= 64)
  assert.match(second, /^[A-Za-z0-9_-]+$/)
})
