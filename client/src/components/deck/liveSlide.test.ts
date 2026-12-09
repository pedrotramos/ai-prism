import test from 'node:test'
import assert from 'node:assert/strict'
import { applySlideDelta, followIndex, trimIncompleteTag } from './liveSlide.ts'

test('applySlideDelta appends per index and a reset replaces', () => {
  let live: Record<number, string> = {}
  live = applySlideDelta(live, { index: 2, chunk: '<section>A' })
  live = applySlideDelta(live, { index: 2, chunk: 'B' })
  live = applySlideDelta(live, { index: 0, chunk: 'z' })
  assert.deepEqual(live, { 0: 'z', 2: '<section>AB' })
  live = applySlideDelta(live, { index: 2, chunk: '<section>X', reset: true })
  assert.equal(live[2], '<section>X')
})

test('trimIncompleteTag cuts a trailing half tag only', () => {
  assert.equal(trimIncompleteTag('<p>ok</p><di'), '<p>ok</p>')
  assert.equal(trimIncompleteTag('<p>ok</p><div class="a'), '<p>ok</p>')
  assert.equal(trimIncompleteTag('<p>ok</p>'), '<p>ok</p>')
  assert.equal(trimIncompleteTag('a < b'), 'a ')
})

test('followIndex: the lowest slide still building, until the user navigates', () => {
  const slides = ['<section>0</section>', undefined, undefined]
  assert.equal(followIndex({ slides, live: { 1: 'x', 2: 'y' }, userNavigated: false, current: 0 }), 1)
  assert.equal(followIndex({ slides, live: { 2: 'y' }, userNavigated: false, current: 0 }), 2)
  assert.equal(followIndex({ slides, live: { 1: 'x' }, userNavigated: true, current: 0 }), 0, 'never steals focus after a navigation')
  assert.equal(followIndex({ slides: ['a', 'b'], live: {}, userNavigated: false, current: 1 }), 1, 'nothing building: stay')
})
