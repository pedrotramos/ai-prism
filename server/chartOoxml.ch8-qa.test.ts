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

const edge = (rows: unknown[][]) => sheetChartSpec({ columns: [{ header: 'Origem' }, { header: 'Destino' }, { header: 'Valor' }], rows }, { kind: 'sankey', categoryColumn: 0, valueColumns: [1, 2] })
const linksOf = (spec: ReturnType<typeof edge>) => (spec?.data as { links: unknown[] }).links

test('sankey preserves numeric-looking text destinations in a sparse edge list (QA r2)', () => {
  const spec = edge([['A', '123', 10], ['B', null, 20]])
  assert.deepEqual(linksOf(spec), [{ from: 's:A', to: 't:123', value: 10 }])
  assert.equal(skippedRows(spec), 1)
})

test('sankey: destinations that are all numeric-looking text are still labels', () => {
  const spec = edge([['A', '123', 10], ['B', '456', 20], ['A', '456', 5]])
  assert.deepEqual(linksOf(spec), [{ from: 's:A', to: 't:123', value: 10 }, { from: 's:B', to: 't:456', value: 20 }, { from: 's:A', to: 't:456', value: 5 }])
  assert.equal(skippedRows(spec), 0)
})

test('sankey: mixed text and numeric destinations are labels, a blank one is skipped and counted', () => {
  const spec = edge([['North', '123', 10], ['South', 456, 20], ['East', 'West', 5], ['Far', null, 7]])
  assert.deepEqual(linksOf(spec), [{ from: 's:North', to: 't:123', value: 10 }, { from: 's:South', to: 't:456', value: 20 }, { from: 's:East', to: 't:West', value: 5 }])
  assert.equal(skippedRows(spec), 1)
})

test('sankey: a matrix of real numbers stays a matrix, with a stray blank cell', () => {
  const spec = edge([['A', 3, 4], ['B', null, 6]])
  assert.deepEqual((linksOf(spec) as Array<{ to: string }>).map((l) => l.to), ['t:Destino', 't:Valor', 't:Valor'])
})
