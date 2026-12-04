// shared/chartForm.ts (design-charts.md §5.1, ADR-C1): the form of a chart is decided by a pure function, as a table of cases
// (rules 1-8, first match wins), in the style of Metabase's sensibility tests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyChartForm,
  chartDataSignature,
  chooseChartForm,
  classifyLabels,
  CHART_FORM_RULES_PT,
  detectExplicitChartRequest,
  type ChartFormInput,
} from './chartForm.ts'

type Loose = any

const pts = (pairs: Array<[string, number | null]>) => pairs.map(([label, value]) => ({ label, value }))
const one = (name: string, pairs: Array<[string, number | null]>) => [{ name, data: pts(pairs) }]
const input = (chartType: string, series: Loose, extra: Partial<ChartFormInput> = {}): ChartFormInput => ({ chartType: chartType as Loose, series, explicit: null, geo: null, ...extra })

// imagem 1: six teams, and the model chose a LINE
const IMG1 = one('Títulos', [['Palmeiras', 19], ['Flamengo', 14], ['São Paulo', 2], ['Botafogo', 1], ['Bragantino', 1], ['Bahia', 1]])
const IMG1_SHUFFLED = one('Títulos', [['Bahia', 1], ['Palmeiras', 19], ['Botafogo', 1], ['Flamengo', 14], ['Bragantino', 1], ['São Paulo', 2]])
const MONTHS_PT = one('Receita', [['jan/24', 10], ['fev/24', 12], ['mar/24', 9], ['abr/24', 15]])

test('img1: six team names with a line resolve to a bar sorted descending (Palmeiras first), reason categorical_labels', () => {
  const d = chooseChartForm(input('line', IMG1_SHUFFLED))
  assert.equal(d.chartType, 'bar')
  assert.equal(d.order, 'value_desc')
  assert.equal(d.reason, 'categorical_labels')
  assert.equal(d.orientation, 'vertical')
  const block: Loose = applyChartForm({ type: 'chart', chartType: 'line', title: 'Títulos', series: IMG1_SHUFFLED } as Loose, d)
  assert.equal(block.type, 'chart')
  assert.equal(block.chartType, 'bar')
  assert.deepEqual(block.series[0].data.map((p: Loose) => p.label), ['Palmeiras', 'Flamengo', 'São Paulo', 'Bahia', 'Botafogo', 'Bragantino'], 'ties by label, so the order is total')
  assert.deepEqual(block.series[0].data.map((p: Loose) => p.value), [19, 14, 2, 1, 1, 1])
  assert.deepEqual(block.formAdjusted, { from: 'line', reason: 'categorical_labels' })
})

// rules 1-8, first match wins ------------------------------------------------------------------------------------------
const CASES: Array<{ name: string; in: ChartFormInput; want: Loose }> = [
  { name: '1 scatter is kept', in: input('scatter', [{ name: 'g', data: [{ label: '', x: 1, y: 2 }, { label: '', x: 2, y: 3 }] }]), want: { chartType: 'scatter', reason: 'kept' } },
  { name: '1 histogram is kept', in: input('histogram', one('v', [['0-10', 3], ['10-20', 5]])), want: { chartType: 'histogram', reason: 'kept' } },
  { name: '1 pivot is kept', in: input('pivot', one('c', [['a', 1], ['b', 2]])), want: { chartType: 'pivot', reason: 'kept' } },
  { name: '1 heatmap is kept even with an explicit pie request', in: input('heatmap', one('c', [['a', 1], ['b', 2]]), { explicit: { kind: 'pie' } }), want: { chartType: 'heatmap', reason: 'kept' } },
  { name: '2 explicit line on categories is honoured', in: input('bar', IMG1, { explicit: { kind: 'line' } }), want: { chartType: 'line', reason: 'explicit_request' } },
  { name: '2 explicit pie with 4 parts is honoured', in: input('bar', one('v', [['a', 4], ['b', 3], ['c', 2], ['d', 1]]), { explicit: { kind: 'pie' } }), want: { chartType: 'pie', reason: 'explicit_request' } },
  { name: '2 explicit bar on a model pie', in: input('pie', IMG1, { explicit: { kind: 'bar' } }), want: { chartType: 'bar', reason: 'explicit_request' } },
  { name: '3 a single value is a table, not a chart', in: input('bar', one('Receita', [['2024', 10]])), want: { chartType: 'table', reason: 'single_value' } },
  { name: '3 single point per series (two series) is a table', in: input('line', [{ name: 'A', data: pts([['x', 1]]) }, { name: 'B', data: pts([['x', 2]]) }]), want: { chartType: 'table', reason: 'single_value' } },
  { name: '4 geo >= 6 regions, 1 series: choropleth', in: input('bar', one('v', [['SP', 5], ['RJ', 4], ['MG', 3], ['BA', 2], ['PR', 1], ['RS', 1]]), { geo: { matched: 6, total: 6 } as Loose }), want: { chartType: 'choropleth', reason: 'geo_labels' } },
  { name: '4 geo with fewer than 6 regions: bar', in: input('line', one('v', [['SP', 5], ['RJ', 4], ['MG', 3]]), { geo: { matched: 3, total: 3 } as Loose }), want: { chartType: 'bar', reason: 'too_few_regions' } },
  { name: '4 geo matching under 80% is ignored', in: input('bar', one('v', [['SP', 5], ['RJ', 4], ['MG', 3], ['BA', 2], ['PR', 1], ['RS', 1], ['x', 1], ['y', 1]]), { geo: { matched: 6, total: 8 } as Loose }), want: { chartType: 'bar', reason: 'categorical_labels' } },
  { name: '5 temporal labels, 4 points: line chronological', in: input('bar', MONTHS_PT), want: { chartType: 'line', order: 'chronological', reason: 'temporal_labels' } },
  { name: '5 temporal labels keep an area the model asked for (1 series)', in: input('area', MONTHS_PT), want: { chartType: 'area', order: 'chronological', reason: 'temporal_labels' } },
  { name: '5 area with 2 series becomes a line', in: input('area', [...MONTHS_PT, { name: 'Custo', data: pts([['jan/24', 5], ['fev/24', 6], ['mar/24', 4], ['abr/24', 7]]) }]), want: { chartType: 'line', reason: 'temporal_labels' } },
  { name: '5 two time points: bar (too few)', in: input('line', one('v', [['2023', 5], ['2024', 9]])), want: { chartType: 'bar', reason: 'too_few_time_points' } },
  { name: '6 pie without a request: ranked bar', in: input('pie', IMG1), want: { chartType: 'bar', order: 'value_desc', reason: 'pie_not_requested' } },
  { name: '6 pie with more than 6 parts', in: input('pie', one('v', [['a', 1], ['b', 2], ['c', 3], ['d', 4], ['e', 5], ['f', 6], ['g', 7]])), want: { chartType: 'bar', reason: 'pie_too_many_parts' } },
  { name: '6 pie with a negative value', in: input('pie', one('v', [['a', 5], ['b', -2], ['c', 3]])), want: { chartType: 'bar', reason: 'pie_negative' } },
  { name: '6 explicit pie with 12 parts falls to a ranked bar', in: input('pie', one('v', Array.from({ length: 12 }, (_, i) => [`p${i}`, i + 1] as [string, number])), { explicit: { kind: 'pie' } }), want: { chartType: 'bar', reason: 'pie_too_many_parts' } },
  { name: '6 explicit pie with 2 series does not fit', in: input('pie', [{ name: 'A', data: pts([['a', 1], ['b', 2]]) }, { name: 'B', data: pts([['a', 1], ['b', 2]]) }], { explicit: { kind: 'pie' } }), want: { chartType: 'bar', reason: 'pie_not_requested' } },
  { name: '7 numeric ranges are ordinal: bar in natural order', in: input('line', one('v', [['18-24 anos', 3], ['0-17 anos', 5], ['25-34 anos', 9], ['35+ anos', 2]])), want: { chartType: 'bar', order: 'natural', reason: 'ordinal_labels' } },
  { name: '7 weekdays are ordinal, never temporal', in: input('line', one('v', [['seg', 3], ['ter', 5], ['qua', 9], ['qui', 2]])), want: { chartType: 'bar', order: 'natural', reason: 'ordinal_labels' } },
  { name: '8 categories: bar sorted by value desc', in: input('bar', IMG1), want: { chartType: 'bar', order: 'value_desc', reason: 'categorical_labels' } },
  { name: '8 orientation: more than 8 categories is horizontal', in: input('bar', one('v', Array.from({ length: 9 }, (_, i) => [`Cat${i}`, i + 1] as [string, number]))), want: { chartType: 'bar', orientation: 'horizontal' } },
  { name: '8 orientation: exactly 8 short categories stays vertical', in: input('bar', one('v', Array.from({ length: 8 }, (_, i) => [`Cat${i}`, i + 1] as [string, number]))), want: { orientation: 'vertical' } },
  { name: '8 orientation: a label over 14 characters is horizontal', in: input('bar', one('v', [['Departamento Financeiro', 3], ['RH', 2], ['TI', 1]])), want: { orientation: 'horizontal' } },
  { name: '8 orientation: a 14-character label stays vertical', in: input('bar', one('v', [['12345678901234', 3], ['RH', 2], ['TI', 1]])), want: { orientation: 'vertical' } },
]
for (const c of CASES) {
  test(`chooseChartForm: ${c.name}`, () => {
    const d: Loose = chooseChartForm(c.in)
    for (const [k, v] of Object.entries(c.want)) assert.equal(d[k], v, `${k}: ${JSON.stringify(d)}`)
  })
}

test('"Outros / Others / Otros / Demais" go last in a value-sorted bar', () => {
  for (const other of ['Outros', 'Others', 'Otros', 'Demais']) {
    const data = one('v', [[other, 50], ['A', 10], ['B', 30], ['C', 20]])
    const d = chooseChartForm(input('bar', data))
    const b: Loose = applyChartForm({ type: 'chart', chartType: 'bar', series: data } as Loose, d)
    assert.deepEqual(b.series[0].data.map((p: Loose) => p.label), ['B', 'C', 'A', other], other)
  }
})

test('a multi-series bar sorts every series by the last series, aligned by label', () => {
  const series = [
    { name: 'Meta', data: pts([['A', 5], ['B', 9], ['C', 7]]) },
    { name: 'Real', data: pts([['A', 1], ['B', 3], ['C', 2]]) },
  ]
  const b: Loose = applyChartForm({ type: 'chart', chartType: 'bar', series } as Loose, chooseChartForm(input('bar', series)))
  assert.deepEqual(b.series.map((s: Loose) => s.data.map((p: Loose) => p.label)), [['B', 'C', 'A'], ['B', 'C', 'A']])
  assert.deepEqual(b.series[0].data.map((p: Loose) => p.value), [9, 7, 5])
})

test('horizontal orientation is stamped on the block; vertical leaves no field', () => {
  const many = one('v', Array.from({ length: 10 }, (_, i) => [`Cat${i}`, i + 1] as [string, number]))
  const h: Loose = applyChartForm({ type: 'chart', chartType: 'bar', series: many } as Loose, chooseChartForm(input('bar', many)))
  assert.equal(h.orientation, 'horizontal')
  const v: Loose = applyChartForm({ type: 'chart', chartType: 'bar', series: IMG1 } as Loose, chooseChartForm(input('bar', IMG1)))
  assert.equal('orientation' in v, false)
  assert.equal('formAdjusted' in v, false, 'same kind: nothing was adjusted')
})

test('a single value becomes a table block', () => {
  const t: Loose = applyChartForm({ type: 'chart', chartType: 'bar', title: 'Receita', series: one('Receita', [['2024', 10]]) } as Loose, chooseChartForm(input('bar', one('Receita', [['2024', 10]]))))
  assert.equal(t.type, 'table')
  assert.equal(t.title, 'Receita')
  assert.deepEqual(t.rows, [['2024', 10]])
  assert.equal(t.columns.length, 2)
  assert.deepEqual(t.formAdjusted, { from: 'bar', reason: 'single_value' })
})

// the time series ---------------------------------------------------------------------------------------------------
test('months in pt, en and es; quarters; 1T24; years; ISO dates are temporal', () => {
  const temporal = [
    ['jan/24', 'fev/24', 'mar/24'],
    ['janeiro 2024', 'fevereiro 2024', 'março 2024'],
    ['Jan 2024', 'Feb 2024', 'Mar 2024'],
    ['enero 2024', 'febrero 2024', 'marzo 2024'],
    ['Q1 2024', 'Q2 2024', 'Q3 2024'],
    ['2024-Q1', '2024-Q2', '2024-Q3'],
    ['1T24', '2T24', '3T24'],
    ['T1/2024', 'T2/2024', 'T3/2024'],
    ['S1/2023', 'S2/2023', 'S1/2024'],
    ['2021', '2022', '2023', '2024'],
    ['2024-01', '2024-02', '2024-03'],
    ['01/2024', '02/2024', '03/2024'],
    ['2024-01-05', '2024-01-06', '2024-01-07'],
    ['2024-01-05T10:00:00Z', '2024-01-06T10:00:00Z', '2024-01-07T10:00:00Z'],
  ]
  for (const labels of temporal) assert.equal(classifyLabels(labels).kind, 'temporal', labels.join(','))
})

test('temporal order: unsorted months get a chronological rank', () => {
  const c = classifyLabels(['mar/24', 'jan/24', 'fev/24'])
  assert.equal(c.kind, 'temporal')
  assert.deepEqual(c.order, [2, 0, 1])
  const q = classifyLabels(['Q3 2024', 'Q1 2024', 'Q2 2024'])
  assert.deepEqual(q.order, [2, 0, 1])
})

test('weekdays are ordinal, with their calendar order', () => {
  const c = classifyLabels(['quarta', 'segunda', 'terça'])
  assert.equal(c.kind, 'ordinal')
  assert.deepEqual(c.order, [2, 0, 1])
  assert.equal(classifyLabels(['Monday', 'Tuesday', 'Friday']).kind, 'ordinal')
  assert.equal(classifyLabels(['lunes', 'martes', 'jueves']).kind, 'ordinal')
})

test('ranges and Likert scales are ordinal; team names and store names are categorical', () => {
  assert.equal(classifyLabels(['0-10', '10-20', '20-30']).kind, 'ordinal')
  assert.equal(classifyLabels(['18-24 anos', '25-34 anos', '35-44 anos']).kind, 'ordinal')
  assert.equal(classifyLabels(['Discordo totalmente', 'Discordo', 'Neutro', 'Concordo', 'Concordo totalmente']).kind, 'ordinal')
  assert.equal(classifyLabels(['Palmeiras', 'Flamengo', 'Bahia']).kind, 'categorical')
  assert.equal(classifyLabels(['Loja 2024', 'Loja Centro', 'Loja Sul']).kind, 'categorical')
})

test('classification needs 80% of the labels to parse', () => {
  assert.equal(classifyLabels(['jan/24', 'fev/24', 'mar/24', 'abr/24', 'Total']).kind, 'temporal', '4 of 5 = 80%')
  assert.equal(classifyLabels(['jan/24', 'fev/24', 'mar/24', 'Total', 'Outros']).kind, 'categorical', '3 of 5 = 60%')
})

test('"2024" as a store name next to non-years stays categorical', () => {
  assert.equal(classifyLabels(['2024', 'Matriz', 'Filial']).kind, 'categorical')
})

test('a two-point time series is a bar, not a line (too_few_time_points)', () => {
  const d = chooseChartForm(input('line', one('v', [['2023', 5], ['2024', 9]])))
  assert.equal(d.chartType, 'bar')
  assert.equal(d.reason, 'too_few_time_points')
})

test('temporal labels given out of order are sorted chronologically', () => {
  const series = one('v', [['mar/24', 3], ['jan/24', 1], ['fev/24', 2]])
  const b: Loose = applyChartForm({ type: 'chart', chartType: 'line', series } as Loose, chooseChartForm(input('line', series)))
  assert.deepEqual(b.series[0].data.map((p: Loose) => p.label), ['jan/24', 'fev/24', 'mar/24'])
  assert.equal('formAdjusted' in b, false, 'the model already chose the line')
})

test('ordinal ranges keep their natural order, not the value order', () => {
  const series = one('v', [['18-24 anos', 3], ['0-17 anos', 5], ['35+ anos', 2], ['25-34 anos', 9]])
  const b: Loose = applyChartForm({ type: 'chart', chartType: 'bar', series } as Loose, chooseChartForm(input('bar', series)))
  assert.deepEqual(b.series[0].data.map((p: Loose) => p.label), ['0-17 anos', '18-24 anos', '25-34 anos', '35+ anos'])
})

// explicit requests -----------------------------------------------------------------------------------------------------
test('detectExplicitChartRequest reads pt, en and es', () => {
  const k = (t: string) => detectExplicitChartRequest(t)?.kind ?? null
  assert.equal(k('faz em pizza'), 'pie')
  assert.equal(k('quero um gráfico de torta'), 'pie')
  assert.equal(k('show it as a donut chart'), 'pie')
  assert.equal(k('gráfico de rosca'), 'pie')
  assert.equal(k('um gráfico de linha por favor'), 'line')
  assert.equal(k('make a line chart'), 'line')
  assert.equal(k('gráfico de línea'), 'line')
  assert.equal(k('gráfico de barras'), 'bar')
  assert.equal(k('um gráfico de colunas'), 'bar')
  assert.equal(k('gráfico de columnas'), 'bar')
  assert.equal(k('bar chart please'), 'bar')
  assert.equal(k('gráfico de área'), 'area')
  assert.equal(k('area chart'), 'area')
  assert.equal(k('gráfico de dispersão'), 'scatter')
  assert.equal(k('scatter plot'), 'scatter')
  assert.equal(k('gráfico de dispersión'), 'scatter')
  assert.equal(k('um histograma'), 'histogram')
})

// negation (QA r1 blocker 1): a negated form is never a request; with a negation AND an affirmative request the affirmative one wins
const NEGATION_CASES: Array<[string, string, string | null]> = [
  // pt
  ['pt', 'Não use um gráfico de linha; use um gráfico de barras.', 'bar'],
  ['pt', 'não em linha, quero barras', 'bar'],
  ['pt', 'quero barras, não em linha', 'bar'],
  ['pt', 'nada de pizza, faz em barras', 'bar'],
  ['pt', 'sem gráfico de pizza, por favor em barras', 'bar'],
  ['pt', 'em vez de um gráfico de pizza, quero um gráfico de linha', 'line'],
  ['pt', 'não quero um gráfico de pizza', null],
  ['pt', 'nunca em pizza', null],
  ['pt', 'não faça um mapa de calor', null],
  ['pt', 'faz no gráfico de linha', 'line'],
  ['pt', 'não, faz em pizza', 'pie'],
  // en
  ['en', "don't use a line chart, use a bar chart", 'bar'],
  ['en', 'not a pie chart, a bar chart please', 'bar'],
  ['en', 'no pie chart, make it a line chart', 'line'],
  ['en', 'instead of a pie chart, use a bar chart', 'bar'],
  ['en', 'rather than a line chart, give me a donut chart', 'pie'],
  ['en', 'a bar chart, not a line chart', 'bar'],
  ['en', 'never a scatter plot', null],
  ['en', 'do not draw a pie chart', null],
  ['en', 'without a line chart', null],
  ['en', 'make a line chart', 'line'],
  // es
  ['es', 'no quiero un gráfico de línea, quiero un gráfico de barras', 'bar'],
  ['es', 'no en línea, en barras', 'bar'],
  ['es', 'sin gráfico de torta, un gráfico de columnas', 'bar'],
  ['es', 'en lugar de un gráfico de pastel, un gráfico de línea', 'line'],
  ['es', 'nada de torta, hazlo en barras', 'bar'],
  ['es', 'en vez de un gráfico de torta, un gráfico de barras', 'bar'],
  ['es', 'no quiero un gráfico de dispersión', null],
  ['es', 'tampoco un gráfico de área', null],
  ['es', 'hazlo en línea', 'line'],
  // preference verbs after a negated form (QA r2): the preference is the request; a negated preference is not
  ['pt', 'não quero um gráfico de linha, prefiro barras', 'bar'],
  ['pt', 'sem pizza, melhor barras', 'bar'],
  ['pt', 'não em linha, prefiro pizza', 'pie'],
  ['pt', 'não prefiro barras', null],
  ['en', 'not a line chart, I prefer bars', 'bar'],
  ['en', "no pie chart, I'd rather have bars", 'bar'],
  ['en', 'not a line chart, prefer a pie', 'pie'],
  ['en', "I don't prefer bars", null],
  ['es', 'no quiero un gráfico de línea, prefiero barras', 'bar'],
  ['es', 'sin torta, mejor barras', 'bar'],
  ['es', 'no quiero línea, prefiero una torta', 'pie'],
  ['es', 'no prefiero barras', null],
]
for (const [lang, text, want] of NEGATION_CASES) {
  test(`detectExplicitChartRequest negation (${lang}): ${JSON.stringify(text)} -> ${want}`, () => {
    assert.equal(detectExplicitChartRequest(text)?.kind ?? null, want)
  })
}

test('a negated explicit form never reaches the decision: the data decides', () => {
  const d = chooseChartForm(input('bar', IMG1, { explicit: detectExplicitChartRequest('não em linha') }))
  assert.equal(d.chartType, 'bar')
  assert.equal(d.reason, 'categorical_labels')
})

test('"mapa de calor" and "heatmap" are a heatmap, never a map', () => {
  assert.equal(detectExplicitChartRequest('faz um mapa de calor')?.kind, 'heatmap')
  assert.equal(detectExplicitChartRequest('heatmap por região')?.kind, 'heatmap')
  assert.equal(detectExplicitChartRequest('mapa de calor das vendas')?.kind, 'heatmap')
  assert.equal(detectExplicitChartRequest('heat map of sales')?.kind, 'heatmap')
})

test('no explicit request in a plain question', () => {
  assert.equal(detectExplicitChartRequest('quantos títulos cada time tem?'), null)
  assert.equal(detectExplicitChartRequest(''), null)
  assert.equal(detectExplicitChartRequest(undefined as Loose), null)
})

// signature -------------------------------------------------------------------------------------------------------------
test('chartDataSignature: equal across chartType and row order, different across values, names and labels', () => {
  const mk = (chartType: string, series: Loose) => ({ type: 'chart', chartType, series }) as Loose
  const a = chartDataSignature(mk('line', IMG1))
  assert.equal(a, chartDataSignature(mk('bar', IMG1)))
  assert.equal(a, chartDataSignature(mk('pie', IMG1_SHUFFLED)), 'row order does not matter')
  assert.notEqual(a, chartDataSignature(mk('bar', one('Títulos', [['Palmeiras', 20], ['Flamengo', 14], ['São Paulo', 2], ['Botafogo', 1], ['Bragantino', 1], ['Bahia', 1]]))))
  assert.notEqual(a, chartDataSignature(mk('bar', one('Outro nome', [['Palmeiras', 19], ['Flamengo', 14], ['São Paulo', 2], ['Botafogo', 1], ['Bragantino', 1], ['Bahia', 1]]))))
  assert.notEqual(a, chartDataSignature(mk('bar', one('Títulos', [['Palmeiras', 19], ['Flamengo', 14], ['São Paulo', 2], ['Botafogo', 1], ['Bragantino', 1], ['Grêmio', 1]]))))
  assert.match(a, /^[0-9a-f]{16}$/)
})

test('chartDataSignature covers scatter points (x, y)', () => {
  const s = (y: number) => ({ type: 'chart', chartType: 'scatter', series: [{ name: 'g', data: [{ label: '', x: 1, y }] }] }) as Loose
  assert.notEqual(chartDataSignature(s(2)), chartDataSignature(s(3)))
})

test('the prompt text carries the rules and one chart per dataset', () => {
  assert.match(CHART_FORM_RULES_PT, /barras/i)
  assert.match(CHART_FORM_RULES_PT, /pizza/i)
  assert.match(CHART_FORM_RULES_PT, /um único gráfico/i)
})
