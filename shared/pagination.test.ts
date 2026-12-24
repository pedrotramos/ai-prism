import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pageBounds, pageCount } from './pagination.ts'

const RUNS = { def: 10, max: 50 }

test('pageBounds: defaults when absent or not a number', () => {
  assert.deepEqual(pageBounds({}, RUNS), { limit: 10, offset: 0 })
  assert.deepEqual(pageBounds({ limit: 'abc', offset: 'x' }, RUNS), { limit: 10, offset: 0 })
  assert.deepEqual(pageBounds({ limit: ['5'], offset: {} }, RUNS), { limit: 10, offset: 0 })
})
test('pageBounds: limit is clamped to 1..max, offset floors at 0', () => {
  assert.deepEqual(pageBounds({ limit: '0', offset: '-4' }, RUNS), { limit: 10, offset: 0 })
  assert.deepEqual(pageBounds({ limit: '-3' }, RUNS), { limit: 1, offset: 0 })
  assert.deepEqual(pageBounds({ limit: '9999', offset: '20' }, RUNS), { limit: 50, offset: 20 })
  assert.deepEqual(pageBounds({ limit: '7.9', offset: '3.2' }, RUNS), { limit: 7, offset: 3 })
})
test('pageBounds: an absurd offset is capped', () => {
  assert.equal(pageBounds({ offset: '99999999999' }, RUNS).offset, 100000)
})
test('pageCount: at least one page', () => {
  assert.equal(pageCount(0, 10), 1)
  assert.equal(pageCount(10, 10), 1)
  assert.equal(pageCount(11, 10), 2)
  assert.equal(pageCount(101, 50), 3)
})
