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

// F13 QA r2: only 1 to 5 plain digits are an override; a longer run is ignored (a 400-digit value used to reach Number() as Infinity)
for (const [name, v] of [['6-digit', '300000'], ['400-digit', '3'.repeat(400)], ['6-digit zero-padded', '000300'], ['400-digit zero-padded', '0'.repeat(397) + '300']] as const) {
  test(`data-h and data-w with a ${name} value are ignored`, () => {
    assert.deepEqual(chartBoxOf(`<figure data-size="half" data-h="${v}">`), BASE)
    assert.deepEqual(chartBoxOf(`<figure data-size="half" data-w="${v}">`), BASE)
    assert.deepEqual(chartBoxOf(`<figure data-size="half" data-h="${v}" data-w="${v}">`), BASE)
  })
}
test('a 5-digit value above the base still clamps to the base, and 5 digits at the floor clamp up', () => {
  assert.deepEqual(chartBoxOf('<figure data-size="half" data-h="99999" data-w="00100">'), { w: 160, h: 420 })
})
