import test from 'node:test'
import assert from 'node:assert/strict'
import { sheetChartSpec, skippedRows } from './chartOoxml.ts'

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

test('sankey: edge-list vs matrix is decided by the table, and skipped rows are counted', () => {
  const t = (rows: unknown[][]) => sheetChartSpec({ columns: [{ header: 'Origem' }, { header: 'Destino' }, { header: 'Valor' }], rows }, { kind: 'sankey', categoryColumn: 0, valueColumns: [1, 2] })
  // all-but-one destination missing is still an edge list
  assert.deepEqual((t([['A', 'X', 10], ['B', null, 20], ['C', null, 5]])?.data as { links: unknown[] }).links, [{ from: 's:A', to: 't:X', value: 10 }])
  assert.equal(skippedRows(t([['A', 'X', 10], ['B', null, 20], ['C', '', 5]])), 2)
  assert.equal(skippedRows(t([['A', 'X', 10]])), 0)
  // no text anywhere in the first value column: a matrix, as before
  const m = t([['A', 3, 4]])?.data as { links: Array<{ to: string }> }
  assert.deepEqual(m.links.map((l) => l.to), ['t:Destino', 't:Valor'])
})
