// L4: the xlsx exporter and the sheet model shared two copies of colLetter; the model's is the only one now.
import test from 'node:test'
import assert from 'node:assert/strict'
import { colLetter, colIndex } from './sheetModel.ts'

test('colLetter: 0-based index to letters, roll-over at Z and ZZ', () => {
  const cases: Array<[number, string]> = [[0, 'A'], [25, 'Z'], [26, 'AA'], [27, 'AB'], [51, 'AZ'], [52, 'BA'], [701, 'ZZ'], [702, 'AAA']]
  for (const [i, s] of cases) {
    assert.equal(colLetter(i), s)
    assert.equal(colIndex(s), i)
  }
})
