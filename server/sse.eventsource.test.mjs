import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { EventSource } from 'eventsource'

import { sendRetry, sendWithId } from './sse.ts'

test('sendWithId updates a native EventSource lastEventId before dispatch, so reconnect sends Last-Event-ID', async () => {
  const requestIds = []
  let connections = 0
  const server = createServer((req, res) => {
    requestIds.push(req.headers['last-event-id'] ?? '')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    sendRetry(res, 20)
    sendWithId(res, 7, { type: 'token', value: 'one' })
    connections++
    // Closing the first response forces EventSource to reconnect. Leave the second open until es.close().
    if (connections === 1) res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const es = new EventSource(`http://127.0.0.1:${server.address().port}/events`)
  let received
  try {
    received = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('EventSource did not receive two events')), 1500)
      const ids = []
      es.onmessage = (event) => {
        ids.push(event.lastEventId)
        if (ids.length === 2) {
          clearTimeout(timer)
          resolve(ids)
        }
      }
    })
  } finally {
    es.close()
    await new Promise((resolve) => server.close(resolve))
  }
  assert.deepEqual(received, ['7', '7'])
  assert.equal(requestIds[1], '7')
})
