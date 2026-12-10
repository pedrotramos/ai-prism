import test from 'node:test'
import assert from 'node:assert/strict'
import { A2aError, a2aConfig, checkUrl } from './a2aGuard.ts'
import { validateAgentCard } from './a2aClient.ts'

test('production cannot enable the insecure loopback transport', () => {
  const cfg = a2aConfig({ NODE_ENV: 'production', A2A_ALLOW_INSECURE_LOCAL: '1' })
  assert.throws(
    () => checkUrl('http://127.0.0.1:8080/.well-known/agent-card.json', cfg),
    (error: unknown) => error instanceof A2aError && error.code === 'blocked_url'
  )
})

test('every declared interface is validated, including entries after the first 16', () => {
  const interfaceUrl = 'https://agents.example.com/rpc'
  const supportedInterfaces = Array.from({ length: 16 }, () => ({
    url: interfaceUrl,
    protocolBinding: 'JSONRPC',
    protocolVersion: '1.0',
  }))
  supportedInterfaces.push({
    url: 'https://169.254.169.254/latest/meta-data/',
    protocolBinding: 'JSONRPC',
    protocolVersion: '1.0',
  })

  assert.throws(
    () => validateAgentCard({ name: 'agent', supportedInterfaces }, { allowUrl: (url) => url.hostname === 'agents.example.com', cfg: a2aConfig({}) }),
    (error: unknown) => error instanceof A2aError && error.code === 'invalid_card'
  )
})

// agents-t10 QA r1 follow-ups (ours): the Apps runtime never allows it either (NODE_ENV is not reliable here: npm sets production in repo scripts and
// the Apps runtime may not), and a card with more interfaces than the cap is refused whole, benign entries or not.
test('the Apps runtime cannot enable the insecure loopback transport, whatever NODE_ENV says', () => {
  for (const marker of ['DATABRICKS_APP_NAME', 'DATABRICKS_APP_PORT', 'DATABRICKS_APP_URL']) {
    const cfg = a2aConfig({ [marker]: 'x', A2A_ALLOW_INSECURE_LOCAL: '1' })
    assert.equal(cfg.allowInsecureLocal, false, marker)
    assert.throws(() => checkUrl('http://127.0.0.1:8080/c', cfg), (e: unknown) => e instanceof A2aError && e.code === 'blocked_url')
  }
  assert.equal(a2aConfig({ A2A_ALLOW_INSECURE_LOCAL: '1' }).allowInsecureLocal, true, 'local dev and the offline tests keep working')
  assert.equal(a2aConfig({ NODE_ENV: 'test', A2A_ALLOW_INSECURE_LOCAL: '1' }).allowInsecureLocal, true)
})

test('a card with more interfaces than the cap is refused whole', () => {
  const itf = { url: 'https://agents.example.com/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }
  assert.throws(
    () => validateAgentCard({ name: 'agent', supportedInterfaces: Array.from({ length: 17 }, () => itf) }, { allowUrl: () => true, cfg: a2aConfig({}) }),
    (error: unknown) => error instanceof A2aError && error.code === 'invalid_card'
  )
  assert.doesNotThrow(() => validateAgentCard({ name: 'agent', supportedInterfaces: Array.from({ length: 16 }, () => itf) }, { allowUrl: () => true, cfg: a2aConfig({}) }))
})
