import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { analyzeSpreadsheet, chartCandidatesFromRows, describeCandidates } from './analysis.ts'
import { extractPrismBlocks } from './blocks.ts'

// analyzeSpreadsheet / chartCandidatesFromRows (W2-9): the four new analysis
// kinds (pivot, heatmap, scatter, histogram) next to the original bar/pie/line
// candidates, with deterministic ids the model can reference. Fixture:
// scripts/fixtures/analysis-sales.golden.csv (4 regions x 3 channels x 6
// months, receita/pedidos/desconto_pct measures).

// `any`: loosely-typed fixtures, the tests assert shapes at runtime.
type Json = any

const CSV_PATH = fileURLToPath(new URL('../../../scripts/fixtures/analysis-sales.golden.csv', import.meta.url))
const CSV = readFileSync(CSV_PATH)
const ROWS = CSV.toString('utf8')
  .trim()
  .split('\n')
  .slice(1)
  .map((l) => {
    const [regiao, canal, mes, receita, pedidos, desconto_pct] = l.split(',')
    return { regiao, canal, mes: Number(mes), receita: Number(receita), pedidos: Number(pedidos), desconto_pct: Number(desconto_pct) }
  })

const byShape = (cands: Json, shape: Json) => cands.filter((c: Json) => c.descriptors?.shape === shape)
const seriesOf = (c: Json) => c.data.series

// Type-neutral candidates (design-charts §R.5, D39): a dataset plus descriptors, never a chart form. The model picks the type.
test('candidates carry no chart form: no chartType, no pie twin, one matrix instead of a pivot plus a heatmap', () => {
  const { chartCandidates: c } = analyzeSpreadsheet('vendas.csv', CSV)
  assert.ok(c.length > 0)
  for (const x of c) {
    assert.equal('chartType' in x, false, `${x.id} carries no chartType`)
    assert.ok(x.data && (x.data.series || x.data.points), `${x.id} carries ChartData`)
    assert.ok(x.descriptors?.shape, `${x.id} carries a shape descriptor`)
  }
  const titles = c.map((x: Json) => x.title)
  assert.ok(!titles.some((t: string) => /^Distribuição de .* por /.test(t)), 'the pie twin is gone')
  assert.ok(!titles.some((t: string) => /^Mapa de calor/.test(t)), 'the heatmap twin of the pivot is gone')
  assert.equal(byShape(c, 'matrix').length, 2, 'one matrix per dimension pair (was a pivot and a heatmap each)')
  for (const shape of ['series', 'matrix', 'bins', 'points']) assert.ok(byShape(c, shape).length >= 1, `${shape} candidate`)
  assert.ok(c.every((x: Json) => !['map', 'geo', 'choropleth'].includes(x.chartType)), 'no geodata kind')
})

test('ids are sequential candidate_N and the result is identical across runs', () => {
  const a = analyzeSpreadsheet('vendas.csv', CSV).chartCandidates
  const b = analyzeSpreadsheet('vendas.csv', CSV).chartCandidates
  assert.deepEqual(a, b)
  a.forEach((c, i) => assert.equal(c.id, `candidate_${i + 1}`))
  assert.equal(new Set(a.map((c) => c.id)).size, a.length)
})

test('matrix: one series per column key, cells are the real sums of the rows', () => {
  const { chartCandidates: c } = analyzeSpreadsheet('vendas.csv', CSV)
  const m = byShape(c, 'matrix')[0]
  assert.equal(m.rowLabel, 'regiao')
  assert.equal(m.colLabel, 'canal')
  assert.equal(m.valueLabel, 'receita')
  assert.deepEqual(seriesOf(m).map((s: Json) => s.name).sort(), ['Loja', 'Online', 'Parceiro'])
  const labels = seriesOf(m)[0].data.map((d: Json) => d.label)
  for (const s of seriesOf(m)) assert.deepEqual(s.data.map((d: Json) => d.label), labels, 'rows aligned across columns')
  const expected = ROWS.filter((r) => r.regiao === 'Sul' && r.canal === 'Online').reduce((a, r) => a + r.receita, 0)
  const cell = seriesOf(m).find((s: Json) => s.name === 'Online').data.find((d: Json) => d.label === 'Sul').value
  assert.equal(cell, Math.round(expected * 100) / 100)
  assert.deepEqual(m.descriptors, { shape: 'matrix', rows: 4, series: 3, labels: 'categorical', signs: 'positive' })
})

test('bins: every row lands in one bin of the measure', () => {
  const { chartCandidates: c } = analyzeSpreadsheet('vendas.csv', CSV)
  const h = byShape(c, 'bins')[0]
  assert.equal(seriesOf(h).length, 1)
  assert.equal(seriesOf(h)[0].name, 'receita')
  assert.equal(seriesOf(h)[0].data.reduce((a: Json, d: Json) => a + d.value, 0), ROWS.length)
  assert.equal(seriesOf(h)[0].data.length, Math.ceil(Math.log2(ROWS.length)) + 1)
})

test('points: x/y points from two measures, grouped by the first dimension', () => {
  const { chartCandidates: c } = analyzeSpreadsheet('vendas.csv', CSV)
  const s = byShape(c, 'points')[0]
  assert.equal(s.xLabel, 'receita')
  assert.equal(s.yLabel, 'pedidos')
  assert.deepEqual([...new Set(s.data.points.map((p: Json) => p.group))].sort(), ['Nordeste', 'Norte', 'Sudeste', 'Sul'])
  assert.equal(s.data.points.length, ROWS.length)
  const first = ROWS[0]!
  assert.ok(s.data.points.some((p: Json) => p.group === first.regiao && p.x === first.receita && p.y === first.pedidos))
})

test('descriptors say what the labels are (temporal, ordinal, categorical) and the signs of the values, as facts', () => {
  const rows = [['2024-01', 5], ['2024-02', -3], ['2024-03', 8], ['2024-04', 1]].map(([mes, v]) => ({ mes, receita: v }))
  const t = chartCandidatesFromRows('x', rows).find((x: Json) => x.descriptors.shape === 'series')
  assert.equal(t.descriptors.labels, 'temporal')
  assert.equal(t.descriptors.signs, 'mixed')
  assert.equal(t.descriptors.rows, 4)
  const q = chartCandidatesFromRows('x', [['Baixo', 1], ['Médio', 2], ['Alto', 3]].map(([nivel, v]) => ({ nivel, receita: v }))).find((x: Json) => x.descriptors.shape === 'series')
  assert.equal(q.descriptors.labels, 'ordinal')
  assert.equal(q.descriptors.signs, 'positive')
})

test('chartCandidatesFromRows (Genie path) builds the same shapes with local ids', () => {
  const c = chartCandidatesFromRows('Genie One', ROWS)
  for (const shape of ['series', 'matrix', 'bins', 'points']) assert.ok(byShape(c, shape).length >= 1, shape)
  c.forEach((x, i) => assert.equal(x.id, `c${i + 1}`))
})

test('no new shape from data that cannot support it; one dimension and one measure give ONE dataset, not a bar and a pie', () => {
  const c = chartCandidatesFromRows('x', [
    { regiao: 'Sul', receita: 1 },
    { regiao: 'Norte', receita: 2 },
    { regiao: 'Sul', receita: 3 },
  ])
  assert.deepEqual(c.map((x) => x.descriptors.shape), ['series'])
})

test('describeCandidates prints descriptors only: no chart form, no label, no value, no group name', () => {
  const { chartCandidates: c } = analyzeSpreadsheet('vendas.csv', CSV)
  const text = describeCandidates(c)
  const lines = text.split('\n')
  assert.equal(lines.length, c.length)
  assert.ok(!/\((bar|pie|line|area|pivot|heatmap|scatter|histogram)\)/.test(text), 'no chart type in parentheses')
  const pointsLine = lines.find((l: Json) => l.includes('72 pontos'))
  assert.ok(pointsLine, 'the point count is a descriptor')
  assert.match(lines.find((l: Json) => l.includes('4 linhas × 3 colunas')) ?? '', /4 linhas × 3 colunas/)
  assert.match(lines[0]!, /^- candidate_1: "Receita por Região" — /)
  assert.match(lines[0]!, /4 categorias/)
  assert.match(lines[0]!, /valores positivos/)
  assert.ok(!/Sudeste|Sul|Nordeste|Online|234071|Loja/.test(text), 'no category label or value')
  assert.ok(text.length < 6000)
})

// ---- geo descriptors (charts C4, design-charts §R.7): the server says the data is geographic and how it matches; the model picks the chart ----

const UF_SIGLAS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO']
const ufRows = UF_SIGLAS.map((uf, i) => ({ uf, receita: 1000 + i * 37, pedidos: 10 + i }))

test('a Genie-style UF table yields a candidate with a geo descriptor and no chart form', () => {
  const c = chartCandidatesFromRows('genie', ufRows)
  const withGeo = c.filter((x: Json) => x.geo)
  assert.ok(withGeo.length >= 1, 'a candidate carries geo')
  const g = withGeo[0].geo
  assert.equal('chartType' in withGeo[0], false)
  assert.equal(g.kind, 'regions')
  assert.equal(g.layer, 'br-uf')
  assert.equal(g.matched, 27)
  assert.equal(g.total, 27)
  assert.match(g.file, /^br-uf\.[0-9a-f]{10}\.json$/)
  assert.equal(g.rows.length, 27)
  assert.deepEqual(g.rows.find((r: Json) => r[0] === 'BR-SP'), ['BR-SP', 1000 + 24 * 37])
  assert.ok(c.every((x: Json) => !('chartType' in x)), 'the model picks the type, not the server')
})

test('the 27 UFs are a dimension although they exceed the 20-category cap; the bar series keeps the bar limit (30)', () => {
  const bar = chartCandidatesFromRows('genie', ufRows).find((x: Json) => x.geo)
  assert.equal(bar.data.series[0].data.length, 27)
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

describe("chartsCh3Contract.qa-red", () => {
  type Json = any

  const candidate: Json = {
    id: 'candidate_1',
    title: 'Pedidos por grupo',
    xLabel: 'data source x',
    yLabel: 'data source y',
    data: {
      points: [
        { x: 1, y: 10, group: 'private-group-a' },
        { x: 2, y: 20, group: 'private-group-b' },
      ],
    },
    descriptors: { shape: 'points', rows: 2, groups: 2 },
  }
  const fence = (value: Json) => `\`\`\`prism-block\n${JSON.stringify(value)}\n\`\`\``
  const blocks = (value: Json, candidates: Json[] = [candidate]) =>
    extractPrismBlocks(fence(value), candidates).blocks

  test('series candidate descriptions expose descriptors without category labels or values', () => {
    const desc = describeCandidates([{
      id: 'candidate_1',
      title: 'Pedidos por grupo',
      data: { series: [{ name: 'pedidos', data: [
        { label: 'private-customer-a', value: 987654321 },
        { label: 'private-customer-b', value: 123456789 },
      ] }] },
      descriptors: { shape: 'series', rows: 2, series: 1, labels: 'categorical', signs: 'positive' },
    }])

    assert.match(desc, /2 categorias/)
    assert.doesNotMatch(desc, /private-customer-a|private-customer-b|987654321|123456789/)
  })

  test('point candidate descriptions expose descriptors without group labels', () => {
    const desc = describeCandidates([candidate])

    assert.match(desc, /2 pontos/)
    assert.doesNotMatch(desc, /private-group-a|private-group-b/)
  })

  test('a type-neutral candidate ref without a model type is not assigned one by the server', () => {
    const [block] = blocks({ type: 'chart', ref: 'candidate_1' })

    assert.ok(block, 'invalid chart data remains available as the fatal table fallback')
    assert.equal(block.spec.type, 'table')
    assert.equal(block.fatal, true)
  })

  test('candidate metadata does not synthesize a format the model omitted', () => {
    const [block] = blocks({
      type: 'chart',
      v: 2,
      spec: { type: 'scatter', data: { ref: 'candidate_1' } },
    })

    assert.equal(block.spec.type, 'scatter')
    assert.equal(Object.hasOwn(block.spec, 'format'), false)
  })
})
