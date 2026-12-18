import test from 'node:test'
import assert from 'node:assert/strict'
import { createUnitySource } from './unitySource.ts'

test('a CRLF event delimiter split across chunks preserves Responses SSE events', async () => {
  const responseEvents = [
    `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'ok' })}\r\n\r\n`,
    `data: ${JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] } })}\r\n\r\n`,
  ].join('')
  const splitAt = responseEvents.indexOf('\r\n\r\n') + 3
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(responseEvents.slice(0, splitAt)))
      controller.enqueue(encoder.encode(responseEvents.slice(splitAt)))
      controller.close()
    },
  })
  const source = createUnitySource({
    baseUrl: 'https://workspace.invalid',
    fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  })

  const result = await source.invoke(
    { email: 'qa@example.invalid', groups: [], token: 'qa-token', isAdmin: false, lang: 'en' },
    'unity:serving:agent',
    { message: 'x' },
    { signal: new AbortController().signal, deadline: Date.now() + 60_000, sessionId: null, onProgress() {} },
  )

  assert.equal(result.meta.state, 'ready')
  assert.equal(result.text, 'ok')
})
