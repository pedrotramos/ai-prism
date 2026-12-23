import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeSpreadsheet } from './blocks.ts'



describe("ch7-sanitizer-contract.qa", () => {
  test('sanitizeSsChart preserves an unrecognized model type instead of substituting bar', () => {
    const workbook = sanitizeSpreadsheet({
      title: 'T',
      sheets: [{
        name: 'S',
        blocks: [{ kind: 'table', columns: [{ header: 'x' }, { header: 'y' }], rows: [['A', 1]] }],
        charts: [{ kind: 'radar', tableBlock: 0, categoryColumn: 0, valueColumns: [1] }],
      }],
    })
    assert.equal(workbook?.sheets[0]?.charts?.[0]?.kind, 'radar')
  })
})
