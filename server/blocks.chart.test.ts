// Chart blocks for the W2-9 analysis kinds: Mode 1 (ref to a deterministic
// candidate) and Mode 2 (inline series) must both work for pivot, heatmap,
// scatter and histogram; the native spreadsheet charts accept the kinds the
// .xlsx injection can draw.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractPrismBlocks, buildBlocksInstruction, sanitizeSpreadsheet } from './blocks.ts'

// `any`: loosely-typed fixtures, the tests assert shapes at runtime.
type Json = any

const fence = (obj: Json) => '```prism-block\n' + JSON.stringify(obj) + '\n```'
const one = (obj: Json, cands: Json[] = []) => extractPrismBlocks(`Antes\n${fence(obj)}\nDepois`, cands).blocks

const PIVOT_SERIES = [
  { name: 'Loja', data: [{ label: 'Sul', value: 10 }, { label: 'Norte', value: 4 }] },
  { name: 'Online', data: [{ label: 'Sul', value: 7 }, { label: 'Norte', value: null }] },
]
const CANDIDATES: Json[] = [
  { id: 'candidate_1', chartType: 'pivot', title: 'Receita por região e canal', rowLabel: 'regiao', colLabel: 'canal', valueLabel: 'receita', series: PIVOT_SERIES },
  { id: 'candidate_2', chartType: 'heatmap', title: 'Mapa de calor', rowLabel: 'regiao', colLabel: 'canal', valueLabel: 'receita', series: PIVOT_SERIES },
  { id: 'candidate_3', chartType: 'scatter', title: 'Pedidos vs Receita', xLabel: 'receita', yLabel: 'pedidos', series: [{ name: 'Sul', data: [{ label: '', x: 1, y: 2 }] }] },
  { id: 'candidate_4', chartType: 'histogram', title: 'Distribuição de receita', series: [{ name: 'receita', data: [{ label: '0–10', value: 3 }] }] },
]

test('Mode 1: a ref to each new kind resolves with its series and axis metadata', () => {
  for (const cand of CANDIDATES) {
    const [b] = one({ type: 'chart', ref: cand.id, caption: 'ok' }, CANDIDATES)
    assert.equal(b.type, 'chart')
    assert.equal(b.chartType, cand.chartType)
    assert.equal(b.title, cand.title)
    assert.deepEqual(b.series, cand.series)
    assert.equal(b.caption, 'ok')
    for (const k of ['xLabel', 'yLabel', 'rowLabel', 'colLabel', 'valueLabel']) assert.equal(b[k], cand[k], `${cand.chartType}.${k}`)
  }
})

test('Mode 2: inline pivot and heatmap keep missing cells as null and align rows', () => {
  for (const chartType of ['pivot', 'heatmap']) {
    const [b] = one({ type: 'chart', chartType, title: 'T', rowLabel: 'Região', colLabel: 'Canal', series: PIVOT_SERIES })
    assert.equal(b.chartType, chartType)
    assert.deepEqual(b.series, PIVOT_SERIES)
    assert.equal(b.rowLabel, 'Região')
    assert.equal(b.colLabel, 'Canal')
  }
})

test('Mode 2: inline scatter takes {x,y} points and axis labels', () => {
  const [b] = one({
    type: 'chart',
    chartType: 'scatter',
    title: 'Preço vs volume',
    xLabel: 'Preço',
    yLabel: 'Volume',
    series: [{ name: 'Produtos', data: [{ label: 'A', x: 10, y: 3 }, { x: 'bad', y: 1 }, { x: 12, y: 5 }] }],
  })
  assert.equal(b.chartType, 'scatter')
  assert.deepEqual(b.series, [{ name: 'Produtos', data: [{ label: 'A', x: 10, y: 3 }, { label: '', x: 12, y: 5 }] }])
  assert.equal(b.xLabel, 'Preço')
  assert.equal(b.yLabel, 'Volume')
})

test('Mode 2: inline histogram from raw values is binned on the server', () => {
  const [b] = one({ type: 'chart', chartType: 'histogram', title: 'Idades', series: [{ name: 'Idade', values: [21, 22, 25, 30, 31, 33, 40, 41, 45, 60] }] })
  assert.equal(b.chartType, 'histogram')
  assert.equal(b.series.length, 1)
  assert.equal(b.series[0].data.reduce((a: Json, d: Json) => a + d.value, 0), 10)
  const [pre] = one({ type: 'chart', chartType: 'histogram', series: [{ name: 'Idade', data: [{ label: '20–30', value: 4 }] }] })
  assert.deepEqual(pre.series, [{ name: 'Idade', data: [{ label: '20–30', value: 4 }] }])
})

test('the original kinds are unchanged and unknown kinds (map) are dropped', () => {
  const [bar] = one({ type: 'chart', chartType: 'bar', series: [{ name: 'R', data: [{ label: 'A', value: '3' }, { label: 'B', value: '1' }] }] })
  assert.deepEqual(bar.series, [{ name: 'R', data: [{ label: 'A', value: 3 }, { label: 'B', value: 1 }] }])
  assert.equal(bar.xLabel, undefined)
  const labels = one({ type: 'chart', chartType: 'line', labels: ['2023', '2024', '2025'], series: [{ name: 'S', values: [1, 2, 3] }] })
  assert.deepEqual(labels[0].series, [{ name: 'S', data: [{ label: '2023', value: 1 }, { label: '2024', value: 2 }, { label: '2025', value: 3 }] }])
  assert.deepEqual(one({ type: 'chart', chartType: 'map', series: [{ name: 'R', data: [{ label: 'SP', value: 1 }] }] }), [])
  assert.deepEqual(one({ type: 'chart', ref: 'candidate_99' }, CANDIDATES), [])
})

test('the chart policy teaches the four new chartTypes and their shapes', () => {
  const text = buildBlocksInstruction([], null, { deck: false, spreadsheet: false })
  for (const k of ['pivot', 'heatmap', 'scatter', 'histogram']) assert.ok(text.includes(`"${k}"`), k)
  assert.match(text, /\{"x":/)
  assert.ok(!/mapa geográfico|"map"/.test(text) || /sem mapas|não há mapa/i.test(text))
  const withCands = buildBlocksInstruction(CANDIDATES, null, { deck: false, spreadsheet: false })
  assert.match(withCands, /candidate_3 \(scatter\)/)
})

const ssSpec = (kind: Json) => ({
  title: 'Vendas',
  sheets: [
    {
      name: 'Dados',
      blocks: [
        { kind: 'table', columns: [{ header: 'Preço' }, { header: 'Volume' }, { header: 'Margem' }], rows: [[1, 2, 3], [4, 5, 6]] },
      ],
      charts: [{ kind, title: 'G', tableBlock: 0, categoryColumn: 0, valueColumns: [1, 2] }],
    },
  ],
})

test('spreadsheet native charts accept scatter, histogram and heatmap; unknown kinds fall back to bar', () => {
  for (const kind of ['scatter', 'histogram', 'heatmap', 'bar', 'pie']) {
    const out = sanitizeSpreadsheet(ssSpec(kind))
    assert.equal(out.sheets[0].charts[0].kind, kind, kind)
  }
  assert.equal(sanitizeSpreadsheet(ssSpec('map')).sheets[0].charts[0].kind, 'bar')
})

// ── C1: the server decides the chart form (design-charts.md §5.1, ADR-C1/C2) ──────────────────────────────────────────
// imagem 1: six teams and the model chose a LINE. One extraction call serves all three turn routes.
const IMG1_DATA = [
  { label: 'Palmeiras', value: 19 },
  { label: 'Flamengo', value: 14 },
  { label: 'São Paulo', value: 2 },
  { label: 'Botafogo', value: 1 },
  { label: 'Bragantino', value: 1 },
  { label: 'Bahia', value: 1 },
]
const img1 = (chartType: string, extra: Json = {}) => ({ type: 'chart', chartType, title: 'Títulos nacionais', series: [{ name: 'Títulos', data: IMG1_DATA }], ...extra })
const text = (...objs: Json[]) => objs.map((o) => fence(o)).join('\n\n')
const withFlag = <T>(value: string | undefined, fn: () => T): T => {
  const prev = process.env.CHART_FORM
  if (value === undefined) delete process.env.CHART_FORM
  else process.env.CHART_FORM = value
  try {
    return fn()
  } finally {
    if (prev === undefined) delete process.env.CHART_FORM
    else process.env.CHART_FORM = prev
  }
}

test('C1 img1: Mode 2 line over team names resolves to a bar sorted descending, with formAdjusted', () => {
  const { blocks } = withFlag(undefined, () => extractPrismBlocks(text(img1('line'))))
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].chartType, 'bar')
  assert.deepEqual(blocks[0].series[0].data.map((d: Json) => d.label), ['Palmeiras', 'Flamengo', 'São Paulo', 'Bahia', 'Botafogo', 'Bragantino'])
  assert.deepEqual(blocks[0].formAdjusted, { from: 'line', reason: 'categorical_labels' })
})

test('C1: Mode 1 (a ref to a candidate) goes through the same form decision', () => {
  const cand = { id: 'candidate_1', chartType: 'line', title: 'Títulos', series: [{ name: 'Títulos', data: [...IMG1_DATA].reverse() }] }
  const { blocks } = withFlag(undefined, () => extractPrismBlocks(fence({ type: 'chart', ref: 'candidate_1' }), [cand]))
  assert.equal(blocks[0].chartType, 'bar')
  assert.equal(blocks[0].series[0].data[0].label, 'Palmeiras')
})

test('C1: a single value is not a chart: the block becomes a table', () => {
  const { blocks } = withFlag(undefined, () => extractPrismBlocks(fence({ type: 'chart', chartType: 'bar', title: 'Receita', series: [{ name: 'Receita', data: [{ label: '2024', value: 10 }] }] })))
  assert.equal(blocks[0].type, 'table')
  assert.deepEqual(blocks[0].rows, [['2024', 10]])
})

test('C1: an explicit request in the user text wins when the data fits', () => {
  const explicit = { kind: 'line' as const }
  const { blocks } = withFlag(undefined, () => extractPrismBlocks(text(img1('bar')), [], undefined, [], {}, [], { explicit }))
  assert.equal(blocks[0].chartType, 'line')
  const pie = withFlag(undefined, () => extractPrismBlocks(text(img1('bar')), [], undefined, [], {}, [], { explicit: { kind: 'pie' as const } }))
  assert.equal(pie.blocks[0].chartType, 'pie', '6 parts, all positive: a pie fits')
  const none = withFlag(undefined, () => extractPrismBlocks(text(img1('pie'))))
  assert.equal(none.blocks[0].chartType, 'bar', 'no request: a pie is not drawn')
})

test('C1 dedupe: the same data in two forms keeps ONE chart, drops the twin and counts it', () => {
  const r: Json = withFlag(undefined, () => extractPrismBlocks(`Veja:\n\n${text(img1('bar'), img1('pie'), img1('line'))}\n\nFim.`))
  assert.equal(r.blocks.length, 1)
  assert.equal(r.droppedDuplicateCharts, 2)
  assert.doesNotMatch(r.content, /\{\{block:1\}\}/, 'a dropped duplicate never leaves a placeholder')
  assert.match(r.content, /\{\{block:0\}\}/)
  assert.equal(r.droppedBlocks, 0, 'a duplicate is not a cap drop')
})

test('C1 dedupe: two refs to the same candidate, and pivot+heatmap twins, count as duplicates', () => {
  const series = [{ name: 'Loja', data: [{ label: 'Sul', value: 10 }, { label: 'Norte', value: 4 }] }, { name: 'Online', data: [{ label: 'Sul', value: 7 }, { label: 'Norte', value: null }] }]
  const cands = [{ id: 'candidate_1', chartType: 'bar', title: 'T', series: [{ name: 'Títulos', data: IMG1_DATA }] }]
  const twice: Json = extractPrismBlocks(text({ type: 'chart', ref: 'candidate_1' }, { type: 'chart', ref: 'candidate_1', caption: 'de novo' }), cands)
  assert.equal(twice.blocks.length, 1)
  assert.equal(twice.droppedDuplicateCharts, 1)
  const twins: Json = extractPrismBlocks(text({ type: 'chart', chartType: 'pivot', series }, { type: 'chart', chartType: 'heatmap', series }))
  assert.equal(twins.blocks.length, 1)
  assert.equal(twins.droppedDuplicateCharts, 1)
})

test('C1 dedupe: different data are different charts, and non-chart blocks are never deduped', () => {
  const other = { ...img1('bar'), series: [{ name: 'Títulos', data: IMG1_DATA.map((d) => ({ ...d, value: d.value + 1 })) }] }
  const insight = { type: 'insight', title: 'A', body: 'B' }
  const r: Json = extractPrismBlocks(text(img1('bar'), other, insight, insight))
  assert.deepEqual(r.blocks.map((b: Json) => b.type), ['chart', 'chart', 'insight', 'insight'])
  assert.equal(r.droppedDuplicateCharts, 0)
})

test('C1 CHART_FORM=off keeps the model form and its order, but still dedupes', () => {
  const r: Json = withFlag('off', () => extractPrismBlocks(text(img1('line'), img1('bar'))))
  assert.equal(r.blocks.length, 1)
  assert.equal(r.blocks[0].chartType, 'line')
  assert.equal('formAdjusted' in r.blocks[0], false)
  assert.equal(r.droppedDuplicateCharts, 1)
})

test('C1 CHART_FORM=shadow only logs: the block is the model one, the decision is reported', () => {
  const seen: Json[] = []
  const r: Json = withFlag('shadow', () => extractPrismBlocks(text(img1('line')), [], undefined, [], {}, [], { onChartForm: (e: Json) => seen.push(e) }))
  assert.equal(r.blocks[0].chartType, 'line')
  assert.equal(r.blocks[0].series[0].data[0].label, 'Palmeiras', 'the model order, untouched (it was already given sorted)')
  assert.equal(seen.length, 1)
  assert.deepEqual({ decision: seen[0].decision, from: seen[0].from, to: seen[0].to, explicit: seen[0].explicit, applied: seen[0].applied }, { decision: 'categorical_labels', from: 'line', to: 'bar', explicit: false, applied: false })
})

test('C1 CHART_FORM=on (and unset) enforce, and report the decision as applied', () => {
  for (const v of [undefined, 'on', 'enforce']) {
    const seen: Json[] = []
    const r: Json = withFlag(v, () => extractPrismBlocks(text(img1('line')), [], undefined, [], {}, [], { onChartForm: (e: Json) => seen.push(e) }))
    assert.equal(r.blocks[0].chartType, 'bar', String(v))
    assert.equal(seen[0].applied, true)
  }
})

test('C1: the chart policy carries the form rules and one chart per dataset, and no longer denies maps by name', () => {
  const policy = buildBlocksInstruction([], null, { deck: false, spreadsheet: false })
  assert.match(policy, /um único gráfico por conjunto de dados/i)
  assert.match(policy, /pizza só quando o usuário pedir/i)
  assert.doesNotMatch(policy, /não há mapa geográfico/)
})

test('C1: the deck outline chart guidance carries the same rules', async () => {
  const { DECK_OUTLINE_POLICY } = (await import('./deckHtmlPolicy.ts')) as Json
  assert.match(DECK_OUTLINE_POLICY, /um único gráfico por conjunto de dados/i)
})
