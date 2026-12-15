// F13 QA r1: the value of data-h / data-w is plain digits as written; a value with any leading or trailing whitespace is ignored, never trimmed into an override.
//   node --test server/slideRender/chartBox.input.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { chartBoxOf } from '../../shared/deckChartPlaceholders.ts'

const BASE = { w: 540, h: 420 }
for (const v of [' 300', '300 ', ' 300 ', '\t300', '300\n']) {
  test(`data-h ${JSON.stringify(v)} (whitespace around the digits) is ignored`, () => {
    assert.deepEqual(chartBoxOf(`<figure data-size="half" data-h="${v}">`), BASE)
  })
  test(`data-w ${JSON.stringify(v)} (whitespace around the digits) is ignored`, () => {
    assert.deepEqual(chartBoxOf(`<figure data-size="half" data-w="${v}">`), BASE)
  })
}
test('plain digits still size the box', () => {
  assert.deepEqual(chartBoxOf('<figure data-size="half" data-h="300" data-w=\'300\'>'), { w: 300, h: 300 })
})
