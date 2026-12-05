// compileECharts (design-charts.md §R.5): a pure ChartSpec -> ECharts option compiler. Table-tested per type and per format field; the option is
// inspected as JSON-ish data, never as pixels. The renderer never changes the type, the data order or the marks the model asked for.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compileECharts, memoCompileECharts, compileStats, isEChartsType, zoomable, ECHARTS_TYPES } from './compileECharts.ts'
import { DEFAULT_CHART_STRINGS } from './describe.ts'
import { DEFAULT_CHART_THEME } from './theme.ts'
import type { CompileContext } from './compileECharts.ts'
import type { ChartSpec } from '../chartSpec.ts'
import { validateChartSpec } from '../chartSpecValidate.ts'
import { boxStats } from '../chartDerive.ts'
import { FIXTURES, RENDERABLE_TYPES, XSS_SPEC, HOSTILE } from './testFixtures.ts'

const CTX: CompileContext = { theme: DEFAULT_CHART_THEME, width: 640, height: 320, locale: 'en', mode: 'interactive', reducedMotion: false, strings: DEFAULT_CHART_STRINGS }
const compile = (spec: ChartSpec, over: Partial<CompileContext> = {}) => compileECharts(spec, { ...CTX, ...over }) as Record<string, any>
const withFormat = (spec: ChartSpec, format: ChartSpec['format']): ChartSpec => ({ ...spec, format: { ...spec.format, ...format } })
const pts3 = (v: number[]) => v.map((value, i) => ({ label: `c${i}`, value }))
const val = (d: any) => (d && typeof d === 'object' && !Array.isArray(d) && 'value' in d ? d.value : d)
const colorOf = (d: any, s: any) => d?.itemStyle?.color ?? s?.itemStyle?.color
// the indexes of a series' data that carry a visible label
const shown = (s: any): number[] => (s.label?.show ? s.data.map((_: unknown, i: number) => i) : s.data.flatMap((d: any, i: number) => (d?.label?.show ? [i] : [])))

test('every fixture is a spec the validator lets through unchanged', () => {
  for (const t of RENDERABLE_TYPES) {
    const r = validateChartSpec(FIXTURES[t], { locale: 'en' })
    assert.equal(r.fatal, false, t)
    assert.deepEqual(r.issues, [], t)
    assert.deepEqual(r.spec, FIXTURES[t], t)
  }
})

test('every non-map type compiles to an option with a series, no var(), and the spec is not mutated', () => {
  assert.deepEqual([...ECHARTS_TYPES].sort(), [...RENDERABLE_TYPES].sort())
  for (const t of RENDERABLE_TYPES) {
    const spec = FIXTURES[t]
    const before = JSON.stringify(spec)
    const opt = compile(spec)
    assert.ok(Array.isArray(opt.series) && opt.series.length >= 1, `${t}: series`)
    assert.ok(!JSON.stringify(opt, (_k, v) => (typeof v === 'function' ? 'fn' : v)).includes('var('), `${t}: var(`)
    assert.equal(JSON.stringify(spec), before, `${t}: spec mutated`)
    assert.equal(isEChartsType(t), true)
  }
  assert.equal(isEChartsType('choropleth'), false)
  assert.equal(isEChartsType('pointmap'), false)
})

test('the type drawn is the type chosen: each type maps to its own ECharts series kind', () => {
  const kinds = (t: (typeof RENDERABLE_TYPES)[number]) => new Set(compile(FIXTURES[t]).series.map((s: any) => s.type))
  assert.ok(kinds('bar').has('bar') && !kinds('bar').has('line'))
  assert.ok(kinds('line').has('line') && !kinds('line').has('bar'))
  assert.ok(kinds('area').has('line') && compile(FIXTURES.area).series.every((s: any) => s.areaStyle))
  assert.ok(kinds('combo').has('bar') && kinds('combo').has('line'))
  for (const t of ['scatter', 'bubble'] as const) assert.ok(kinds(t).has('scatter'), t)
  assert.ok(kinds('histogram').has('bar'))
  assert.ok(kinds('box').has('boxplot'))
  for (const t of ['heatmap', 'treemap', 'funnel', 'sankey', 'pie'] as const) assert.ok(kinds(t).has(t), t)
  assert.ok(kinds('donut').has('pie'))
  assert.ok(kinds('dumbbell').has('custom'))
  assert.ok(kinds('slope').has('line'))
})

test('bar: the data order is kept; a sort in the format reorders; horizontal swaps the axes and puts the first category on top', () => {
  const given = compile(FIXTURES.bar)
  assert.deepEqual(given.xAxis.data, ['North America', 'EMEA', 'LATAM', 'APAC'])
  assert.deepEqual(given.series[0].data.map(val), [41.2, 27.9, 12.4, 18.1])
  const sorted = compile(withFormat(FIXTURES.bar, { sort: { by: 'value', order: 'desc', series: 'Q2' } }))
  assert.deepEqual(sorted.xAxis.data, ['North America', 'EMEA', 'APAC', 'LATAM'])
  assert.deepEqual(sorted.series[1].data.map(val), [41.5, 30.6, 17, 15], 'every series follows the same order')
  const h = compile(withFormat(FIXTURES.bar, { orientation: 'horizontal' }))
  assert.equal(h.yAxis.type, 'category')
  assert.equal(h.yAxis.inverse, true)
  assert.equal(h.xAxis.type, 'value')
})

test('bar starts at zero by default; axes: log scale, min/max, reverse, hidden, ticks and the number format', () => {
  assert.notEqual(compile(FIXTURES.bar).yAxis.scale, true)
  const a = compile(withFormat(FIXTURES.bar, { axes: { y: { scale: 'log', min: 1, max: 100, reverse: true, ticks: 4, title: 'USD M', format: { style: 'compact' } }, x: { hidden: true } } }))
  assert.equal(a.yAxis.type, 'log')
  assert.equal(a.yAxis.min, 1)
  assert.equal(a.yAxis.max, 100)
  assert.equal(a.yAxis.inverse, true)
  assert.equal(a.yAxis.splitNumber, 4)
  assert.equal(a.yAxis.name, 'USD M')
  assert.equal(a.yAxis.axisLabel.formatter(1200), '1.2K')
  assert.equal(a.xAxis.show, false)
  const pct = compile(withFormat(FIXTURES.bar, { axes: { y: { format: { style: 'percent', decimals: 0 } } } }))
  assert.equal(pct.yAxis.axisLabel.formatter(0.12), '12%')
  const cur = compile(withFormat(FIXTURES.bar, { numbers: { style: 'currency', currency: 'USD', decimals: 0 } }))
  assert.equal(cur.yAxis.axisLabel.formatter(1500), '$1,500')
})

test('a unit with template braces is data, not a formatter template', () => {
  const o = compile(withFormat(FIXTURES.bar, { numbers: { unit: '{a}' } }))
  const text = o.yAxis.axisLabel.formatter(5)
  assert.ok(!/[{}]/.test(text), text)
})

test('highlight: a highlighted series keeps its colour and the others are muted; highlighted points stand out in a single series', () => {
  const s = compile(withFormat(FIXTURES.bar, { highlight: { series: ['Q3'] } })).series
  assert.equal(colorOf(null, s[0]), DEFAULT_CHART_THEME.muted)
  assert.notEqual(colorOf(null, s[1]), DEFAULT_CHART_THEME.muted)
  const normal = compile(withFormat(FIXTURES.bar, { highlight: { series: ['Q3'], others: 'normal' } })).series
  assert.notEqual(colorOf(null, normal[0]), DEFAULT_CHART_THEME.muted)

  const one: ChartSpec = { v: 2, type: 'bar', data: { series: [FIXTURES.bar.data && (FIXTURES.bar.data as any).series[0]] }, format: { highlight: { points: [{ label: 'EMEA' }] } } }
  const d = compile(one).series[0].data
  assert.equal(colorOf(d[1], null), DEFAULT_CHART_THEME.accent)
  for (const i of [0, 2, 3]) assert.equal(colorOf(d[i], null), DEFAULT_CHART_THEME.muted)
  assert.deepEqual(d.map(val), [41.2, 27.9, 12.4, 18.1], 'the data is never touched by a highlight')
})

test('data labels: all, none, last, ends, max, min, extremes and highlighted', () => {
  const line = withFormat(FIXTURES.line, {})
  const idx = (show: any) => shown(compile(withFormat(line, { labels: { show } })).series[0])
  assert.deepEqual(idx('none'), [])
  assert.deepEqual(idx('all'), [0, 1, 2, 3, 4])
  assert.deepEqual(idx('last'), [4])
  assert.deepEqual(idx('ends'), [0, 4])
  assert.deepEqual(idx('max'), [4])
  assert.deepEqual(idx('min'), [0])
  assert.deepEqual(idx('extremes'), [0, 4])
  const hl = shown(compile(withFormat(line, { labels: { show: 'highlighted' }, highlight: { points: [{ label: 'Mar' }] } })).series[0])
  assert.deepEqual(hl, [2])
  const fmt = compile(withFormat(line, { labels: { show: 'last', format: { style: 'number', decimals: 1 } } })).series[0].data[4].label.formatter
  assert.equal(typeof fmt, 'function')
})

test('annotations: a reference line, a band and a note land on the right axis; mean and median are computed here', () => {
  const o = compile(withFormat(FIXTURES.line, {
    annotations: [
      { kind: 'line', axis: 'y', value: 15, label: 'Target', tone: 'target' },
      { kind: 'line', axis: 'y', value: 'mean' },
      { kind: 'band', axis: 'y', from: 12, to: 14, label: 'Zone' },
      { kind: 'note', at: { label: 'Mar' }, text: 'Launch' },
    ],
  }))
  const s = o.series[0]
  const lines = s.markLine.data
  assert.equal(lines[0].yAxis, 15)
  assert.ok(Math.abs(lines[1].yAxis - 13.8) < 1e-9, 'the mean of 10,12,15,14,18')
  assert.deepEqual(s.markArea.data[0].map((e: any) => e.yAxis), [12, 14])
  const note = s.markPoint.data[0]
  assert.deepEqual(note.coord, [2, 15], 'a category is addressed by its index, never by its text')
  assert.equal(note.label.formatter(), 'Launch')
  const h = compile(withFormat(FIXTURES.bar, { orientation: 'horizontal', annotations: [{ kind: 'line', axis: 'y', value: 30 }] }))
  assert.equal(h.series[0].markLine.data[0].xAxis, 30, 'the value axis is the horizontal one')
})

test('legend: auto shows it from two series, none hides it, direct puts the name at the line end', () => {
  assert.equal(compile(FIXTURES.bar).legend.show, true)
  assert.notEqual(compile(FIXTURES.line).legend?.show, true)
  assert.notEqual(compile(withFormat(FIXTURES.bar, { legend: { position: 'none' } })).legend?.show, true)
  assert.equal(compile(withFormat(FIXTURES.bar, { legend: { position: 'bottom' } })).legend.bottom !== undefined, true)
  const d = compile(withFormat(FIXTURES.slope, { legend: { position: 'direct' } }))
  assert.notEqual(d.legend?.show, true)
  const two = compile(withFormat({ ...FIXTURES.line, data: { series: [{ name: 'A', data: (FIXTURES.line.data as any).series[0].data }, { name: 'B', data: (FIXTURES.line.data as any).series[0].data }] } }, { legend: { position: 'direct' } }))
  assert.equal(two.series[0].endLabel.show, true)
  assert.equal(two.series[0].endLabel.formatter(), 'A')
})

test('combo: the second axis, per-series marks and roles', () => {
  const o = compile(FIXTURES.combo)
  assert.equal(o.yAxis.length, 2)
  assert.deepEqual(o.series.map((s: any) => [s.type, s.yAxisIndex ?? 0]), [['bar', 0], ['line', 1]])
  const r = compile(withFormat(FIXTURES.combo, { series: [{ name: 'Revenue', mark: 'bar' }, { name: 'Margin %', mark: 'line', axis: 'y2', role: 'forecast' }] }))
  assert.equal(r.series[1].lineStyle.type, 'dashed')
})

test('stack: stacked shares one stack, percent turns values into shares and caps the axis at 1', () => {
  const st = compile(FIXTURES.area).series
  assert.equal(st[0].stack, st[1].stack)
  assert.ok(st[0].stack)
  const pc = compile(withFormat({ ...FIXTURES.bar }, { stack: 'percent' }))
  assert.ok(Math.abs(pc.series[0].data.map(val)[0] + pc.series[1].data.map(val)[0] - 1) < 1e-9)
  assert.equal(pc.yAxis.max, 1)
})

test('zoom: auto above 60 points, on/off forced, never in static mode', () => {
  const many = (n: number): ChartSpec => ({ v: 2, type: 'line', data: { series: [{ name: 's', data: Array.from({ length: n }, (_, i) => ({ label: `d${i}`, value: i })) }] } })
  assert.equal(compile(many(61)).dataZoom?.length > 0, true)
  assert.equal(compile(many(60)).dataZoom, undefined)
  assert.equal(compile(withFormat(many(5), { interaction: { zoom: 'on' } })).dataZoom?.length > 0, true)
  assert.equal(compile(withFormat(many(200), { interaction: { zoom: 'off' } })).dataZoom, undefined)
  assert.equal(compile(many(200), { mode: 'static' }).dataZoom, undefined)
  assert.equal(zoomable(many(61)), true)
  assert.equal(zoomable(many(5)), false)
  assert.equal(zoomable(FIXTURES.pie), false)
})

test('interaction: tooltip and hover focus in the interactive mode; none in static; reduced motion stops animation', () => {
  const i = compile(FIXTURES.bar)
  assert.ok(i.tooltip)
  assert.equal(i.tooltip.trigger, 'axis')
  assert.equal(i.series[0].emphasis.focus, 'series')
  const s = compile(FIXTURES.bar, { mode: 'static' })
  assert.equal(s.tooltip, undefined)
  assert.equal(s.animation, false)
  assert.equal(compile(FIXTURES.bar, { reducedMotion: true }).animation, false)
  assert.equal(compile(FIXTURES.pie).tooltip.trigger, 'item')
})

test('aria: the option carries the text alternative', () => {
  const o = compile(FIXTURES.bar)
  assert.equal(o.aria.enabled, true)
  assert.match(o.aria.label.description, /EMEA grew fastest/)
  assert.equal(compile(FIXTURES.bar, { decal: true }).aria.decal.show, true)
})

test('tooltips are inert: every model string is escaped by our own formatter', () => {
  const o = compile(XSS_SPEC)
  const html = o.tooltip.formatter([{ axisValueLabel: HOSTILE, name: HOSTILE, seriesName: HOSTILE, value: 3, color: '#123456', marker: '<img src=x onerror=1>' }])
  assert.ok(!/<img|<script|onerror=alert/i.test(html.replace(/&lt;[^]*?&gt;/g, '')), html)
  assert.match(html, /&lt;img/)
  const item = compile(FIXTURES.pie).tooltip.formatter({ name: HOSTILE, seriesName: HOSTILE, value: 5, percent: 50, color: 'javascript:alert(1)' })
  assert.ok(!/<img/.test(item) && !/javascript:/.test(item), item)
  // the option never carries a template string formatter built from the model's text
  const walk = (v: unknown, path: string): void => {
    if (typeof v === 'string' && v.includes(HOSTILE)) assert.ok(!/formatter$/.test(path), `${path} holds hostile text`)
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`)
  }
  walk(o, 'option')
})

test('histogram bins raw values; box computes Tukey statistics; waterfall carries the running total', () => {
  const h = compile(FIXTURES.histogram)
  assert.equal(h.series[0].barCategoryGap, 0)
  assert.equal(h.series[0].data.map(val).reduce((a: number, b: number) => a + b, 0), 10)
  assert.equal(h.xAxis.data.length, 5)

  const b = compile(FIXTURES.box)
  const stats = boxStats((FIXTURES.box.data as any).distributions[0].values)!
  assert.deepEqual(val(b.series.find((s: any) => s.type === 'boxplot').data[0]), [stats.low, stats.q1, stats.median, stats.q3, stats.high])
  const out = b.series.find((s: any) => s.type === 'scatter')
  assert.deepEqual(out.data.map((d: any) => d[1] ?? d.value?.[1]), [40])

  const w = compile(FIXTURES.waterfall)
  assert.deepEqual(w.xAxis.data, ['Start', 'Price', 'Churn', 'Mid', 'Upsell', 'End'])
  const assist = w.series.find((s: any) => s.name === '__assist__' || s.itemStyle?.color === 'transparent')
  assert.ok(assist, 'a transparent assist series')
  assert.deepEqual(assist.data.map(val), [0, 100, 85, 0, 85, 0])
  assert.deepEqual(w.series.find((s: any) => s !== assist).data.map(val), [100, 20, 35, 85, 15, 100])
})

test('pie and donut, funnel, sankey, treemap, heatmap, slope, dumbbell and bullet carry the data as given', () => {
  assert.equal(compile(FIXTURES.pie).series[0].radius[0], 0)
  assert.notEqual(compile(FIXTURES.donut).series[0].radius[0], 0)
  assert.deepEqual(compile(FIXTURES.pie).series[0].data.map((d: any) => [d.name, d.value]), [['A', 50], ['B', 30], ['C', 20]])
  assert.deepEqual(compile(FIXTURES.funnel).series[0].data.map((d: any) => d.name), ['Visits', 'Signups', 'Trials', 'Paid'])
  assert.equal(compile(FIXTURES.funnel).series[0].sort, 'none')
  const sk = compile(FIXTURES.sankey).series[0]
  assert.deepEqual(sk.links.map((l: any) => [l.source, l.target, l.value]), [[0, 1, 6], [0, 2, 4]], 'links point at node indices')
  assert.deepEqual(sk.data.map((n: any) => n.name), ['a', 'b', 'c'])
  assert.equal(sk.label.formatter({ name: 'a' }), 'Budget')
  const tm = compile(FIXTURES.treemap).series[0].data
  assert.equal(tm.find((n: any) => n.name === 'Hardware').children.length, 2)
  assert.equal(tm.find((n: any) => n.name === 'Services').value, 20)
  const hm = compile(FIXTURES.heatmap)
  assert.equal(hm.series[0].data.length, 5, 'the empty cell is not drawn')
  assert.ok(hm.visualMap)
  assert.deepEqual(hm.visualMap.inRange.color, [DEFAULT_CHART_THEME.seqLow, DEFAULT_CHART_THEME.seqHigh])
  const sl = compile(FIXTURES.slope)
  assert.deepEqual(sl.xAxis.data, ['2024', '2025'])
  assert.equal(sl.series.length, 2)
  const db = compile(FIXTURES.dumbbell)
  assert.ok(db.series.some((s: any) => s.type === 'custom' && typeof s.renderItem === 'function'))
  const bu = compile(FIXTURES.bullet)
  assert.ok(bu.series.length >= 2)
  assert.equal(bu.yAxis.type, 'category')
})

test('scatter groups become series and a bubble is sized by the square root of its value', () => {
  assert.equal(compile(FIXTURES.scatter).series.length, 2)
  const b = compile(FIXTURES.bubble).series[0]
  const size = b.symbolSize as (v: number[]) => number
  assert.ok(Math.abs(size([2, 3, 40]) / size([1, 2, 10]) - 2) < 1e-6)
})

test('kpi: the sparkline option and the facts for the tile', () => {
  const o = compile(FIXTURES.kpi)
  assert.deepEqual(o.series[0].data.map(val), [1, 2, 3, 2, 4])
})

test('compile is memoized per (spec, context): the same input compiles once', () => {
  compileStats.reset()
  const spec: ChartSpec = JSON.parse(JSON.stringify(FIXTURES.bar))
  const a = memoCompileECharts(spec, CTX)
  const b = memoCompileECharts(JSON.parse(JSON.stringify(spec)), { ...CTX })
  assert.equal(a, b)
  assert.equal(compileStats.compiles, 1)
  memoCompileECharts(spec, { ...CTX, theme: { ...CTX.theme, accent: '#010203' } })
  assert.equal(compileStats.compiles, 2)
  memoCompileECharts(spec, { ...CTX, width: 900 })
  assert.equal(compileStats.compiles, 3)
})

test('series are keyed by index: ids s0.., groups g0.., helpers h.. ; two series with the same name stay two series', () => {
  const ids = (o: Record<string, any>) => o.series.map((s: any) => s.id)
  assert.deepEqual(ids(compile(FIXTURES.bar)), ['s0', 's1'])
  assert.deepEqual(ids(compile(FIXTURES.scatter)), ['g0', 'g1'])
  assert.ok(compile(FIXTURES.waterfall).series.every((s: any) => /^[sh]\d+$/.test(s.id)))
  // built by hand, bypassing the validator (which makes names unique): compile must not merge them
  const twin: ChartSpec = { v: 2, type: 'bar', data: { series: [{ name: 'Same', data: pts3([1, 2, 3]) }, { name: 'Same', data: pts3([4, 5, 6]) }] } }
  const o = compile(twin)
  assert.equal(o.series.length, 2)
  assert.deepEqual(ids(o), ['s0', 's1'])
  assert.deepEqual(o.series.map((s: any) => s.data.map(val)), [[1, 2, 3], [4, 5, 6]])
  assert.equal(o.legend.selected, undefined, 'legend.selected is never set')
  const same = compile({ v: 2, type: 'line', data: { series: [{ name: 'S', data: pts3([1, 2, 3]) }, { name: 'S', data: pts3([3, 2, 1]) }] }, format: { highlight: { series: ['S'] } } })
  assert.deepEqual(same.series.map((s: any) => s.id), ['s0', 's1'])
})

test('categories are positional: aligned arrays, indices for heatmap cells and boxplot outliers, never [text, value]', () => {
  const holes: ChartSpec = { v: 2, type: 'bar', data: { series: [{ name: 'A', data: [{ label: 'x', value: 1 }, { label: 'y', value: 2 }] }, { name: 'B', data: [{ label: 'y', value: 5 }, { label: 'z', value: 6 }] }] } }
  const o = compile(holes)
  assert.deepEqual(o.xAxis.data, ['x', 'y', 'z'])
  assert.deepEqual(o.series.map((s: any) => s.data.map(val)), [[1, 2, null], [null, 5, 6]])
  const strPair = (v: unknown): boolean => Array.isArray(v) && v.length === 2 && typeof v[0] === 'string'
  for (const t of RENDERABLE_TYPES) {
    for (const s of compile(FIXTURES[t]).series) for (const d of s.data ?? []) assert.ok(!strPair(d) && !strPair(d?.value), `${t}: [text, value] datum`)
  }
  assert.deepEqual(compile(FIXTURES.heatmap).series[0].data.map((d: any) => d.value ?? d).every((v: unknown[]) => v.every((n) => typeof n === 'number')), true)
  assert.equal(compile(FIXTURES.heatmap).dataset, undefined)
})

test('a label that is a prototype key is just a label', () => {
  const spec: ChartSpec = { v: 2, type: 'bar', data: { series: [{ name: '__proto__', data: [{ label: 'constructor', value: 1 }, { label: 'toString', value: 2 }, { label: '__proto__', value: 3 }] }] }, format: { highlight: { points: [{ label: 'constructor' }] }, labels: { show: 'highlighted' } } }
  const o = compile(spec)
  assert.deepEqual(o.xAxis.data, ['constructor', 'toString', '__proto__'])
  assert.deepEqual(o.series[0].data.map(val), [1, 2, 3])
  assert.deepEqual(shown(o.series[0]), [0])
})

test('found by looking at the screenshots: padded value axes, a heatmap highlight, readable labels on dimmed tiles', () => {
  // a marker at the extreme of a scatter, bubble or dumbbell axis is not cut off
  for (const t of ['scatter', 'bubble'] as const) {
    const o = compile(FIXTURES[t])
    assert.deepEqual(o.xAxis.boundaryGap?.length, 2, t)
    assert.deepEqual(o.yAxis.boundaryGap?.length, 2, t)
  }
  assert.equal(compile(FIXTURES.dumbbell).xAxis.boundaryGap?.length, 2)
  assert.equal(compile(FIXTURES.bar).yAxis.boundaryGap, undefined, 'a bar axis keeps its zero baseline')
  // a heatmap highlight keeps the named row or column and dims the rest
  const hm = compile(withFormat(FIXTURES.heatmap, { highlight: { points: [{ label: 'Sudeste' }] } })).series[0].data
  const dimmed = hm.filter((d: any) => d.itemStyle.opacity < 1).map((d: any) => d.value.slice(0, 2).join(','))
  assert.deepEqual(dimmed.sort(), ['0,0', '0,1', '1,0'].sort(), 'only the Sul and Norte cells are dimmed')
  // a dimmed treemap tile takes the text colour for its label; a funnel keeps a label colour that exists
  const tm = compile(withFormat(FIXTURES.treemap, { highlight: { points: [{ label: 'Laptops' }] } })).series[0].data
  const services = tm.find((n: any) => n.name === 'Services')
  assert.notEqual(services.itemStyle.color, DEFAULT_CHART_THEME.series[1], 'a dimmed tile is blended into the surface')
  assert.equal(services.label.color, DEFAULT_CHART_THEME.text)
  assert.equal(tm.find((n: any) => n.name === 'Hardware').children.find((n: any) => n.name === 'Laptops').itemStyle.color, DEFAULT_CHART_THEME.series[0])
  assert.ok(compile(withFormat(FIXTURES.funnel, { highlight: { points: [{ label: 'Visits' }] } })).series[0].data.every((d: any) => /^#[0-9a-f]{6}$/i.test(d.label.color)))
})

// ---- QA r1 fix round: the sweep for name-keyed lookups ---------------------------------------------------------------------------------

test('format.series is resolved once to indices: with a repeated name only the first series takes the format, the second stays itself', () => {
  const twin: ChartSpec = {
    v: 2, type: 'combo',
    data: { series: [{ name: 'Same', data: pts3([1, 2, 3]) }, { name: 'Same', data: pts3([4, 5, 6]) }] },
    format: { series: [{ name: 'Same', mark: 'line', axis: 'y2' }] },
  }
  const o = compile(twin)
  assert.deepEqual(o.series.map((s: any) => [s.id, s.type, s.yAxisIndex ?? 0]), [['s0', 'line', 1], ['s1', 'line', 0]], 'the format landed on s0 only; s1 keeps the combo default')
})

test('a reference line on y rides the first series bound to y, not series 0 when that one is on y2', () => {
  const spec: ChartSpec = {
    v: 2, type: 'combo',
    data: { series: [{ name: 'Margin', data: pts3([10, 15, 12]) }, { name: 'Revenue', data: pts3([100, 120, 90]) }] },
    format: {
      series: [{ name: 'Margin', mark: 'line', axis: 'y2' }, { name: 'Revenue', mark: 'bar', axis: 'y' }],
      annotations: [{ kind: 'line', axis: 'y', value: 100, label: 'Target' }, { kind: 'line', axis: 'y2', value: 12 }],
    },
  }
  const o = compile(spec)
  assert.equal(o.series[0].markLine.data[0].yAxis, 12, 'the y2 line is on the y2 series')
  assert.equal(o.series[1].markLine.data[0].yAxis, 100, 'the y line is on the y series')
})

test('a combo draws bar labels inside and gives line labels a pill, so Q2 values do not overlap', () => {
  const o = compile(withFormat(FIXTURES.combo, { labels: { show: 'all' } }))
  assert.equal(o.series[0].label.position, 'inside')
  assert.equal(o.series[1].label.position, 'top')
  assert.equal(o.series[1].label.backgroundColor, DEFAULT_CHART_THEME.surface)
  // a plain bar chart keeps its labels outside
  assert.equal(compile(withFormat(FIXTURES.bar, { labels: { show: 'all' } })).series[0].label.position, 'top')
})

test('an unqualified scatter reference matches that label in every group; a qualified one only its group', () => {
  const spec = (ref: Record<string, unknown>): ChartSpec => ({
    v: 2, type: 'scatter',
    data: { points: [{ x: 1, y: 1, label: 'shared', group: 'A' }, { x: 9, y: 9, label: 'shared', group: 'B' }, { x: 5, y: 5, label: 'other', group: 'A' }] },
    format: { highlight: { points: [ref as any] } },
  })
  const colors = (o: Record<string, any>) => o.series.map((s: any) => s.data.map((d: any) => d.itemStyle.color))
  const both = colors(compile(spec({ label: 'shared' })))
  assert.deepEqual(both, [[DEFAULT_CHART_THEME.accent, DEFAULT_CHART_THEME.muted], [DEFAULT_CHART_THEME.accent]])
  const onlyB = colors(compile(spec({ series: 'B', label: 'shared' })))
  assert.deepEqual(onlyB, [[DEFAULT_CHART_THEME.muted, DEFAULT_CHART_THEME.muted], [DEFAULT_CHART_THEME.accent]])
  const none = colors(compile(spec({ series: 'A', label: 'missing' })))
  assert.deepEqual(none.flat().every((c: string) => c !== DEFAULT_CHART_THEME.muted), true, 'an unknown reference mutes nothing')
})
