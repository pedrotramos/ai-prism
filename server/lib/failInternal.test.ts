import test from 'node:test'
import assert from 'node:assert/strict'
import { failInternal } from './failInternal.ts'

test('failInternal: a 500 { error: "internal_error" } and nothing from the error reaches the body', () => {
  const out: { status?: number; body?: unknown } = {}
  const res = { status: (s: number) => ((out.status = s), { json: (b: unknown) => void (out.body = b) }) }
  failInternal(res as never, new Error('secret detail'), 'thing')
  assert.equal(out.status, 500)
  assert.deepEqual(out.body, { error: 'internal_error' })
})
