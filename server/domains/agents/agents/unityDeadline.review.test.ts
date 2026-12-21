import test from 'node:test'
import assert from 'node:assert/strict'
import { createUnitySource } from './unitySource.ts'

test('an expired turn deadline prevents starting a Unity request', async () => {
  let calls = 0
  const source = createUnitySource({
    baseUrl: 'https://workspace.invalid',
    fetchImpl: async () => {
      calls++
      return new Response('data: {"type":"response.output_text.delta","delta":"late"}\n\ndata: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"late"}]}]}}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })

  const result = await source.invoke(
    { email: 'qa@example.invalid', groups: [], token: 'qa-token', isAdmin: false, lang: 'en' },
    'unity:serving:agent',
    { message: 'x' },
    { signal: new AbortController().signal, deadline: Date.now() - 100, sessionId: null, onProgress() {} },
  )

  assert.deepEqual({ calls, state: result.meta.state }, { calls: 0, state: 'unavailable' })
})
