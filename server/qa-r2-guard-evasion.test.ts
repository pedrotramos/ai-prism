import assert from 'node:assert/strict'
import test from 'node:test'
import { untaggedGatewayFetches } from './gatewayUsageContext.test.ts'

test('qa r2 gateway guard rejects an aliased raw fetch', () => {
  const source = [
    "const gatewayUrl = '/ai-gateway/typesafe/v1/systemone'",
    'const request = globalThis.fetch',
    'await request(gatewayUrl, { method: "POST" })',
  ].join('\n')
  assert.equal(untaggedGatewayFetches([{ name: 'alias.ts', text: source }]).length, 1)
})

test('qa r2 gateway guard rejects a raw model POST in the unity allowlist', () => {
  const source = [
    "const url = '/serving-endpoints/chat/completions'",
    'await fetchImpl(url, { method: "POST" })',
  ].join('\n')
  assert.equal(untaggedGatewayFetches([{ name: 'domains/agents/agents/unitySource.ts', text: source }]).length, 1)
})
