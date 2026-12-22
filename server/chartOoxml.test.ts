// The OOXML chart compiler for .xlsx (design-charts §R.13, CH7): exportPlan per type and feature, numFmtCode, and the XML chartSpaceXml writes.
//   node --test server/chartOoxml.test.ts
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { DOMParser } from '@xmldom/xmldom'
import { chartSpaceXml, exportPlan, numFmtCode, sheetChartSpec, type OoxmlRefs, skippedRows } from './chartOoxml.ts'
import { CHART_TYPES, type ChartFormat, type ChartSpec, type ChartType } from '../shared/chartSpec.ts'
import { DEFAULT_CHART_THEME } from '../shared/chart/theme.ts'
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
const PAL = ['3D4FD6', 'B8650F', '1A7F6D', 'A82F85', '5A6270']
const LABELS = ['Norte', 'Sul', 'Leste', 'Oeste']
const series = (name: string, vals: Array<number | null>) => ({ name, data: LABELS.map((label, i) => ({ label, value: vals[i] ?? null })) })
const spec = (type: ChartType, format?: ChartFormat, data?: Loose): ChartSpec => ({ v: 2, type, data: data ?? { series: [series('Receita', [10, 40, 25, 30])] }, ...(format ? { format } : {}) })
const refsFor = (names: string[], values: Array<Array<number | null>>): OoxmlRefs => ({
  cat: "'Vendas'!$A$3:$A$6",
  catValues: LABELS,
  series: names.map((name, i) => ({ name, nameRef: `'Vendas'!$${'BCDE'[i]}$2`, valRef: `'Vendas'!$${'BCDE'[i]}$3:$${'BCDE'[i]}$6`, values: values[i] as Array<number | null> })),
})
const xml = (s: ChartSpec, refs: OoxmlRefs) => chartSpaceXml(s, refs, PAL, DEFAULT_CHART_THEME)
const parse = (s: string): Document => {
  const errors: string[] = []
  const doc = new DOMParser({ onError: (_l: string, m: string) => errors.push(m) } as Loose).parseFromString(s, 'text/xml')
  assert.deepEqual(errors, [], 'the part is well-formed XML')
  return doc as unknown as Document
}
const count = (s: string, tag: string) => (s.match(new RegExp(`<${tag}[ >/]`, 'g')) ?? []).length

// ---- numFmtCode -------------------------------------------------------------------------------------------------------------------------
test('numFmtCode: every style, decimals, unit and currency', () => {
  const t: Array<[Loose, string]> = [
    [undefined, 'General'],
    [{ style: 'number' }, 'General'],
    [{ style: 'number', decimals: 0 }, '#,##0'],
    [{ style: 'number', decimals: 2 }, '#,##0.00'],
    [{ style: 'percent' }, '0.0%'],
    [{ style: 'percent', decimals: 0 }, '0%'],
    [{ style: 'currency', currency: 'BRL' }, '"R$"\\ #,##0.00'],
    [{ style: 'currency', currency: 'USD', decimals: 0 }, '"$"#,##0'],
    [{ style: 'currency', currency: 'CHF' }, '"CHF"\\ #,##0.00'],
    [{ style: 'currency', currency: 'JPY' }, '"¥"#,##0'],
    [{ style: 'number', unit: '%', decimals: 1 }, '#,##0.0"%"'],
    [{ style: 'number', decimals: 1, unit: 'kg' }, '#,##0.0 "kg"'],
  ]
  for (const [nf, code] of t) assert.equal(numFmtCode(nf, 'pt'), code, JSON.stringify(nf))
  assert.match(numFmtCode({ style: 'compact' }, 'pt'), /"mi";.*"mil"/)
  assert.match(numFmtCode({ style: 'compact' }, 'en'), /"M";.*"k"/)
})

test('numFmtCode: a unit cannot break out of the quoted literal', () => {
  const code = numFmtCode({ style: 'number', decimals: 0, unit: 'a"b;c\\' }, 'pt')
  assert.equal((code.match(/"/g) ?? []).length, 2, code)
})

// ---- exportPlan: one row per type -------------------------------------------------------------------------------------------------------
const DATA: Record<string, Loose> = {
  series: { series: [series('Receita', [10, 40, 25, 30])] },
  points: { points: [{ x: 1, y: 2, size: 3, group: 'A' }] },
}
const NATIVE: ChartType[] = ['bar', 'line', 'area', 'combo', 'scatter', 'bubble', 'histogram', 'waterfall', 'pie', 'donut', 'slope', 'heatmap', 'choropleth']
const TABLE_ONLY: ChartType[] = ['box', 'treemap', 'funnel', 'sankey', 'bullet', 'dumbbell', 'kpi', 'pointmap']

test('exportPlan covers every chart type: native ones are native, the rest are the table (the seam CH8 fills)', () => {
  assert.deepEqual([...NATIVE, ...TABLE_ONLY].sort(), [...CHART_TYPES].sort(), 'every type is classified')
  for (const type of NATIVE) {
    const data = type === 'scatter' || type === 'bubble' ? DATA.points : DATA.series
    assert.equal(exportPlan(spec(type, undefined, data), 'xlsx').mode, 'native', type)
  }
  for (const type of TABLE_ONLY) {
    const p = exportPlan(spec(type), 'xlsx')
    assert.equal(p.mode, 'table_image', type)
    assert.deepEqual(p.reasons, [`type_not_native:${type}`])
  }
})

test('exportPlan: a sort that differs from the table order gives the permutation; the same order gives none', () => {
  const p = exportPlan(spec('bar', { sort: { by: 'value', order: 'desc' } }))
  assert.deepEqual(p.order, [1, 3, 2, 0], 'Sul 40, Oeste 30, Leste 25, Norte 10')
  assert.ok(p.reasons.includes('sorted_helper_range'))
  assert.equal(exportPlan(spec('bar', { sort: { by: 'value', order: 'asc' } })).order?.join(), '0,2,3,1')
  assert.equal(exportPlan(spec('bar', { sort: { by: 'given' } })).order, null)
  assert.equal(exportPlan(spec('bar')).order, null)
  const sorted = { series: [series('Receita', [40, 30, 25, 10])] }
  assert.equal(exportPlan(spec('bar', { sort: { by: 'value', order: 'desc' } }, sorted)).order, null, 'a table already in the plotted order needs no helper')
  assert.equal(exportPlan(spec('scatter', { sort: { by: 'value' } }, DATA.points)).order, null, 'a scatter has no category order')
})

test('exportPlan: a numeric y annotation is a constant reference series; mean and median are computed from the data', () => {
  const p = exportPlan(spec('bar', { annotations: [{ kind: 'line', axis: 'y', value: 30, label: 'Meta', tone: 'target' }, { kind: 'line', axis: 'y', value: 'mean' }, { kind: 'line', axis: 'y', value: 'median', tone: 'alert' }] }))
  assert.deepEqual(p.extras.map((e) => [e.name, e.value, e.tone]), [['Meta', 30, 'target'], ['Média', 26.25, 'target'], ['Mediana', 27.5, 'alert']])
  assert.deepEqual(p.caption, [])
})

test('exportPlan: what Excel cannot draw goes to the caption, never silently dropped', () => {
  const p = exportPlan(
    spec('bar', {
      annotations: [
        { kind: 'band', axis: 'y', from: 20, to: 30, label: 'Faixa alvo' },
        { kind: 'note', at: { label: 'Sul' }, text: 'Campanha de maio' },
        { kind: 'line', axis: 'x', value: 'Leste', label: 'Corte' },
      ],
    })
  )
  assert.equal(p.caption.length, 1)
  assert.match(p.caption[0] as string, /^Notas: /)
  for (const needle of ['Faixa alvo', 'Campanha de maio', 'Sul', 'Corte', 'Leste']) assert.ok((p.caption[0] as string).includes(needle), needle)
})

test('exportPlan: a step line is drawn as a straight line and says so; a horizontal bar cannot carry a line, so its target goes to the caption', () => {
  assert.match(exportPlan(spec('line', { curve: 'step' })).caption.join(' '), /degraus/)
  const h = exportPlan(spec('bar', { orientation: 'horizontal', annotations: [{ kind: 'line', axis: 'y', value: 30, label: 'Meta' }] }))
  assert.deepEqual(h.extras, [])
  assert.match(h.caption.join(' '), /Meta 30/)
})

test('exportPlan: the caption follows the format locale', () => {
  assert.match(exportPlan(spec('bar', { locale: 'en-US', annotations: [{ kind: 'note', at: { label: 'Sul' }, text: 'x' }] })).caption[0] as string, /^Notes: /)
  assert.match(exportPlan(spec('bar', { locale: 'es-MX', annotations: [{ kind: 'note', at: { label: 'Sul' }, text: 'x' }] })).caption[0] as string, /^Notas: /)
})

test('exportPlan: a waterfall that crosses zero is not drawn natively (the stacked-assist trick cannot)', () => {
  const crossing = { series: [series('Delta', [10, -25, 5, 3])] }
  const p = exportPlan(spec('waterfall', undefined, crossing))
  assert.equal(p.mode, 'table_image')
  assert.deepEqual(p.reasons, ['waterfall_crosses_zero'])
  assert.equal(exportPlan(spec('waterfall')).mode, 'native')
  assert.equal(exportPlan(spec('waterfall')).waterfall, true)
})

// ---- chartSpaceXml ----------------------------------------------------------------------------------------------------------------------
test('chartSpaceXml: a v2 bar is a well-formed chartSpace bound to the cells, with caches', () => {
  const s = spec('bar', { title: 'Sul lidera', numbers: { style: 'currency', currency: 'BRL', decimals: 0 } })
  const x = xml(s, refsFor(['Receita'], [[10, 40, 25, 30]]))
  parse(x)
  assert.match(x, /<c:chartSpace /)
  assert.match(x, /<c:f>'Vendas'!\$B\$3:\$B\$6<\/c:f>/)
  assert.match(x, /<c:f>'Vendas'!\$A\$3:\$A\$6<\/c:f>/)
  assert.match(x, /<c:strCache><c:ptCount val="4"\/>/)
  assert.match(x, /<c:numCache><c:formatCode>General<\/c:formatCode><c:ptCount val="4"\/><c:pt idx="0"><c:v>10<\/c:v>/)
  assert.match(x, /<a:t>Sul lidera<\/a:t>/)
  assert.match(x, /<c:numFmt formatCode="&quot;R\$&quot;\\ #,##0" sourceLinked="0"\/>/, 'the axis number format is the model\'s')
  assert.match(x, /<c:barDir val="col"\/><c:grouping val="clustered"\/>/)
})

test('chartSpaceXml: stack and orientation map to grouping, overlap and barDir', () => {
  const r = refsFor(['A', 'B'], [[1, 2, 3, 4], [4, 3, 2, 1]])
  const two = { series: [series('A', [1, 2, 3, 4]), series('B', [4, 3, 2, 1])] }
  assert.match(xml(spec('bar', { stack: 'stacked' }, two), r), /<c:grouping val="stacked"\/>[\s\S]*<c:overlap val="100"\/>/)
  assert.match(xml(spec('bar', { stack: 'percent' }, two), r), /<c:grouping val="percentStacked"\/>/)
  const h = xml(spec('bar', { orientation: 'horizontal' }, two), r)
  assert.match(h, /<c:barDir val="bar"\/>/)
  assert.match(h, /<c:catAx>[\s\S]*<c:orientation val="maxMin"\/>[\s\S]*<\/c:catAx>/, 'the first category is on top')
  parse(h)
})

test('chartSpaceXml: a highlighted point is a c:dPt in the accent, the others are muted; a highlighted series mutes the other series', () => {
  const x = xml(spec('bar', { highlight: { points: [{ label: 'Sul' }] } }), refsFor(['Receita'], [[10, 40, 25, 30]]))
  parse(x)
  assert.equal(count(x, 'c:dPt'), 4, 'one per category: the hit and the muted rest')
  const dpt = [...x.matchAll(/<c:dPt><c:idx val="(\d)"\/>[\s\S]*?<\/c:dPt>/g)]
  const colorOf = (i: number): string => /srgbClr val="([0-9A-F]{6})"/.exec(dpt[i]![0])![1] as string
  assert.equal(colorOf(1).toUpperCase(), DEFAULT_CHART_THEME.accent.replace('#', '').toUpperCase(), 'Sul wears the accent')
  assert.equal(colorOf(0).toUpperCase(), DEFAULT_CHART_THEME.muted.replace('#', '').toUpperCase())
  const none = xml(spec('bar', { highlight: { points: [{ label: 'Sul' }], others: 'normal' } }), refsFor(['Receita'], [[10, 40, 25, 30]]))
  assert.equal(count(none, 'c:dPt'), 1, 'others normal: only the highlighted point is set apart')

  const two = { series: [series('A', [1, 2, 3, 4]), series('B', [4, 3, 2, 1])] }
  const s = xml(spec('bar', { highlight: { series: ['B'] } }, two), refsFor(['A', 'B'], [[1, 2, 3, 4], [4, 3, 2, 1]]))
  const sers = s.split('<c:ser>').slice(1)
  assert.match(sers[0] as string, new RegExp(DEFAULT_CHART_THEME.muted.replace('#', ''), 'i'))
  assert.doesNotMatch(sers[1] as string, new RegExp(DEFAULT_CHART_THEME.muted.replace('#', ''), 'i'))
})

test('chartSpaceXml: labels.show picks the points: per-point c:dLbl for max, last, extremes and highlighted; all is one block', () => {
  const r = refsFor(['Receita'], [[10, 40, 25, 30]])
  const idx = (x: string) => [...x.matchAll(/<c:dLbl><c:idx val="(\d)"\/>/g)].map((m) => Number(m[1]))
  assert.deepEqual(idx(xml(spec('bar', { labels: { show: 'max' } }), r)), [1])
  assert.deepEqual(idx(xml(spec('bar', { labels: { show: 'last' } }), r)), [3])
  assert.deepEqual(idx(xml(spec('bar', { labels: { show: 'extremes' } }), r)), [0, 1])
  assert.deepEqual(idx(xml(spec('bar', { labels: { show: 'highlighted' }, highlight: { points: [{ label: 'Leste' }] } }), r)), [2])
  const all = xml(spec('bar', { labels: { show: 'all', format: { style: 'number', decimals: 1 } } }), r)
  assert.equal(idx(all).length, 0)
  assert.match(all, /<c:dLbls><c:numFmt formatCode="#,##0.0" sourceLinked="0"\/>[\s\S]*<c:showVal val="1"\/>/)
  assert.doesNotMatch(xml(spec('bar'), r), /<c:dLbls>/, 'no labels asked, none drawn')
  parse(xml(spec('bar', { labels: { show: 'extremes' } }), r))
})

test('chartSpaceXml: a log axis is c:logBase 10 and the axis bounds, title, format and reverse are written in schema order', () => {
  const x = xml(spec('bar', { axes: { y: { scale: 'log', min: 1, max: 1000, title: 'Receita', format: { style: 'compact' }, grid: false } } }), refsFor(['Receita'], [[10, 40, 25, 30]]))
  parse(x)
  assert.match(x, /<c:valAx>[\s\S]*<c:scaling><c:logBase val="10"\/><c:orientation val="minMax"\/><c:max val="1000"\/><c:min val="1"\/><\/c:scaling>/)
  assert.doesNotMatch(x, /<c:majorGridlines>/)
  assert.match(x, /<a:t>Receita<\/a:t>/)
  const lin = xml(spec('bar', { axes: { y: { zero: true } } }), refsFor(['Receita'], [[10, 40, 25, 30]]))
  assert.match(lin, /<c:min val="0"\/>/)
  const hidden = xml(spec('bar', { axes: { y: { hidden: true }, x: { reverse: true } } }), refsFor(['Receita'], [[10, 40, 25, 30]]))
  assert.match(hidden, /<c:valAx>[\s\S]*<c:delete val="1"\/>/)
})

test('chartSpaceXml: a combo is a bar plot and a line plot, and y2 is a second value axis on the right', () => {
  const two = { series: [series('Receita', [10, 40, 25, 30]), series('Margem', [0.1, 0.2, 0.15, 0.3])] }
  const f: ChartFormat = { series: [{ name: 'Receita', mark: 'bar', axis: 'y' }, { name: 'Margem', mark: 'line', axis: 'y2' }], axes: { y2: { format: { style: 'percent', decimals: 0 } } } }
  const x = xml(spec('combo', f, two), refsFor(['Receita', 'Margem'], [[10, 40, 25, 30], [0.1, 0.2, 0.15, 0.3]]))
  parse(x)
  assert.equal(count(x, 'c:barChart'), 1)
  assert.equal(count(x, 'c:lineChart'), 1)
  assert.equal(count(x, 'c:valAx'), 2)
  assert.match(x, /<c:valAx><c:axId val="500000004"\/>[\s\S]*<c:axPos val="r"\/>[\s\S]*<c:numFmt formatCode="0%" sourceLinked="0"\/>[\s\S]*<c:crosses val="max"\/>/)
  const line = /<c:lineChart>[\s\S]*<\/c:lineChart>/.exec(x)![0]
  assert.match(line, /<c:axId val="500000003"\/><c:axId val="500000004"\/>/, 'the line is on the second axes')
  assert.match(/<c:catAx><c:axId val="500000003"\/>[\s\S]*?<\/c:catAx>/.exec(x)![0], /<c:delete val="1"\/>/, 'the second category axis is hidden')
})

test('chartSpaceXml: constant reference series are dashed lines labelled by name, on their axis', () => {
  const refs = refsFor(['Receita'], [[10, 40, 25, 30]])
  refs.series.push({ name: 'Meta', valRef: "'_prism_charts'!$B$2:$B$5", values: [30, 30, 30, 30], role: 'extra', tone: 'target', axis: 'y' })
  const x = xml(spec('bar'), refs)
  parse(x)
  assert.equal(count(x, 'c:lineChart'), 1)
  const line = /<c:lineChart>[\s\S]*<\/c:lineChart>/.exec(x)![0]
  assert.match(line, /<a:prstDash val="dash"\/>/)
  assert.match(line, /<c:dLbl><c:idx val="3"\/>[\s\S]*<c:showSerName val="1"\/>/, 'the target is named at its end')
  assert.match(line, /_prism_charts/)
  assert.match(line, /<c:v>Meta<\/c:v>/, 'a constant has no header cell: its name is a literal')
})

test('chartSpaceXml: pie and donut are one series with a c:dPt per slice; donut has a hole', () => {
  const r = refsFor(['Receita'], [[10, 40, 25, 30]])
  const pie = xml(spec('pie'), r)
  parse(pie)
  assert.equal(count(pie, 'c:dPt'), 4)
  assert.equal(count(pie, 'c:pieChart'), 1)
  const donut = xml(spec('donut'), r)
  assert.match(donut, /<c:doughnutChart>[\s\S]*<c:holeSize val="\d+"\/>/)
  assert.doesNotMatch(pie, /<c:catAx>/)
})

test('chartSpaceXml: scatter and bubble bind x (and size) to cells', () => {
  const refs: OoxmlRefs = { cat: "'S'!$A$3:$A$5", catValues: ['1', '2', '3'], series: [{ name: 'Vendas', valRef: "'S'!$B$3:$B$5", values: [2, 4, 3], xRef: "'S'!$A$3:$A$5", xValues: [1, 2, 3], sizeRef: "'S'!$C$3:$C$5", sizeValues: [5, 9, 7] }] }
  const sc = xml(spec('scatter', undefined, DATA.points), refs)
  parse(sc)
  assert.match(sc, /<c:xVal><c:numRef><c:f>'S'!\$A\$3:\$A\$5<\/c:f>/)
  assert.match(sc, /<c:yVal><c:numRef><c:f>'S'!\$B\$3:\$B\$5<\/c:f>/)
  const bu = xml(spec('bubble', undefined, DATA.points), refs)
  parse(bu)
  assert.match(bu, /<c:bubbleSize><c:numRef><c:f>'S'!\$C\$3:\$C\$5<\/c:f>/)
})

test('chartSpaceXml: a waterfall is stacked columns with an invisible assist series', () => {
  const refs: OoxmlRefs = {
    cat: "'_prism_charts'!$A$2:$A$5",
    catValues: LABELS,
    series: [
      { name: 'Base', valRef: "'_prism_charts'!$B$2:$B$5", values: [0, 10, 10, 0], role: 'assist' },
      { name: 'Aumento', valRef: "'_prism_charts'!$C$2:$C$5", values: [10, 5, null, null], role: 'up' },
      { name: 'Queda', valRef: "'_prism_charts'!$D$2:$D$5", values: [null, null, 5, null], role: 'down' },
      { name: 'Total', valRef: "'_prism_charts'!$E$2:$E$5", values: [null, null, null, 10], role: 'total' },
    ],
  }
  const x = xml(spec('waterfall'), refs)
  parse(x)
  assert.match(x, /<c:grouping val="stacked"\/>/)
  assert.match(/<c:ser>[\s\S]*?<\/c:ser>/.exec(x)![0], /<c:spPr><a:noFill\/>/, 'the assist series has no fill')
  assert.doesNotMatch(x, /<c:legend>/)
})

test('chartSpaceXml: legend position maps to legendPos; none and direct remove the legend', () => {
  const two = { series: [series('A', [1, 2, 3, 4]), series('B', [4, 3, 2, 1])] }
  const r = refsFor(['A', 'B'], [[1, 2, 3, 4], [4, 3, 2, 1]])
  assert.match(xml(spec('line', undefined, two), r), /<c:legendPos val="b"\/>/, 'several series: a legend by default')
  assert.match(xml(spec('line', { legend: { position: 'top' } }, two), r), /<c:legendPos val="t"\/>/)
  assert.doesNotMatch(xml(spec('line', { legend: { position: 'none' } }, two), r), /<c:legend>/)
  const direct = xml(spec('line', { legend: { position: 'direct' } }, two), r)
  assert.doesNotMatch(direct, /<c:legend>/)
  assert.equal(count(direct, 'c:dLbl'), 2, 'each line is named at its last point')
  assert.match(direct, /<c:showSerName val="1"\/>/)
  assert.doesNotMatch(xml(spec('bar'), refsFor(['A'], [[1, 2, 3, 4]])), /<c:legend>/, 'one series: no legend')
})

test('chartSpaceXml: model text is escaped; no model string reaches an attribute unescaped', () => {
  const evil = '"><c:evil/>&<'
  const s = spec('bar', { title: evil, axes: { y: { title: evil } } })
  const refs = refsFor([evil], [[10, 40, 25, 30]])
  refs.catValues = [evil, 'b', 'c', 'd']
  const x = xml(s, refs)
  parse(x)
  assert.doesNotMatch(x, /<c:evil/)
})

test('chartSpaceXml: line markers follow `markers`; the colors come from the palette, in order', () => {
  const two = { series: [series('A', [1, 2, 3, 4]), series('B', [4, 3, 2, 1])] }
  const r = refsFor(['A', 'B'], [[1, 2, 3, 4], [4, 3, 2, 1]])
  const none = xml(spec('line', { markers: 'none' }, two), r)
  assert.equal(count(none, 'c:symbol'), 2)
  assert.doesNotMatch(none, /<c:symbol val="circle"\/>/)
  assert.match(xml(spec('line', { markers: 'all' }, two), r), /<c:symbol val="circle"\/>/)
  const x = xml(spec('bar', undefined, two), r)
  const sers = x.split('<c:ser>').slice(1)
  assert.match(sers[0] as string, /srgbClr val="3D4FD6"/)
  assert.match(sers[1] as string, /srgbClr val="B8650F"/)
})

test('chartSpaceXml: every element sits in the schema order Excel requires (a series, a plot, an axis)', () => {
  const two = { series: [series('Receita', [10, 40, 25, 30]), series('Margem', [1, 2, 3, 4])] }
  const f: ChartFormat = { highlight: { points: [{ label: 'Sul' }] }, labels: { show: 'max' }, series: [{ name: 'Margem', mark: 'line', axis: 'y2' }], axes: { y: { scale: 'log', min: 1, title: 'R' }, y2: { max: 9 } }, annotations: [{ kind: 'line', axis: 'y', value: 30 }] }
  const x = xml(spec('combo', f, two), { ...refsFor(['Receita', 'Margem'], [[10, 40, 25, 30], [1, 2, 3, 4]]), series: [...refsFor(['Receita', 'Margem'], [[10, 40, 25, 30], [1, 2, 3, 4]]).series, { name: 'Meta', valRef: "'_prism_charts'!$B$2:$B$5", values: [30, 30, 30, 30], role: 'extra', axis: 'y' }] })
  const doc = parse(x)
  const order = (parent: string, expected: string[]) => {
    for (const el of Array.from(doc.getElementsByTagName(parent))) {
      const names = Array.from(el.childNodes).filter((n) => n.nodeType === 1).map((n) => (n as Element).tagName.replace('c:', ''))
      const idx = names.map((n) => expected.indexOf(n))
      assert.ok(!idx.includes(-1), `${parent}: unexpected child in ${names.join(',')}`)
      assert.deepEqual(idx, [...idx].sort((a, b) => a - b), `${parent} children out of order: ${names.join(',')}`)
    }
  }
  order('c:ser', ['idx', 'order', 'tx', 'spPr', 'invertIfNegative', 'marker', 'dPt', 'dLbls', 'cat', 'val', 'smooth'])
  order('c:barChart', ['barDir', 'grouping', 'varyColors', 'ser', 'dLbls', 'gapWidth', 'overlap', 'axId'])
  order('c:lineChart', ['grouping', 'varyColors', 'ser', 'dLbls', 'marker', 'axId'])
  order('c:valAx', ['axId', 'scaling', 'delete', 'axPos', 'majorGridlines', 'title', 'numFmt', 'majorTickMark', 'minorTickMark', 'tickLblPos', 'spPr', 'txPr', 'crossAx', 'crosses', 'crossBetween', 'majorUnit'])
  order('c:catAx', ['axId', 'scaling', 'delete', 'axPos', 'title', 'numFmt', 'majorTickMark', 'minorTickMark', 'tickLblPos', 'spPr', 'txPr', 'crossAx', 'crosses', 'auto', 'lblAlgn', 'lblOffset', 'noMultiLvlLbl'])
  order('c:scaling', ['logBase', 'orientation', 'max', 'min'])
  order('c:chart', ['title', 'autoTitleDeleted', 'plotArea', 'legend', 'plotVisOnly', 'dispBlanksAs'])
  order('c:chartSpace', ['roundedCorners', 'chart', 'spPr', 'txPr'])
  order('c:dLbls', ['dLbl', 'numFmt', 'spPr', 'txPr', 'dLblPos', 'showLegendKey', 'showVal', 'showCatName', 'showSerName', 'showPercent', 'showBubbleSize', 'separator'])
  order('c:dLbl', ['idx', 'numFmt', 'spPr', 'txPr', 'dLblPos', 'showLegendKey', 'showVal', 'showCatName', 'showSerName', 'showPercent', 'showBubbleSize', 'separator'])
})

// ---- sheetChartSpec ---------------------------------------------------------------------------------------------------------------------
test('sheetChartSpec reads the data from the table cells: formulas are unknown, numeric text is a number, the model sends no data', () => {
  const table = { columns: [{ header: 'Região' }, { header: 'Receita' }, { header: 'Custo' }], rows: [['Sul', 10, '3,5'], ['Norte', { v: 4 }, '=B3*2'], ['Leste', '7', 5]] }
  const s = sheetChartSpec(table, { kind: 'bar', categoryColumn: 0, valueColumns: [1, 2], format: { title: 'T' } })!
  assert.equal(s.type, 'bar')
  assert.equal(s.format?.title, 'T')
  assert.deepEqual((s.data as Loose).series.map((x: Loose) => [x.name, x.data.map((p: Loose) => p.value)]), [['Receita', [10, 4, 7]], ['Custo', [null, null, 5]]])
  assert.deepEqual((s.data as Loose).series[0].data.map((p: Loose) => p.label), ['Sul', 'Norte', 'Leste'])
  assert.equal(sheetChartSpec(table, { kind: 'bar', categoryColumn: 9, valueColumns: [1] }), null)
  assert.equal(sheetChartSpec(table, { kind: 'bar', categoryColumn: 0, valueColumns: [] }), null)
  const sc = sheetChartSpec({ columns: [{ header: 'x' }, { header: 'y' }], rows: [[1, 2], [3, 4], ['a', 5]] }, { kind: 'scatter', categoryColumn: 0, valueColumns: [1] })!
  assert.deepEqual((sc.data as Loose).points, [{ x: 1, y: 2, group: 'y' }, { x: 3, y: 4, group: 'y' }], 'a row whose x is not a number is not a point')
})

test('chartSpaceXml: a percent stack defaults its value axis to 0%; an explicit axis or numbers format wins', () => {
  const two = { series: [series('A', [1, 2, 3, 4]), series('B', [4, 3, 2, 1])] }
  const r = refsFor(['A', 'B'], [[1, 2, 3, 4], [4, 3, 2, 1]])
  const axisCode = (x: string) => /<c:valAx>[\s\S]*?<c:numFmt formatCode="([^"]*)"/.exec(x)![1]
  assert.equal(axisCode(xml(spec('bar', { stack: 'percent' }, two), r)), '0%')
  assert.equal(axisCode(xml(spec('area', { stack: 'percent' }, two), r)), '0%')
  assert.equal(axisCode(xml(spec('bar', { stack: 'stacked' }, two), r)), 'General')
  assert.equal(axisCode(xml(spec('bar', { stack: 'percent', numbers: { style: 'number', decimals: 0 } }, two), r)), '#,##0')
  assert.equal(axisCode(xml(spec('bar', { stack: 'percent', axes: { y: { format: { style: 'percent', decimals: 1 } } } }, two), r)), '0.0%')
})

// --- merged from chartOoxml.ch8-qa.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('ch8-qa', () => {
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
})
