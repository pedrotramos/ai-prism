// analyzeSpreadsheet / chartCandidatesFromRows (W2-9): the four new analysis
// kinds (pivot, heatmap, scatter, histogram) next to the original bar/pie/line
// candidates, with deterministic ids the model can reference. Fixture:
// scripts/fixtures/analysis-sales.golden.csv (4 regions x 3 channels x 6
// months, receita/pedidos/desconto_pct measures).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { analyzeSpreadsheet, chartCandidatesFromRows, describeCandidates } from './analysis.ts'

// `any`: loosely-typed fixtures, the tests assert shapes at runtime.
type Json = any

const CSV_PATH = fileURLToPath(new URL('../scripts/fixtures/analysis-sales.golden.csv', import.meta.url))
const CSV = readFileSync(CSV_PATH)
const ROWS = CSV.toString('utf8')
  .trim()
  .split('\n')
  .slice(1)
  .map((l) => {
    const [regiao, canal, mes, receita, pedidos, desconto_pct] = l.split(',')
    return { regiao, canal, mes: Number(mes), receita: Number(receita), pedidos: Number(pedidos), desconto_pct: Number(desconto_pct) }
  })

const byKind = (cands: Json, kind: Json) => cands.filter((c: Json) => c.chartType === kind)

test('emits pivot, heatmap, scatter and histogram candidates after the original ones', () => {
  const { chartCandidates: c } = analyzeSpreadsheet('vendas.csv', CSV)
  for (const kind of ['pivot', 'heatmap', 'scatter', 'histogram']) assert.ok(byKind(c, kind).length >= 1, `${kind} candidate`)
  // the original candidates keep their positions (and so their ids)
  const firstNew = c.findIndex((x) => ['pivot', 'heatmap', 'scatter', 'histogram'].includes(x.chartType))
  assert.equal(firstNew, 15, 'the 15 original candidates come first')
  assert.ok(c.slice(0, 15).every((x) => ['bar', 'pie', 'line'].includes(x.chartType)))
  assert.ok(c.every((x) => !['map', 'geo', 'choropleth'].includes(x.chartType)), 'no geodata kind')
})

test('ids are sequential candidate_N and the result is identical across runs', () => {
  const a = analyzeSpreadsheet('vendas.csv', CSV).chartCandidates
  const b = analyzeSpreadsheet('vendas.csv', CSV).chartCandidates
  assert.deepEqual(a, b)
  a.forEach((c, i) => assert.equal(c.id, `candidate_${i + 1}`))
  assert.equal(new Set(a.map((c) => c.id)).size, a.length)
})

test('pivot: one series per column key, cells are the real sums of the rows', () => {
  const { chartCandidates: c } = analyzeSpreadsheet('vendas.csv', CSV)
  const pivot = byKind(c, 'pivot')[0]
  assert.equal(pivot.rowLabel, 'regiao')
  assert.equal(pivot.colLabel, 'canal')
  assert.equal(pivot.valueLabel, 'receita')
  assert.deepEqual(pivot.series.map((s: Json) => s.name).sort(), ['Loja', 'Online', 'Parceiro'])
  const labels = pivot.series[0].data.map((d: Json) => d.label)
  for (const s of pivot.series) assert.deepEqual(s.data.map((d: Json) => d.label), labels, 'rows aligned across columns')
  const expected = ROWS.filter((r) => r.regiao === 'Sul' && r.canal === 'Online').reduce((a, r) => a + r.receita, 0)
  const cell = pivot.series.find((s: Json) => s.name === 'Online').data.find((d: Json) => d.label === 'Sul').value
  assert.equal(cell, Math.round(expected * 100) / 100)
  const heat = byKind(c, 'heatmap')[0]
  assert.deepEqual(heat.series, pivot.series, 'the heatmap shades the same matrix')
})

test('histogram: every row lands in one bin of the measure', () => {
  const { chartCandidates: c } = analyzeSpreadsheet('vendas.csv', CSV)
  const h = byKind(c, 'histogram')[0]
  assert.equal(h.series.length, 1)
  assert.equal(h.series[0].name, 'receita')
  assert.equal(h.series[0].data.reduce((a: Json, d: Json) => a + d.value, 0), ROWS.length)
  assert.equal(h.series[0].data.length, Math.ceil(Math.log2(ROWS.length)) + 1)
})

test('scatter: x/y points from two measures, grouped by the first dimension', () => {
  const { chartCandidates: c } = analyzeSpreadsheet('vendas.csv', CSV)
  const s = byKind(c, 'scatter')[0]
  assert.equal(s.xLabel, 'receita')
  assert.equal(s.yLabel, 'pedidos')
  assert.deepEqual(s.series.map((x: Json) => x.name).sort(), ['Nordeste', 'Norte', 'Sudeste', 'Sul'])
  const points = s.series.flatMap((x: Json) => x.data)
  assert.equal(points.length, ROWS.length)
  const first = ROWS[0]!
  assert.ok(s.series.find((x: Json) => x.name === first.regiao).data.some((p: Json) => p.x === first.receita && p.y === first.pedidos))
})

test('chartCandidatesFromRows (Genie path) builds the same new kinds with local ids', () => {
  const c = chartCandidatesFromRows('Genie One', ROWS)
  for (const kind of ['pivot', 'heatmap', 'scatter', 'histogram']) assert.ok(byKind(c, kind).length >= 1, kind)
  c.forEach((x, i) => assert.equal(x.id, `c${i + 1}`))
})

test('no new kind from data that cannot support it', () => {
  // one dimension, one measure, 3 rows: no pivot (needs 2 dims), no scatter
  // (needs 2 measures), no histogram (needs >= 10 values)
  const c = chartCandidatesFromRows('x', [
    { regiao: 'Sul', receita: 1 },
    { regiao: 'Norte', receita: 2 },
    { regiao: 'Sul', receita: 3 },
  ])
  assert.deepEqual(c.map((x) => x.chartType), ['bar', 'pie'])
})

test('describeCandidates summarizes the new kinds without dumping every point', () => {
  const { chartCandidates: c } = analyzeSpreadsheet('vendas.csv', CSV)
  const text = describeCandidates(c)
  const scatterLine = text.split('\n').find((l: Json) => l.includes('(scatter)'))
  assert.match(scatterLine, /72 pontos/)
  const pivotLine = text.split('\n').find((l: Json) => l.includes('(pivot)'))
  assert.match(pivotLine, /4 linhas × 3 colunas/)
  assert.ok(text.length < 6000)
})

// ---- geo descriptors (charts C4, design-charts §R.7): the server says the data is geographic and how it matches; the model picks the chart ----

const UF_SIGLAS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO']
const ufRows = UF_SIGLAS.map((uf, i) => ({ uf, receita: 1000 + i * 37, pedidos: 10 + i }))

test('a Genie-style UF table yields a candidate with a geo descriptor; its chartType stays the model-neutral bar', () => {
  const c = chartCandidatesFromRows('genie', ufRows)
  const withGeo = c.filter((x: Json) => x.geo)
  assert.ok(withGeo.length >= 1, 'a candidate carries geo')
  const g = withGeo[0].geo
  assert.equal(withGeo[0].chartType, 'bar')
  assert.equal(g.kind, 'regions')
  assert.equal(g.layer, 'br-uf')
  assert.equal(g.matched, 27)
  assert.equal(g.total, 27)
  assert.match(g.file, /^br-uf\.[0-9a-f]{10}\.json$/)
  assert.equal(g.rows.length, 27)
  assert.deepEqual(g.rows.find((r: Json) => r[0] === 'BR-SP'), ['BR-SP', 1000 + 24 * 37])
  assert.ok(c.every((x: Json) => x.chartType !== 'choropleth' && x.chartType !== 'pointmap'), 'the model picks the type, not the server')
})

test('the 27 UFs are a dimension although they exceed the 20-category cap; the bar series keeps the bar limit (30)', () => {
  const bar = chartCandidatesFromRows('genie', ufRows).find((x: Json) => x.geo)
  assert.equal(bar.series[0].data.length, 27)
})

test('UF names and country names match too; a region name like Sudeste does not', () => {
  const names = chartCandidatesFromRows('g', [['São Paulo', 5], ['Minas Gerais', 4], ['Bahia', 3], ['Paraná', 2]].map(([estado, v]) => ({ estado, receita: v })))
  assert.equal(names.find((x: Json) => x.geo)?.geo.layer, 'br-uf')
  const countries = chartCandidatesFromRows('g', [['Brasil', 5], ['Argentina', 4], ['Chile', 3], ['Peru', 2]].map(([pais, v]) => ({ pais, vendas: v })))
  assert.equal(countries.find((x: Json) => x.geo)?.geo.layer, 'world')
  const { chartCandidates } = analyzeSpreadsheet('vendas.csv', CSV)
  assert.ok(chartCandidates.every((x: Json) => !x.geo), 'regiao (Sudeste, Sul…) is not geography the map layers know')
})

test('unmatched labels are not in geo.rows and are counted', () => {
  const rows = [...ufRows.slice(0, 9), { uf: 'Narnia', receita: 5, pedidos: 1 }]
  const g = chartCandidatesFromRows('g', rows).find((x: Json) => x.geo).geo
  assert.equal(g.matched, 9)
  assert.equal(g.total, 10)
  assert.equal(g.rows.length, 9)
})

test('distinct labels that resolve to one region keep the first label value without summing', () => {
  const rows = [...ufRows, { uf: 'São Paulo', receita: 5000, pedidos: 1 }]
  const g = chartCandidatesFromRows('g', rows).find((x: Json) => x.geo).geo
  assert.deepEqual(g.rows.find((r: Json) => r[0] === 'BR-SP'), ['BR-SP', 1000 + 24 * 37])
})

test('the first label owns the key whichever it is: São Paulo before SP keeps São Paulo, the alias is dropped and counted', () => {
  const rows = [{ uf: 'São Paulo', receita: 5000, pedidos: 1 }, ...ufRows.filter((r) => r.uf !== 'SP'), { uf: 'SP', receita: 1888, pedidos: 1 }]
  const g = chartCandidatesFromRows('g', rows).find((x: Json) => x.geo).geo
  assert.deepEqual(g.rows.find((r: Json) => r[0] === 'BR-SP'), ['BR-SP', 5000])
  assert.equal(g.rows.filter((r: Json) => r[0] === 'BR-SP').length, 1)
  assert.equal(g.rows.length, 27)
  assert.equal(g.collisions, 1)
})

test('an exact repeat of one label is the pivot rule: summed once into that label, no collision', () => {
  const rows = [...ufRows, { uf: 'SP', receita: 10, pedidos: 1 }]
  const g = chartCandidatesFromRows('g', rows).find((x: Json) => x.geo).geo
  assert.deepEqual(g.rows.find((r: Json) => r[0] === 'BR-SP'), ['BR-SP', 1000 + 24 * 37 + 10])
  assert.ok(!g.collisions)
})

test('a column under 80% geographic gets no descriptor', () => {
  const rows = [...ufRows.slice(0, 3), ...['Foo', 'Bar', 'Baz', 'Qux'].map((uf, i) => ({ uf, receita: i + 1, pedidos: 1 }))]
  assert.ok(chartCandidates(rows).every((x: Json) => !x.geo))
})
const chartCandidates = (rows: Json) => chartCandidatesFromRows('g', rows)

test('lat/lng columns yield a points descriptor with the value and the label', () => {
  const rows = [
    { cidade: 'São Paulo', lat: -23.55, lng: -46.63, vendas: 10 },
    { cidade: 'Rio', lat: -22.9, lng: -43.17, vendas: 7 },
    { cidade: 'Salvador', lat: -12.97, lng: -38.5, vendas: 5 },
  ]
  const c = chartCandidates(rows).filter((x: Json) => x.geo?.kind === 'points')
  assert.equal(c.length, 1)
  assert.deepEqual(c[0].geo.rows[0], [-23.55, -46.63, 10, 'São Paulo'])
  assert.equal(c[0].geo.rows.length, 3)
})

test('lat/lng out of range or the wrong way round get no descriptor', () => {
  const rows = [{ lat: 123, lng: -46, v: 1 }, { lat: 10, lng: 400, v: 2 }, { lat: 11, lng: 5, v: 3 }]
  assert.ok(chartCandidates(rows).every((x: Json) => x.geo?.kind !== 'points'))
})

test('describeCandidates tells the model a map is possible, without the rows', () => {
  const text = describeCandidates(chartCandidatesFromRows('g', ufRows).map((c: Json, i: number) => ({ ...c, id: `candidate_${i + 1}` })))
  assert.match(text, /mapa/i)
  assert.ok(!text.includes('BR-SP'))
})
