import test from 'node:test'
import assert from 'node:assert/strict'
import { sheetChartSpec } from './chartOoxml.ts'

test('sankey skips rows without a destination instead of treating the measure as a matrix target', () => {
  const spec = sheetChartSpec(
    {
      columns: [{ header: 'Origem' }, { header: 'Destino' }, { header: 'Valor' }],
      rows: [['A', 'X', 10], ['B', null, 20]],
    },
    { kind: 'sankey', categoryColumn: 0, valueColumns: [1, 2] },
  )

  assert.deepEqual(spec?.data, {
    nodes: [{ id: 's:A', label: 'A' }, { id: 't:X', label: 'X' }],
    links: [{ from: 's:A', to: 't:X', value: 10 }],
  })
})
