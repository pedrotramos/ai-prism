import assert from 'node:assert/strict'
import test from 'node:test'
import { setLogWriter } from './log.ts'
import { logGrantEvent } from './domains/schedules/offlineGrant.ts'

test('an ambiguous-retry counter is not reported as a failed mint', () => {
  const lines: string[] = []
  const previous = setLogWriter((line) => lines.push(line))
  try {
    logGrantEvent({ event: 'mint', code: 'ambiguous_retry' })
  } finally {
    setLogWriter(previous)
  }
  assert.equal(lines.length, 1)
  assert.doesNotMatch(JSON.parse(lines[0]!).msg, /mint failed/)
})
