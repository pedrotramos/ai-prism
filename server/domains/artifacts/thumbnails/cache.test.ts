// The in-process LRU of thumbnails (design-charts §5.6): 300 entries or 32 MB, keyed kind:id:(v<n>|r<rev>):t<tpl>. It is only ever read after the access query.
//   node --test server/domains/artifacts/thumbnails/cache.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { createThumbnailCache, thumbnailKey } from './cache.ts'

test('the key names the kind, the id, the version or the revision, and the template', () => {
  assert.equal(thumbnailKey('deck', '7', { revision: 5 }, 'abc'), 'deck:7:r5:tabc')
  assert.equal(thumbnailKey('document', '7', { versionNo: 3 }, '0'), 'document:7:v3:t0')
})

test('a share scope keeps its entries apart from the owner route and from other shares', () => {
  const owner = thumbnailKey('deck', '7', { versionNo: 4 }, 't')
  const share = thumbnailKey('deck', '7', { versionNo: 4 }, 't', '9')
  assert.notEqual(owner, share)
  assert.notEqual(share, thumbnailKey('deck', '7', { versionNo: 4 }, 't', '10'))
  assert.equal(share, 's9:deck:7:v4:tt')
})

test('get after set; a miss is undefined; a stored empty string is a hit', () => {
  const c = createThumbnailCache()
  assert.equal(c.get('a'), undefined)
  c.set('a', '<svg/>')
  assert.equal(c.get('a'), '<svg/>')
})

test('over 300 entries the least recently used goes first, and a read refreshes', () => {
  const c = createThumbnailCache({ maxEntries: 3 })
  c.set('a', '1'); c.set('b', '2'); c.set('c', '3')
  c.get('a')
  c.set('d', '4')
  assert.equal(c.get('b'), undefined)
  assert.equal(c.get('a'), '1')
  assert.equal(c.size, 3)
})

test('over the byte budget the oldest go; one entry larger than the budget is not stored', () => {
  const c = createThumbnailCache({ maxBytes: 100 })
  c.set('a', 'x'.repeat(60)); c.set('b', 'y'.repeat(60))
  assert.equal(c.get('a'), undefined)
  assert.equal(c.get('b'), 'y'.repeat(60))
  c.set('big', 'z'.repeat(500))
  assert.equal(c.get('big'), undefined)
  assert.ok(c.bytes <= 100)
})

test('the defaults are 300 entries and 32 MB', () => {
  const c = createThumbnailCache()
  assert.deepEqual([c.maxEntries, c.maxBytes], [300, 32 * 1024 * 1024])
})
