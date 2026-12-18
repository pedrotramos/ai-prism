// upgradeChartBlock / downgradeChartBlock: v1 chart blocks <-> spec v2. upgrade then downgrade is the identity for the 8 v1 kinds; the
// legacy engine renders v2 through downgrade; any other type has no v1 form.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CHART_KINDS } from './chartValue.ts'
import { CHART_TYPES } from './chartSpec.ts'
import { upgradeChartBlock, downgradeChartBlock } from './chartSpecUpgrade.ts'
import { validateChartSpec } from './chartSpecValidate.ts'

type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any
const pts = (...v: number[]) => v.map((value, i) => ({ label: `c${i + 1}`, value }))
const cat = { type: 'chart', title: 'Receita', series: [{ name: 'A', data: pts(3, 5, 2) }, { name: 'B', data: pts(1, 4, 6) }], xLabel: 'Mês', yLabel: 'R$', caption: 'Fonte: ERP' }

const V1: Record<string, Loose> = {
  bar: { ...cat, chartType: 'bar' },
  line: { ...cat, chartType: 'line' },
  area: { ...cat, chartType: 'area' },
  pie: { type: 'chart', chartType: 'pie', title: 'Parte', series: [{ name: 'A', data: pts(3, 5, 2) }] },
  histogram: { type: 'chart', chartType: 'histogram', series: [{ name: 'n', data: [{ label: '0–5', value: 3 }, { label: '5–10', value: 8 }] }] },
  scatter: { type: 'chart', chartType: 'scatter', title: 'Dispersão', xLabel: 'Preço', yLabel: 'Venda', series: [{ name: 'g1', data: [{ label: '', x: 1, y: 2 }, { label: 'p', x: 2, y: 4 }] }, { name: 'g2', data: [{ label: '', x: 5, y: 1 }] }] },
  heatmap: { type: 'chart', chartType: 'heatmap', title: 'Matriz', rowLabel: 'Região', colLabel: 'Mês', valueLabel: 'Vendas', series: [{ name: 'jan', data: [{ label: 'N', value: 1 }, { label: 'S', value: null }] }, { name: 'fev', data: [{ label: 'N', value: 3 }, { label: 'S', value: 4 }] }] },
  pivot: { type: 'chart', chartType: 'pivot', title: 'Tabela', rowLabel: 'Região', series: [{ name: 'jan', data: [{ label: 'N', value: 1 }, { label: 'S', value: 2 }] }] },
}

test('the table covers the 8 v1 kinds', () => {
  assert.deepEqual(Object.keys(V1).sort(), [...CHART_KINDS].sort())
})

for (const kind of CHART_KINDS) {
  test(`${kind}: upgrade then downgrade is the identity, and the upgraded spec validates with no issue`, () => {
    const block = V1[kind]
    const up = upgradeChartBlock(block)
    assert.ok(up, 'upgraded')
    assert.equal(up.v, 2)
    const r = validateChartSpec(JSON.parse(JSON.stringify(up)), { locale: 'pt-BR' })
    assert.deepEqual(r.issues, [])
    assert.deepEqual(downgradeChartBlock(up), block)
    assert.deepEqual(downgradeChartBlock(r.spec as Loose), block, 'also after validation')
  })
}

test('upgrade maps the v1 fields onto the v2 format', () => {
  const up = upgradeChartBlock(V1.bar) as Loose
  assert.equal(up.type, 'bar')
  assert.deepEqual(up.data, { series: V1.bar.series })
  assert.deepEqual(up.format, { title: 'Receita', caption: 'Fonte: ERP', axes: { x: { title: 'Mês' }, y: { title: 'R$' } } })
  const sc = upgradeChartBlock(V1.scatter) as Loose
  assert.equal(sc.type, 'scatter')
  assert.deepEqual(sc.data.points, [{ x: 1, y: 2, group: 'g1' }, { x: 2, y: 4, group: 'g1', label: 'p' }, { x: 5, y: 1, group: 'g2' }])
  const pv = upgradeChartBlock(V1.pivot) as Loose
  assert.equal(pv.type, 'heatmap')
  assert.equal(pv.format.view, 'pivot')
})

test('a v1 block that is not a chart, or whose kind is unknown, does not upgrade', () => {
  for (const b of [null, 3, 'x', {}, { type: 'table' }, { type: 'chart', chartType: 'radar', series: [] }, { type: 'chart', chartType: 'bar' }, { type: 'chart', chartType: 'bar', series: 'x' }]) {
    assert.equal(upgradeChartBlock(b as Loose), null, JSON.stringify(b))
  }
})

test('downgrade: the 7 chart types with a v1 kind go back; every other type has no v1 form (the legacy engine shows a table)', () => {
  const v1Types = new Set(['bar', 'line', 'area', 'pie', 'heatmap', 'scatter', 'histogram'])
  const series = { series: [{ name: 'A', data: pts(1, 2, 3) }] }
  const data: Record<string, Loose> = { scatter: { points: [{ x: 1, y: 2 }] }, histogram: series }
  for (const t of CHART_TYPES) {
    const out = downgradeChartBlock({ v: 2, type: t, data: data[t] ?? series } as Loose)
    if (v1Types.has(t)) assert.equal(out?.chartType, t)
    else assert.equal(out, null, t)
  }
  // a histogram from raw distributions is binned, so the legacy engine can still draw it
  const h = downgradeChartBlock({ v: 2, type: 'histogram', data: { distributions: [{ name: 'n', values: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }] }, format: { bins: 5 } } as Loose) as Loose
  assert.equal(h.chartType, 'histogram')
  assert.deepEqual(h.series[0].data.map((p: Loose) => p.value), [2, 2, 2, 2, 2])
  assert.equal(downgradeChartBlock({ v: 2, type: 'bar', data: { ref: 'candidate_1' } } as Loose), null, 'an unresolved ref has no series')
})

test('downgrade keeps what v1 can show: a horizontal bar and the formats it has no field for are dropped, not invented', () => {
  const out = downgradeChartBlock({ v: 2, type: 'bar', data: { series: [{ name: 'A', data: pts(1, 2) }] }, format: { orientation: 'horizontal', highlight: { series: ['A'] }, title: 'T' } } as Loose) as Loose
  assert.deepEqual(out, { type: 'chart', chartType: 'bar', title: 'T', series: [{ name: 'A', data: pts(1, 2) }] })
})
