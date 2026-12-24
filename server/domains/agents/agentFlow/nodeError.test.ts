// The user-facing reason a node failed (the "Executar" run of the simplest agent said only `node_failed`).
//   node --test server/domains/agents/agentFlow/nodeError.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyNodeError } from './nodeError.ts'

const upstream = (status: number, body = 'x') => new Error(`Endpoint databricks-claude-sonnet-5-5 returned ${status}: ${body}`)

test('an upstream status maps to a model code', () => {
  assert.equal(classifyNodeError(upstream(404, '{"error_code":"RESOURCE_DOES_NOT_EXIST"}')), 'model_not_found')
  assert.equal(classifyNodeError(upstream(403)), 'model_permission_denied')
  assert.equal(classifyNodeError(upstream(401)), 'model_permission_denied')
  assert.equal(classifyNodeError(upstream(429)), 'model_rate_limited')
  assert.equal(classifyNodeError(upstream(504)), 'model_timeout')
  assert.equal(classifyNodeError(upstream(500)), 'model_error')
  assert.equal(classifyNodeError(upstream(400)), 'model_bad_request')
})

test('a status carried on the error wins over the text', () => {
  assert.equal(classifyNodeError(Object.assign(new Error('boom'), { status: 404 })), 'model_not_found')
})

test('timeouts and network errors', () => {
  assert.equal(classifyNodeError(Object.assign(new Error('x'), { name: 'TimeoutError' })), 'model_timeout')
  assert.equal(classifyNodeError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })), 'model_timeout')
  assert.equal(classifyNodeError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })), 'model_error')
})

test('anything else stays node_failed, and the code never carries the message', () => {
  assert.equal(classifyNodeError(new Error('gateway 500')), 'node_failed')
  assert.equal(classifyNodeError('plain string'), 'node_failed')
  assert.match(classifyNodeError(upstream(404, 'token dapi123 host https://x.cloud.databricks.com')), /^[a-z_]+$/)
})
