import assert from 'node:assert/strict'
import test from 'node:test'
import { setLogWriter } from './log.ts'
import { fetchTagged } from './llm.ts'

test('fetchTagged does not retry a 400 that does not name usage_context', async () => {
  const calls: Array<Record<string, unknown>> = []
  const logs: string[] = []
  const previous = setLogWriter((line) => logs.push(line))
  const impl = (async (_url: unknown, init?: { body?: unknown }) => {
    calls.push(JSON.parse(String(init?.body)))
    return new Response('{"error":"unknown field model","detail":"SENTINEL_BODY_VALUE"}', { status: 400 })
  }) as typeof fetch
  try {
    const response = await fetchTagged('https://qa.test/gateway', { method: 'POST' }, { model: 'qa-probe' }, impl)
    assert.equal(response.status, 400)
    assert.equal(calls.length, 1)
    assert.ok('usage_context' in calls[0]!)
    assert.doesNotMatch(logs.join('\n'), /SENTINEL_BODY_VALUE/)
  } finally {
    setLogWriter(previous)
  }
})
