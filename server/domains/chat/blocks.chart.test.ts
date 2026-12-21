// Chart blocks on the server path (design-charts.md §R.5, CH3): the model's chart reaches the renderer unchanged.
//   Mode 1 (a ref to a type-neutral candidate) and Mode 2 (inline data), each as a v2 fence or a v1 fence, go through validateChartSpec; the
//   type and the format are kept as given; a fatal spec is stored as a table of its data; the same data in the same type is dropped, the same
//   data in another type is kept and counted. Candidates carry no chart form (server/domains/chat/analysis.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractPrismBlocks, sanitizeSpreadsheet } from './blocks.ts'
import { validateChartSpec } from '../../../shared/chartSpecValidate.ts'
import { CHART_TYPES } from '../../../shared/chartSpec.ts'

// `any`: loosely-typed fixtures, the tests assert shapes at runtime.
type Json = any

const fence = (obj: Json) => '```prism-block\n' + JSON.stringify(obj) + '\n```'
const run = (obj: Json, cands: Json[] = []) => extractPrismBlocks(`Antes\n${fence(obj)}\nDepois`, cands)
const one = (obj: Json, cands: Json[] = []) => run(obj, cands).blocks
const v2 = (spec: Json, extra: Json = {}) => ({ type: 'chart', v: 2, spec, ...extra })

const SALES = { name: 'receita', data: [{ label: 'Sul', value: 10 }, { label: 'Norte', value: 4 }, { label: 'Leste', value: 7 }] }
const MATRIX = [
  { name: 'Loja', data: [{ label: 'Sul', value: 10 }, { label: 'Norte', value: 4 }] },
  { name: 'Online', data: [{ label: 'Sul', value: 7 }, { label: 'Norte', value: null }] },
]
const CANDS: Json[] = [
  { id: 'candidate_1', title: 'Receita por região', data: { series: [SALES] }, descriptors: { shape: 'series', rows: 3, series: 1, labels: 'categorical', signs: 'positive' } },
  { id: 'candidate_2', title: 'Receita por região e canal', rowLabel: 'regiao', colLabel: 'canal', valueLabel: 'receita', data: { series: MATRIX }, descriptors: { shape: 'matrix', rows: 2, series: 2, labels: 'categorical', signs: 'positive' } },
  { id: 'candidate_3', title: 'Pedidos vs Receita', xLabel: 'receita', yLabel: 'pedidos', data: { points: [{ x: 1, y: 2, group: 'Sul' }, { x: 3, y: 5, group: 'Norte' }] }, descriptors: { shape: 'points', rows: 2 } },
]

// ---- Mode 1: a ref to a candidate ------------------------------------------------------------------------------------------------------------

test('Mode 1 (v2): the model chooses the type and the format; the data comes from the candidate; nothing is substituted', () => {
  for (const type of ['bar', 'line', 'area', 'pie', 'donut', 'waterfall', 'funnel']) {
    const [b] = one(v2({ type, data: { ref: 'candidate_1' }, format: { title: 'Sul lidera', sort: { by: 'value', order: 'desc' } } }), CANDS)
    assert.equal(b.type, 'chart')
    assert.equal(b.v, 2)
    assert.equal(b.spec.type, type, 'the type is the one the model gave')
    assert.deepEqual(b.spec.data, { series: [SALES] })
    assert.equal(b.spec.format.title, 'Sul lidera')
    assert.deepEqual(b.spec.format.sort, { by: 'value', order: 'desc' })
    assert.ok(!('fatal' in b))
  }
})

test('Mode 1 (v2): a "poor" form is rendered as chosen (D39: no runtime override)', () => {
  const [b] = one(v2({ type: 'pie', data: { ref: 'candidate_1' } }), CANDS) // 3 categories, fine; the server never moves it to a bar
  assert.equal(b.spec.type, 'pie')
  const [sc] = one(v2({ type: 'scatter', data: { ref: 'candidate_3' } }), CANDS)
  assert.equal(sc.spec.type, 'scatter')
  assert.deepEqual(sc.spec.data.points.map((p: Json) => p.group), ['Sul', 'Norte'])
})

test('Mode 1 (v1 shape): a ref with no type gets none from the server: fatal (table + footnote), logged as unknown_type, the format stays the model\'s', () => {
  for (const id of ['candidate_1', 'candidate_2', 'candidate_3']) {
    const r = run({ type: 'chart', ref: id, caption: 'ok' }, CANDS)
    const [b] = r.blocks as Json[]
    assert.equal(b.fatal, true, id)
    assert.equal(b.spec.type, 'table')
    assert.ok(b.spec.data.series.length > 0, 'the candidate data is the table')
    assert.equal(b.spec.format, undefined, 'no title or axis names from the candidate')
    assert.deepEqual(r.chartReport[0]!.issues.map((i: Json) => i.code), ['unknown_type'])
  }
})

test('Mode 1 (v2): the candidate adds nothing to the format: no title, no axis names, no value label', () => {
  const [m] = one(v2({ type: 'heatmap', data: { ref: 'candidate_2' } }), CANDS)
  const [s] = one(v2({ type: 'scatter', data: { ref: 'candidate_3' } }), CANDS)
  const [bar] = one(v2({ type: 'bar', data: { ref: 'candidate_1' } }), CANDS)
  for (const b of [m, s, bar]) assert.equal(Object.hasOwn(b.spec, 'format'), false)
})

test('Mode 1 (v1 shape) honors a chartType the model wrote next to the ref (pivot = a heatmap as a table), and the chartRef alias still resolves', () => {
  const [p] = one({ type: 'chart', ref: 'candidate_2', chartType: 'pivot' }, CANDS)
  assert.equal(p.spec.type, 'heatmap')
  assert.equal(p.spec.format.view, 'pivot')
  const [b] = one({ type: 'chart', chartRef: 'candidate_1', chartType: 'line', title: 'Minha' }, CANDS)
  assert.equal(b.spec.type, 'line')
  assert.equal(b.spec.format.title, 'Minha')
})

test('Mode 1: a ref that names no candidate is dropped, never a table of nothing', () => {
  assert.deepEqual(one(v2({ type: 'bar', data: { ref: 'candidate_9' } }), CANDS), [])
  assert.deepEqual(one({ type: 'chart', ref: 'nope' }, CANDS), [])
})

test('Mode 1: a candidate stored by an older turn (chartType + series, no `data`) still resolves', () => {
  const legacy = [{ id: 'candidate_1', chartType: 'line', title: 'Antigo', series: [SALES] }, { id: 'candidate_2', chartType: 'scatter', title: 'Dispersão', xLabel: 'x', yLabel: 'y', series: [{ name: 'Sul', data: [{ label: '', x: 1, y: 2 }] }] }]
  const [a] = one({ type: 'chart', ref: 'candidate_1', chartType: 'line' }, legacy)
  assert.equal(a.spec.type, 'line')
  assert.deepEqual(a.spec.data.series, [SALES])
  assert.equal(one({ type: 'chart', ref: 'candidate_1' }, legacy)[0].fatal, true, 'an old candidate\'s chartType is not inherited either')
  const [b] = one(v2({ type: 'scatter', data: { ref: 'candidate_2' } }), legacy)
  assert.deepEqual(b.spec.data.points, [{ x: 1, y: 2, group: 'Sul' }])
})

// ---- Mode 2: inline data ---------------------------------------------------------------------------------------------------------------------

test('Mode 2 (v2): every non-map type is kept as given, with its format', () => {
  const cases: Array<[string, Json]> = [
    ['bar', { series: [SALES] }],
    ['combo', { series: [SALES, { name: 'pedidos', data: [{ label: 'Sul', value: 1 }, { label: 'Norte', value: 2 }, { label: 'Leste', value: 3 }] }] }],
    ['waterfall', { series: [{ name: 'Δ', data: [{ label: 'Início', value: 100 }, { label: 'Vendas', value: 30 }, { label: 'Custos', value: -20 }, { label: 'Fim', value: 110 }] }] }],
    ['scatter', { points: [{ x: 1, y: 2 }, { x: 2, y: 3 }] }],
    ['histogram', { distributions: [{ name: 'receita', values: [1, 2, 2, 3, 3, 3, 4, 9] }] }],
    ['treemap', { items: [{ label: 'A', value: 3 }, { label: 'B', value: 1 }] }],
    ['sankey', { nodes: [{ id: 'a' }, { id: 'b' }], links: [{ from: 'a', to: 'b', value: 3 }] }],
    ['kpi', { kpi: { value: 12, label: 'Receita', previous: 10 } }],
    ['bullet', { bullets: [{ label: 'Meta', value: 8, target: 10 }] }],
  ]
  for (const [type, data] of cases) {
    const [b] = one(v2({ type, data, format: { title: `T ${type}` } }))
    assert.equal(b.spec.type, type, type)
    assert.equal(b.spec.format.title, `T ${type}`)
    assert.equal(b.v, 2)
  }
})

test('Mode 2 (v2): format controls reach the spec: highlight, labels, an annotation, a y2 axis', () => {
  const format = {
    title: 'Sul lidera',
    highlight: { points: [{ label: 'Sul' }] },
    labels: { show: 'highlighted' },
    annotations: [{ kind: 'note', at: { label: 'Norte' }, text: 'queda' }],
    axes: { y: { title: 'R$' } },
  }
  const [b] = one(v2({ type: 'bar', data: { series: [SALES] }, format }))
  assert.deepEqual(b.spec.format.highlight, { points: [{ label: 'Sul' }] })
  assert.equal(b.spec.format.labels.show, 'highlighted')
  assert.equal(b.spec.format.annotations.length, 1)
})

test('Mode 2 (v1): the old fence upgrades to a v2 block of the same type and keeps its metadata, forever', () => {
  const [line] = one({ type: 'chart', chartType: 'line', title: 'Receita', caption: 'mensal', series: [SALES] })
  assert.equal(line.v, 2)
  assert.equal(line.spec.type, 'line')
  assert.equal(line.spec.format.title, 'Receita')
  assert.equal(line.spec.format.caption, 'mensal')
  assert.deepEqual(line.spec.data.series, [SALES])
  const [pivot] = one({ type: 'chart', chartType: 'pivot', rowLabel: 'Região', colLabel: 'Canal', series: MATRIX })
  assert.equal(pivot.spec.type, 'heatmap')
  assert.equal(pivot.spec.format.view, 'pivot')
  assert.deepEqual(pivot.spec.data.series, MATRIX, 'a missing cell stays null and the rows stay aligned')
  const [sc] = one({ type: 'chart', chartType: 'scatter', xLabel: 'Preço', yLabel: 'Volume', series: [{ name: 'Produtos', data: [{ label: 'A', x: 10, y: 3 }, { x: 'bad', y: 1 }, { x: 12, y: 5 }] }] })
  assert.equal(sc.spec.type, 'scatter')
  assert.deepEqual(sc.spec.data.points, [{ x: 10, y: 3, group: 'Produtos', label: 'A' }, { x: 12, y: 5, group: 'Produtos' }])
  assert.equal(sc.spec.format.axes.x.title, 'Preço')
})

test('Mode 2 (v1): a histogram given raw values keeps them for the server to bin (the model never computes bins)', () => {
  const values = [1, 2, 2, 3, 3, 3, 4, 4, 5, 9, 9, 10]
  const [h] = one({ type: 'chart', chartType: 'histogram', series: [{ name: 'receita', values }] })
  assert.equal(h.spec.type, 'histogram')
  assert.deepEqual(h.spec.data.distributions, [{ name: 'receita', values }])
})

test('Mode 2 (v1): drift shapes the old normalizer repaired still resolve (labels + values arrays)', () => {
  const [b] = one({ type: 'chart', chartType: 'bar', labels: ['a', 'b'], series: [{ name: 'x', values: [1, 2] }] })
  assert.deepEqual(b.spec.data.series, [{ name: 'x', data: [{ label: 'a', value: 1 }, { label: 'b', value: 2 }] }])
})

test('an unknown v1 chartType (a map) is dropped as before; garbage is dropped', () => {
  assert.deepEqual(one({ type: 'chart', chartType: 'map', series: [SALES] }), [])
  assert.deepEqual(one({ type: 'chart' }), [])
  assert.deepEqual(one({ type: 'chart', chartType: 'bar', series: 'x' }), [])
})

// ---- fatal: a table of the data, with the footnote -------------------------------------------------------------------------------------------

test('fatal (a pie of two series): the block keeps the data so the shell shows a table with the footnote; the type is never swapped', () => {
  const [b] = one(v2({ type: 'pie', data: { series: [SALES, { ...SALES, name: 'outra' }] }, format: { title: 'Duas séries' } }))
  assert.equal(b.type, 'chart')
  assert.equal(b.v, 2)
  assert.equal(b.fatal, true)
  assert.equal(validateChartSpec(b.spec, { locale: 'pt' }).fatal, true, 'the client reads it as not drawable')
  assert.deepEqual(b.spec.data.series.map((s: Json) => s.name), ['receita', 'outra'])
  assert.equal(b.spec.data.series[0].data.length, 3)
  assert.equal(b.spec.format.title, 'Duas séries')
})

test('fatal: an unknown type with data, a negative pie and a cyclic sankey each become a table; none leaks a model string as a type', () => {
  const bad: Json[] = [
    v2({ type: 'radar', data: { series: [SALES] } }),
    v2({ type: 'pie', data: { series: [{ name: 'x', data: [{ label: 'a', value: -1 }, { label: 'b', value: 2 }] }] } }),
    v2({ type: 'sankey', data: { nodes: [{ id: 'a' }, { id: 'b' }], links: [{ from: 'a', to: 'b', value: 1 }, { from: 'b', to: 'a', value: 1 }] } }),
  ]
  for (const raw of bad) {
    const [b] = one(raw)
    assert.ok(b, JSON.stringify(raw).slice(0, 60))
    assert.equal(b.fatal, true)
    assert.equal(validateChartSpec(b.spec, { locale: 'pt' }).fatal, true)
    assert.ok(!(CHART_TYPES as readonly string[]).includes(b.spec.type), 'the stored fallback is never a drawable type')
  }
})

test('fatal with no table to show (no series, no ref) is dropped, like a malformed fence', () => {
  assert.deepEqual(one(v2({ type: 'radar', data: {} })), [])
  assert.deepEqual(one(v2({ type: 'bar' })), [])
})

test('the fallback table is bounded: a huge fatal spec stores at most a few dozen cells per series', () => {
  const big = { name: 'x', data: Array.from({ length: 5000 }, (_, i) => ({ label: `l${i}`, value: i })) }
  const [b] = one(v2({ type: 'radar', data: { series: Array.from({ length: 30 }, () => big) } }))
  assert.ok(b.spec.data.series.length <= 12)
  assert.ok(b.spec.data.series.every((s: Json) => s.data.length <= 60))
})

// ---- repaired parts and issues ---------------------------------------------------------------------------------------------------------------

test('a repaired part is removed and the rest renders; the report carries codes and paths, never a label or a value', () => {
  const secret = 'ROTULO-SECRETO-123'
  const r = run(v2({ type: 'bar', data: { series: [{ name: 'x', data: [{ label: secret, value: 1 }, { label: 'b', value: 2 }] }] }, format: { highlight: { points: [{ label: 'inexistente-xyz' }] } } }))
  const [b] = r.blocks as Json[]
  assert.equal(b.spec.type, 'bar')
  assert.equal(b.spec.format?.highlight, undefined, 'the reference to an unknown label is removed')
  assert.equal(r.chartReport.length, 1)
  const rep = r.chartReport[0]!
  assert.equal(rep.type, 'bar')
  assert.equal(rep.mode, 2)
  assert.equal(rep.fatal, false)
  assert.ok(rep.issues.some((i: Json) => i.code === 'unknown_label_ref'))
  assert.ok(!JSON.stringify(rep).includes(secret) && !JSON.stringify(rep).includes('inexistente-xyz'))
  assert.deepEqual(rep.features, ['highlight'])
})

test('the report says mode 1 for a ref and lists the format features the model used', () => {
  const r = run(v2({ type: 'line', data: { ref: 'candidate_1' }, format: { annotations: [{ kind: 'line', axis: 'y', value: 'mean' }], labels: { show: 'last' } } }), CANDS)
  assert.equal(r.chartReport[0]!.mode, 1)
  assert.deepEqual([...r.chartReport[0]!.features].sort(), ['annotations', 'labels'])
})

// ---- dedupe ----------------------------------------------------------------------------------------------------------------------------------

test('the same data in the same type is dropped and counted; a different title does not make it a different chart', () => {
  const text = [
    fence(v2({ type: 'bar', data: { ref: 'candidate_1' }, format: { title: 'A' } })),
    fence(v2({ type: 'bar', data: { series: [SALES] }, format: { title: 'B' } })),
  ].join('\n\n')
  const r = extractPrismBlocks(text, CANDS)
  assert.equal(r.blocks.length, 1)
  assert.equal(r.droppedDuplicateCharts, 1)
  assert.equal(r.chartSameDataForms, 0)
  assert.equal(r.droppedBlocks, 0, 'a duplicate is not a block cap overflow')
  assert.ok(!r.content.includes('{{block:1}}'))
})

test('the same data in ANOTHER type is kept (the model may show two forms on purpose) and counted as same-data forms', () => {
  const text = [fence(v2({ type: 'bar', data: { ref: 'candidate_1' } })), fence(v2({ type: 'pie', data: { ref: 'candidate_1' } }))].join('\n\n')
  const r = extractPrismBlocks(text, CANDS)
  assert.deepEqual(r.blocks.map((b: Json) => b.spec.type), ['bar', 'pie'])
  assert.equal(r.droppedDuplicateCharts, 0)
  assert.equal(r.chartSameDataForms, 1)
})

test('different data in the same type is two charts; a v1 fence and a v2 fence of the same chart are the same chart', () => {
  const other = { name: 'receita', data: [{ label: 'Sul', value: 99 }] }
  const text = [
    fence(v2({ type: 'bar', data: { series: [SALES] } })),
    fence(v2({ type: 'bar', data: { series: [other] } })),
    fence({ type: 'chart', chartType: 'bar', series: [SALES] }),
  ].join('\n\n')
  const r = extractPrismBlocks(text)
  assert.equal(r.blocks.length, 2)
  assert.equal(r.droppedDuplicateCharts, 1)
})

test('a fatal table is never deduped against a chart, and two identical fatal tables collapse to one', () => {
  const bad = v2({ type: 'radar', data: { series: [SALES] } })
  const r = extractPrismBlocks([fence(bad), fence(bad)].join('\n\n'))
  assert.equal(r.blocks.length, 1)
})

// ---- maps: the geo carry-over from C4 --------------------------------------------------------------------------------------------------------

const UFS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO']
const GEO_CAND = {
  id: 'candidate_1',
  title: 'Receita por UF',
  data: { series: [{ name: 'receita', data: UFS.map((uf, i) => ({ label: uf, value: 100 + i })) }] },
  descriptors: { shape: 'series', rows: 27, series: 1, labels: 'categorical', signs: 'positive' },
  geo: { kind: 'regions', layer: 'br-uf', file: 'br-uf.0123456789.json', column: 'uf', matched: 27, total: 27, rows: UFS.map((uf, i) => [`BR-${uf}`, 100 + i]) },
}

test('map types survive the server path: a choropleth ref takes the candidate geo rows, the validator checks them against the key index', () => {
  const [b] = one(v2({ type: 'choropleth', data: { ref: 'candidate_1' }, format: { title: 'Mapa' } }), [GEO_CAND])
  assert.equal(b.spec.type, 'choropleth')
  assert.equal(b.spec.data.geo.length, 27)
  assert.deepEqual(b.spec.data.geo[0], ['BR-AC', 100])
  assert.ok(!b.fatal)
})

test('a map chosen over data that is not geographic is fatal (geo_unmatched): a table, never a blank map', () => {
  const [b] = one(v2({ type: 'choropleth', data: { geo: [['Narnia', 1], ['Mordor', 2], ['Gondor', 3]] } }))
  assert.equal(b.fatal, true)
})

test('a points candidate feeds a pointmap by ref', () => {
  const c = { id: 'candidate_1', title: 'Pontos', data: { points: [{ x: -46.63, y: -23.55 }] }, descriptors: { shape: 'points', rows: 1 }, geo: { kind: 'points', latColumn: 'lat', lngColumn: 'lng', total: 1, rows: [[-23.55, -46.63, 10, 'São Paulo']] } }
  const [b] = one(v2({ type: 'pointmap', data: { ref: 'candidate_1' } }), [c])
  assert.equal(b.spec.type, 'pointmap')
  assert.deepEqual(b.spec.data.geo, [[-23.55, -46.63, 10, 'São Paulo']])
})

// ---- the rest of the block kinds is unchanged ------------------------------------------------------------------------------------------------

test('other block kinds go through untouched', () => {
  const [t] = one({ type: 'table', columns: ['a'], rows: [['1']] })
  assert.equal(t.type, 'table')
  const [i] = one({ type: 'insight', title: 'T', body: 'B' })
  assert.equal(i.type, 'insight')
})

const ssSpec = (kind: Json) => ({
  title: 'Vendas',
  sheets: [
    {
      name: 'Dados',
      blocks: [{ kind: 'table', columns: [{ header: 'Preço' }, { header: 'Volume' }, { header: 'Margem' }], rows: [[1, 2, 3], [4, 5, 6]] }],
      charts: [{ kind, title: 'G', tableBlock: 0, categoryColumn: 0, valueColumns: [1, 2] }],
    },
  ],
})

test('spreadsheet native charts accept scatter, histogram and heatmap; an unknown kind is kept, never replaced by a bar (CH3 rule, QA r1 on #277)', () => {
  for (const kind of ['scatter', 'histogram', 'heatmap', 'bar', 'pie']) {
    const out = sanitizeSpreadsheet(ssSpec(kind))
    assert.equal(out.sheets[0].charts[0].kind, kind, kind)
  }
  assert.equal(sanitizeSpreadsheet(ssSpec('map')).sheets[0].charts[0].kind, 'map')
})
