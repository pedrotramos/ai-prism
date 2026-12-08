// The thumbnail URL contract (design-charts §5.6): one path shape for the owner routes and a switch that turns thumbnails off per kind.
//   node --test shared/thumbnails.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { THUMB_H, THUMB_W, thumbnailPath, thumbnailsEnabled } from './thumbnails.ts'

test('the frame is 16:9 for every kind', () => {
  assert.deepEqual([THUMB_W, THUMB_H], [640, 360])
})

test('thumbnailPath: head by revision, sealed version by number, template key as a cache buster', () => {
  assert.equal(thumbnailPath('deck', '7', { revision: 5 }), '/api/artifacts/deck/7/thumbnail?r=5')
  assert.equal(thumbnailPath('spreadsheet', '12', { revision: 5, templateKey: 'abc' }), '/api/artifacts/spreadsheet/12/thumbnail?r=5&t=abc')
  assert.equal(thumbnailPath('document', '3', { versionNo: 4 }), '/api/artifacts/document/3/thumbnail?v=4')
  assert.equal(thumbnailPath('deck', '3', { versionNo: 4, revision: 9, templateKey: 'k' }), '/api/artifacts/deck/3/thumbnail?r=9&v=4&t=k')
})

test('thumbnailPath never lets an id or a key break out of the URL', () => {
  const p = thumbnailPath('deck', '7', { revision: 1, templateKey: 'a&b=c#d' })
  assert.equal(p.includes('#'), false)
  assert.equal(new URL(p, 'http://x').searchParams.get('t'), 'a&b=c#d')
})

test('thumbnailsEnabled: unset or on = all, off = none, `deck:off` switches one kind', () => {
  for (const flag of [undefined, '', 'on']) assert.equal(thumbnailsEnabled('deck', flag), true)
  for (const kind of ['deck', 'spreadsheet', 'document'] as const) assert.equal(thumbnailsEnabled(kind, 'off'), false)
  assert.equal(thumbnailsEnabled('deck', 'deck:off'), false)
  assert.equal(thumbnailsEnabled('document', 'deck:off'), true)
  assert.equal(thumbnailsEnabled('spreadsheet', 'deck:off, spreadsheet:off'), false)
})
