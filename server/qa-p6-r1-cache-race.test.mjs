import test from 'node:test'
import assert from 'node:assert/strict'
import { createWebSearchEngine } from './domains/web/webSearchEngine.ts'

test('an in-flight pre-update engine read cannot repopulate the cache after invalidation', async () => {
  let finishOldRead
  let reads = 0
  const oldRead = new Promise((resolve) => { finishOldRead = resolve })
  const engine = createWebSearchEngine({
    read: () => (++reads === 1 ? oldRead : Promise.resolve('acme.tools.tavily')),
  })

  const staleRequest = engine.current('qa@example.com', 'qa-token')
  engine.invalidate()
  assert.equal(await engine.current('qa@example.com', 'qa-token'), 'acme.tools.tavily')

  finishOldRead('native')
  await staleRequest
  assert.equal(await engine.current('qa@example.com', 'qa-token'), 'acme.tools.tavily')
})
