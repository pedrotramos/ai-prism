import test from 'node:test'
import assert from 'node:assert/strict'
import { applySlideDelta, followIndex, isLiveReady, readyNonceOf, trimIncompleteTag } from './liveSlide.ts'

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

// The frame's ready handshake. The iframe posts `ready` once per document it loads; the template arriving mid-build
// swaps the document, so a `ready` can belong to the document that was just replaced. It counts only for the nonce of
// the document the frame is showing now.
test('readyNonceOf reads the nonce of a ready message and nothing else', () => {
  assert.equal(readyNonceOf({ prismLive: 'ready', nonce: 'abc' }), 'abc')
  assert.equal(readyNonceOf({ prismLive: 'ready' }), null)
  assert.equal(readyNonceOf({ prismLive: 'ready', nonce: 7 }), null)
  assert.equal(readyNonceOf({ prismLive: 'painted', nonce: 'abc' }), null)
  assert.equal(readyNonceOf({ prismLive: true, html: '<p>' }), null)
  assert.equal(readyNonceOf(null), null)
  assert.equal(readyNonceOf('ready'), null)
})

test('isLiveReady: a ready from a replaced document never marks the new one ready', () => {
  assert.equal(isLiveReady(null, 'B'), false)
  assert.equal(isLiveReady('A', 'B'), false) // stale: the old document's ready, the new document is still loading
  assert.equal(isLiveReady('B', 'B'), true)
  assert.equal(isLiveReady('B', 'C'), false) // the document was swapped again: not ready until C says so
})
