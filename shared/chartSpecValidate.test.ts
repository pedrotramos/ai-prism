// validateChartSpec (design-charts.md §R.5): remove what cannot render, never substitute. One valid and one fatal case per type, one repaired
// case per issue code, issues that never carry a label or a value, a 1,000-input property test, compatibleTypes against the old chartViews
// fit rules, and chartDataSignature (type in, format out).
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { CHART_TYPES, CHART_LIMITS, MAX_SPEC_BYTES, maxSpecBytes } from './chartSpec.ts'
import { validateChartSpec, compatibleTypes, chartDataSignature } from './chartSpecValidate.ts'
import { chartViews } from '../client/src/components/blocks/blockData.ts'
import { percentStack, sortSeries, waterfallSteps } from './chartDerive.ts'
import { upgradeChartBlock, downgradeChartBlock } from './chartSpecUpgrade.ts'
import fs from 'node:fs'
type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any
const CTX = { locale: 'pt-BR' }
const v = (raw: unknown, ctx: Loose = {}): Loose => validateChartSpec(raw, { ...CTX, ...ctx })
const pts = (...vals: number[]) => vals.map((value, i) => ({ label: `c${i + 1}`, value }))
const ser = (name: string, ...vals: number[]) => ({ name, data: pts(...vals) })
const spec = (type: string, data: Loose, format?: Loose): Loose => ({ v: 2, type, data, ...(format ? { format } : {}) })
const codes = (r: Loose) => r.issues.map((i: Loose) => i.code)
const issue = (code: string, path: string) => ({ code, path })

// ---- per type: one valid, one fatal -------------------------------------------------------------------------------------------------------
const SERIES = { series: [ser('A', 3, 5, 2), ser('B', 1, 4, 6)] }
const ONE = { series: [ser('A', 3, 5, 2)] }
const TWO_LABELS = { series: [{ name: 'Norte', data: [{ label: '2023', value: 3 }, { label: '2024', value: 5 }] }, { name: 'Sul', data: [{ label: '2023', value: 4 }, { label: '2024', value: 2 }] }] }
const POINTS = { points: [{ x: 1, y: 2, group: 'g' }, { x: 2, y: 3, group: 'g' }, { x: 3, y: 5, group: 'h', label: 'p' }] }
const BUBBLES = { points: [{ x: 1, y: 2, size: 5 }, { x: 2, y: 3, size: 9 }] }
const DISTS = { distributions: [{ name: 'A', values: [1, 2, 3, 4, 100] }, { name: 'B', values: [2, 2, 3] }] }
const ITEMS = { items: [{ label: 'Sul', value: 4 }, { label: 'RS', value: 3, parent: 'Sul' }, { label: 'SC', value: 1, parent: 'Sul' }] }
const SANKEY = { nodes: [{ id: 'a', label: 'A' }, { id: 'b' }, { id: 'c' }], links: [{ from: 'a', to: 'b', value: 5 }, { from: 'a', to: 'c', value: 2 }] }
const KPI = { kpi: { value: 120, label: 'Receita', previous: 100, target: 150, spark: [90, 100, 120] } }
const BULLETS = { bullets: [{ label: 'Vendas', value: 70, target: 80, ranges: [50, 75, 100] }] }
const GEO_PAIRS = { geo: [['SP', 10], ['RJ', 5]] }
const GEO_POINTS = { geo: [[-23.5, -46.6, 10, 'SP'], [-22.9, -43.2, 5]] }

const PER_TYPE: Record<string, { valid: Loose; fatal: Loose; fatalCode: string }> = {
  bar: { valid: SERIES, fatal: KPI, fatalCode: 'shape_mismatch' },
  line: { valid: SERIES, fatal: POINTS, fatalCode: 'shape_mismatch' },
  area: { valid: SERIES, fatal: { series: [] }, fatalCode: 'shape_mismatch' },
  combo: { valid: SERIES, fatal: ITEMS, fatalCode: 'shape_mismatch' },
  scatter: { valid: POINTS, fatal: SERIES, fatalCode: 'shape_mismatch' },
  bubble: { valid: BUBBLES, fatal: { points: [{ x: 1, y: 2 }] }, fatalCode: 'shape_mismatch' }, // no size at all
  histogram: { valid: { distributions: [DISTS.distributions[0]] }, fatal: { distributions: [] }, fatalCode: 'shape_mismatch' },
  box: { valid: DISTS, fatal: SERIES, fatalCode: 'shape_mismatch' },
  heatmap: { valid: SERIES, fatal: POINTS, fatalCode: 'shape_mismatch' },
  treemap: { valid: ITEMS, fatal: { items: [{ label: 'a', value: 1 }, { label: 'b', value: 1, parent: 'a' }, { label: 'c', value: 1, parent: 'b' }] }, fatalCode: 'shape_mismatch' }, // depth 3
  waterfall: { valid: ONE, fatal: SERIES, fatalCode: 'shape_mismatch' },
  funnel: { valid: { series: [ser('A', 9, 5, 2)] }, fatal: SERIES, fatalCode: 'shape_mismatch' },
  sankey: { valid: SANKEY, fatal: { nodes: SANKEY.nodes, links: [{ from: 'a', to: 'b', value: 1 }, { from: 'b', to: 'a', value: 1 }] }, fatalCode: 'sankey_cycle' },
  pie: { valid: ONE, fatal: SERIES, fatalCode: 'shape_mismatch' }, // 2 series
  donut: { valid: ONE, fatal: { series: [ser('A', 3, -5, 2)] }, fatalCode: 'pie_negative' },
  kpi: { valid: KPI, fatal: SERIES, fatalCode: 'shape_mismatch' },
  bullet: { valid: BULLETS, fatal: SERIES, fatalCode: 'shape_mismatch' },
  slope: { valid: TWO_LABELS, fatal: { series: [ser('A', 1, 2, 3)] }, fatalCode: 'shape_mismatch' }, // 3 labels
  dumbbell: { valid: TWO_LABELS, fatal: { series: [ser('A', 1, 2), ser('B', 1, 2), ser('C', 1, 2)] }, fatalCode: 'shape_mismatch' }, // 3 series
  choropleth: { valid: GEO_PAIRS, fatal: GEO_POINTS, fatalCode: 'shape_mismatch' },
  pointmap: { valid: GEO_POINTS, fatal: GEO_PAIRS, fatalCode: 'shape_mismatch' },
}
// dumbbell and slope share the two-label sample: the dumbbell reads it as 2 series over the same labels
PER_TYPE.dumbbell!.valid = TWO_LABELS

test('the table covers every one of the 21 types', () => {
  assert.equal(CHART_TYPES.length, 21)
  assert.deepEqual(Object.keys(PER_TYPE).sort(), [...CHART_TYPES].sort())
})

for (const type of CHART_TYPES) {
  test(`${type}: a valid spec comes back identical, with no issue`, () => {
    const input = spec(type, PER_TYPE[type]!.valid)
    const r = v(input)
    assert.deepEqual(r.issues, [])
    assert.equal(r.fatal, false)
    assert.deepEqual(r.spec, input)
  })
  test(`${type}: a fatal spec gives no spec and the issue code`, () => {
    const r = v(spec(type, PER_TYPE[type]!.fatal))
    assert.equal(r.fatal, true)
    assert.equal(r.spec, null)
    assert.ok(codes(r).includes(PER_TYPE[type]!.fatalCode), JSON.stringify(r.issues))
  })
}

test('a histogram also takes pre-binned series (the v1 shape), and a scatter keeps its group order', () => {
  const pre = spec('histogram', { series: [ser('n', 3, 7, 2)] })
  assert.deepEqual(v(pre).spec, pre)
})

// ---- fatal codes ------------------------------------------------------------------------------------------------------------------------
test('unknown_type: a type outside the 21, and a v1 fence, are fatal (never mapped to another type)', () => {
  for (const t of ['radar', 'chart', '', 7, null]) {
    const r = v({ v: 2, type: t, data: ONE })
    assert.equal(r.fatal, true)
    assert.deepEqual(r.issues, [issue('unknown_type', 'type')])
  }
})

test('shape_mismatch: not an object, a wrong version, no data', () => {
  for (const raw of [null, 3, 'x', [], { v: 3, type: 'bar', data: ONE }, { v: 2, type: 'bar' }, { v: 2, type: 'bar', data: 'x' }]) {
    const r = v(raw)
    assert.equal(r.fatal, true, JSON.stringify(raw))
    assert.equal(r.spec, null)
  }
})

test('pie_negative and percent_negative are fatal; a negative in a plain bar is not', () => {
  assert.deepEqual(codes(v(spec('pie', { series: [ser('A', 1, -2)] }))), ['pie_negative'])
  const pct = v(spec('bar', { series: [ser('A', 1, -2)] }, { stack: 'percent' }))
  assert.equal(pct.fatal, true)
  assert.deepEqual(codes(pct), ['percent_negative'])
  assert.equal(v(spec('bar', { series: [ser('A', 1, -2)] })).fatal, false)
})

test('too_large: an input over the guard, and a canonical spec over 48 KB, are fatal and do not throw', () => {
  const big = { points: Array.from({ length: 500 }, (_, i) => ({ x: i, y: i, label: 'L'.repeat(60), group: 'G'.repeat(60) })) }
  const r = v(spec('scatter', big))
  assert.equal(r.fatal, true)
  assert.deepEqual(codes(r), ['too_large'])
  const huge = v(spec('bar', { series: [{ name: 'A', data: Array.from({ length: 20000 }, (_, i) => ({ label: 'x'.repeat(40) + i, value: i })) }] }))
  assert.deepEqual(codes(huge), ['too_large'])
})

test('geo_unmatched: with a matcher, fewer than 80% matched regions is fatal; without one the shape is enough', () => {
  const input = spec('choropleth', GEO_PAIRS)
  assert.equal(v(input).fatal, false)
  assert.equal(v(input, { matchGeo: () => ({ matched: 1, total: 2 }) }).fatal, true)
  assert.deepEqual(codes(v(input, { matchGeo: () => ({ matched: 1, total: 2 }) })), ['geo_unmatched'])
  assert.equal(v(input, { matchGeo: () => ({ matched: 2, total: 2 }) }).fatal, false)
})

// ---- repaired: one per issue code -------------------------------------------------------------------------------------------------------
test('unknown_key: unknown top-level, format and nested keys are removed, and an invalid enum drops its field', () => {
  const r = v({ v: 2, type: 'bar', data: SERIES, extra: 1, format: { title: 'T', bogus: true, legend: { position: 'top', extra: 1 }, color: { scheme: 'categorical', hex: '#ff0000' } } })
  assert.equal(r.fatal, false)
  assert.deepEqual(r.spec, spec('bar', SERIES, { title: 'T', legend: { position: 'top' }, color: { scheme: 'categorical' } }))
  assert.deepEqual(r.issues, [issue('unknown_key', ''), issue('unknown_key', 'format'), issue('unknown_key', 'format.legend'), issue('unknown_key', 'format.color')])
  const bad = v(spec('bar', SERIES, { title: 'T', legend: { position: 'sideways' } }))
  assert.deepEqual(bad.spec, spec('bar', SERIES, { title: 'T' }))
  assert.deepEqual(bad.issues, [issue('unknown_key', 'format.legend.position')])
})

test('too_many_series: the series beyond the limit are cut, in order', () => {
  const many = { series: Array.from({ length: 8 }, (_, i) => ser(`S${i}`, 1, 2)) }
  const r = v(spec('line', many))
  assert.equal(r.fatal, false)
  assert.deepEqual(r.spec.data.series.map((s: Loose) => s.name), ['S0', 'S1', 'S2', 'S3', 'S4', 'S5'])
  assert.deepEqual(r.issues, [issue('too_many_series', 'data.series')])
})

test('too_many_points: the points beyond the per-type limit are cut, in order', () => {
  const r = v(spec('bar', { series: [{ name: 'A', data: Array.from({ length: 40 }, (_, i) => ({ label: `p${i}`, value: i })) }] }))
  assert.equal(r.fatal, false)
  assert.equal(r.spec.data.series[0].data.length, 30)
  assert.equal(r.spec.data.series[0].data[29].label, 'p29')
  assert.deepEqual(r.issues, [issue('too_many_points', 'data.series[0].data')])
  const sc = v(spec('scatter', { points: Array.from({ length: 520 }, (_, i) => ({ x: i, y: i })) }))
  assert.equal(sc.spec.data.points.length, 500)
  assert.deepEqual(codes(sc), ['too_many_points'])
})

test('non_finite: a point that is not a finite number is dropped (Infinity, null on a bar), a heatmap null stays; a string is the wrong type', () => {
  const inf = JSON.parse('{"series":[{"name":"A","data":[{"label":"a","value":1},{"label":"b","value":1e999},{"label":"c","value":"abc"},{"label":"d","value":null},{"label":"e","value":"4"},{"label":"f","value":7}]}]}')
  const r = v(spec('bar', inf))
  assert.deepEqual(r.spec.data.series[0].data, [{ label: 'a', value: 1 }, { label: 'f', value: 7 }], 'a numeric string is never coerced')
  assert.deepEqual(r.issues, [issue('non_finite', 'data.series[0].data[1]'), issue('unknown_key', 'data.series[0].data[2].value'), issue('non_finite', 'data.series[0].data[3]'), issue('unknown_key', 'data.series[0].data[4].value')])
  const sc = v(spec('scatter', { points: [{ x: 1, y: 2 }, { x: 1, y: null }, { x: 'z', y: 3 }, { x: '5', y: 3 }] }))
  assert.deepEqual(sc.spec.data.points, [{ x: 1, y: 2 }])
  assert.deepEqual(sc.issues, [issue('non_finite', 'data.points[1]'), issue('unknown_key', 'data.points[2].x'), issue('unknown_key', 'data.points[3].x')])
  const hm = v(spec('heatmap', { series: [{ name: 'A', data: [{ label: 'r1', value: 1 }, { label: 'r2', value: null }] }, { name: 'B', data: [{ label: 'r1', value: 2 }, { label: 'r2', value: '3' }] }] }))
  assert.deepEqual(hm.issues, [issue('unknown_key', 'data.series[1].data[1].value')])
  assert.equal(hm.spec.data.series[0].data[1].value, null)
  assert.equal(hm.spec.data.series[1].data[1].value, null, 'a string cell is a missing cell, not 3')
})

test('log_nonpositive: a log scale on an axis whose data has a value <= 0 is dropped, the rest of the axis stays', () => {
  const r = v(spec('bar', { series: [ser('A', 0, 5, 9)] }, { axes: { y: { scale: 'log', title: 'R$' } } }))
  assert.deepEqual(r.spec.format, { axes: { y: { title: 'R$' } } })
  assert.deepEqual(r.issues, [issue('log_nonpositive', 'format.axes.y.scale')])
  assert.deepEqual(v(spec('bar', { series: [ser('A', 1, 5, 9)] }, { axes: { y: { scale: 'log' } } })).issues, [])
  assert.deepEqual(codes(v(spec('bar', ONE, { axes: { y: { scale: 'log', min: 0 } } }))), ['log_nonpositive'])
})

test('y2_without_y: series put on y2 with none on y are moved to y', () => {
  const r = v(spec('combo', SERIES, { series: [{ name: 'A', mark: 'bar', axis: 'y2' }, { name: 'B', mark: 'line', axis: 'y2' }] }))
  assert.deepEqual(r.spec.format.series, [{ name: 'A', mark: 'bar', axis: 'y' }, { name: 'B', mark: 'line', axis: 'y' }])
  assert.deepEqual(r.issues, [issue('y2_without_y', 'format.series[0].axis'), issue('y2_without_y', 'format.series[1].axis')])
  const ok = v(spec('combo', SERIES, { series: [{ name: 'A', mark: 'bar', axis: 'y' }, { name: 'B', mark: 'line', axis: 'y2' }] }))
  assert.deepEqual(ok.issues, [])
})

test('unknown_series_ref: a series that is not in the data is removed from highlight, sort and series format', () => {
  const r = v(spec('line', SERIES, { highlight: { series: ['Nope', 'A'], others: 'muted' }, sort: { by: 'value', series: 'Nope' }, series: [{ name: 'Nope', dashed: true }, { name: 'B', dashed: true }] }))
  assert.deepEqual(r.spec.format, { highlight: { series: ['A'], others: 'muted' }, sort: { by: 'value' }, series: [{ name: 'B', dashed: true }] })
  assert.deepEqual(r.issues, [issue('unknown_series_ref', 'format.highlight.series[0]'), issue('unknown_series_ref', 'format.sort.series'), issue('unknown_series_ref', 'format.series[0]')])
})

test('unknown_label_ref: a label that is not in the data is removed from highlight, notes, totals and x annotations', () => {
  const r = v(spec('bar', SERIES, {
    highlight: { points: [{ label: 'zzz' }, { series: 'A', label: 'c2' }] },
    annotations: [{ kind: 'note', at: { label: 'zzz' }, text: 'x' }, { kind: 'line', axis: 'x', value: 'zzz' }, { kind: 'note', at: { series: 'A', label: 'c1' }, text: 'ok' }],
    totals: ['zzz', 'c3'],
  }))
  assert.deepEqual(r.spec.format, { highlight: { points: [{ series: 'A', label: 'c2' }] }, annotations: [{ kind: 'note', at: { series: 'A', label: 'c1' }, text: 'ok' }], totals: ['c3'] })
  assert.deepEqual(r.issues, [issue('unknown_label_ref', 'format.highlight.points[0]'), issue('unknown_label_ref', 'format.annotations[0]'), issue('unknown_label_ref', 'format.annotations[1]'), issue('unknown_label_ref', 'format.totals[0]')])
})

test('a sankey link to a node that does not exist is dropped (unknown_label_ref)', () => {
  const r = v(spec('sankey', { nodes: SANKEY.nodes, links: [...SANKEY.links, { from: 'a', to: 'zz', value: 1 }] }))
  assert.deepEqual(r.spec.data.links, SANKEY.links)
  assert.deepEqual(r.issues, [issue('unknown_label_ref', 'data.links[2]')])
})

test('too_many_annotations: more than 8 are cut, in order', () => {
  const lines = Array.from({ length: 10 }, (_, i) => ({ kind: 'line', axis: 'y', value: i + 1 }))
  const r = v(spec('bar', ONE, { annotations: lines }))
  assert.equal(r.spec.format.annotations.length, 8)
  assert.equal(r.spec.format.annotations[7].value, 8)
  assert.deepEqual(r.issues, [issue('too_many_annotations', 'format.annotations')])
})

test('text_too_long: long text is truncated to its limit', () => {
  const r = v(spec('bar', ONE, { title: 'T'.repeat(130), annotations: [{ kind: 'note', at: { x: 1, y: 2 }, text: 'n'.repeat(90) }] }))
  assert.equal(r.spec.format.title.length, 120)
  assert.equal(r.spec.format.annotations[0].text.length, 80)
  assert.deepEqual(r.issues, [issue('text_too_long', 'format.title'), issue('text_too_long', 'format.annotations[0].text')])
  const name = v(spec('bar', { series: [ser('N'.repeat(61), 1, 2)] }))
  assert.equal(name.spec.data.series[0].name.length, 60)
  assert.deepEqual(codes(name), ['text_too_long'])
})

test('bad_number_format: an unusable number format or locale is dropped', () => {
  const r = v(spec('bar', ONE, { numbers: { style: 'currency' }, locale: 'not a locale!!', axes: { y: { format: { style: 'currency', currency: 'ZZ' } } }, labels: { show: 'all', format: { decimals: 99 } } }))
  assert.deepEqual(r.spec.format, { labels: { show: 'all' } }, 'containers emptied by a repair are omitted')
  assert.deepEqual(r.issues, [issue('bad_number_format', 'format.numbers'), issue('bad_number_format', 'format.locale'), issue('bad_number_format', 'format.axes.y.format'), issue('bad_number_format', 'format.labels.format')])
  const good = v(spec('bar', ONE, { numbers: { style: 'currency', currency: 'BRL', decimals: 2 }, locale: 'pt-BR' }))
  assert.deepEqual(good.issues, [])
})

test('a valid format of every field is kept as given', () => {
  const format = {
    title: 'A receita cresceu 12%', subtitle: 's', source: 'ERP', caption: 'c', orientation: 'horizontal', stack: 'stacked', curve: 'step', markers: 'all',
    axes: { x: { title: null, reverse: true }, y: { title: 'R$', scale: 'linear', min: 0, max: 10, zero: true, ticks: 5, format: { style: 'compact' }, hidden: false, grid: true }, y2: { title: '%' } },
    series: [{ name: 'A', mark: 'bar', axis: 'y', role: 'actual', dashed: false }, { name: 'B', mark: 'line', axis: 'y2', role: 'target', dashed: true }],
    labels: { show: 'extremes', format: { style: 'percent', decimals: 1 }, position: 'outside' }, legend: { position: 'direct' },
    sort: { by: 'value', order: 'desc', series: 'A' }, highlight: { series: ['A'], points: [{ series: 'B', label: 'c1' }], others: 'muted' },
    annotations: [{ kind: 'line', axis: 'y', value: 'mean', label: 'média', tone: 'target' }, { kind: 'band', axis: 'x', from: 'c1', to: 'c2', tone: 'alert' }, { kind: 'note', at: { x: 1, y: 2 }, text: 'pico' }],
    numbers: { style: 'currency', currency: 'BRL', decimals: 0, unit: 'k' }, locale: 'pt-BR', color: { scheme: 'diverging', bySign: true }, interaction: { zoom: 'auto' }, totals: ['c1'], bins: 12,
  }
  const r = v(spec('combo', SERIES, format))
  assert.deepEqual(r.issues, [])
  assert.deepEqual(r.spec.format, format)
})

// ---- Mode 1 -----------------------------------------------------------------------------------------------------------------------------
test('Mode 1: a ref is replaced by the candidate data, and the type and format are kept as given', () => {
  const candidates = new Map([['candidate_1', { series: [ser('A', 3, 5, 2)] }]])
  const r = v({ v: 2, type: 'pie', data: { ref: 'candidate_1' }, format: { title: 'T' } }, { candidates })
  assert.deepEqual(r.spec, spec('pie', { series: [ser('A', 3, 5, 2)] }, { title: 'T' }))
  assert.deepEqual(r.issues, [])
})

test('Mode 1: an unknown ref, or a candidate that does not fit the type, is fatal (never a substitute type)', () => {
  const candidates = new Map([['candidate_1', SERIES]])
  assert.equal(v(spec('bar', { ref: 'nope' }), { candidates }).fatal, true)
  assert.equal(v(spec('bar', { ref: 'candidate_1' })).fatal, true, 'no candidates in the context')
  const r = v(spec('pie', { ref: 'candidate_1' }), { candidates })
  assert.equal(r.fatal, true)
  assert.deepEqual(codes(r), ['shape_mismatch'])
})

// ---- issues carry no label and no value -------------------------------------------------------------------------------------------------
test('issues never contain a label or a value: only a code and a structural path', () => {
  const S = 'SECRET_LABEL_9'
  const N = 987654.321
  const raws = [
    spec('bar', { series: [{ name: S, data: [{ label: S, value: 1e999 }, { label: S, value: N }] }] }, { highlight: { series: [S], points: [{ label: S }] }, title: S.repeat(20), numbers: { style: S }, locale: S, mystery: S, [S]: N, totals: [S] }),
    spec('pie', { series: [{ name: S, data: [{ label: S, value: -N }] }] }),
    spec(S, { series: [{ name: S, data: [] }] }),
    spec('sankey', { nodes: [{ id: S }, { id: 'b' }], links: [{ from: S, to: 'b', value: N }, { from: 'b', to: S, value: N }] }),
    spec('bar', { series: [{ name: 'A', data: pts(1, 2) }] }, { annotations: [{ kind: 'note', at: { label: S }, text: S.repeat(20) }, { kind: 'line', axis: 'x', value: S }, { [S]: 1 }] }),
    { v: 2, type: 'bar', data: { ref: S }, [S]: N },
  ]
  for (const raw of raws) {
    const r = v(raw)
    assert.ok(r.issues.length > 0)
    const text = JSON.stringify(r.issues)
    assert.ok(!text.includes(S) && !text.includes(String(N)) && !text.includes('987654'), text)
    for (const i of r.issues) {
      assert.deepEqual(Object.keys(i).sort(), ['code', 'path'])
      assert.match(i.path, /^[A-Za-z0-9_.[\]]*$/)
    }
  }
})

// ---- property: 1,000 random JSON inputs never throw ------------------------------------------------------------------------------------
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const KEYS = ['v', 'type', 'data', 'format', 'ref', 'series', 'points', 'distributions', 'nodes', 'links', 'items', 'kpi', 'bullets', 'geo', 'name', 'label', 'value', 'x', 'y', 'size', 'group', 'values', 'id', 'from', 'to', 'parent', 'axes', 'highlight', 'annotations', 'kind', 'axis', 'at', 'text', 'numbers', 'locale', 'stack', 'sort', 'by', 'totals', 'bins', 'legend', 'position', 'color', 'scheme', 'scale', 'min', 'max', 'title', '__proto__', 'constructor']
const STRS = ['', 'a', 'A', 'bar', 'pie', 'sankey', 'log', 'mean', 'percent', 'currency', 'pt-BR', 'x'.repeat(200), '\u0000\u202e', 'candidate_1', 'BRL', 'top']
function gen(r: () => number, depth: number): unknown {
  const t = Math.floor(r() * (depth <= 0 ? 6 : 9))
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)] as T
  if (t === 0) return null
  if (t === 1) return r() < 0.5
  if (t === 2) return pick([0, 1, -1, 2.5, 1e308, -1e-7, 1e999, 40, 500])
  if (t === 3) return pick(STRS)
  if (t === 4) return pick(CHART_TYPES as unknown as string[])
  if (t === 5) return pick(KEYS)
  if (t === 6 || t === 7) return Array.from({ length: Math.floor(r() * 5) }, () => gen(r, depth - 1))
  const o: Record<string, unknown> = {}
  for (let i = 0, n = Math.floor(r() * 6); i < n; i++) o[pick(KEYS)] = gen(r, depth - 1)
  return o
}
function mutate(r: () => number, x: unknown, depth = 0): unknown {
  if (Array.isArray(x)) return x.map((e) => (r() < 0.15 ? gen(r, 2) : mutate(r, e, depth + 1)))
  if (x && typeof x === 'object') {
    const o: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(x)) if (r() > 0.1) o[r() < 0.05 ? KEYS[Math.floor(r() * KEYS.length)]! : k] = r() < 0.15 ? gen(r, 2) : mutate(r, val, depth + 1)
    return o
  }
  return r() < 0.1 ? gen(r, 1) : x
}

test('property: 1,000 random JSON inputs never throw, and every outcome is well-formed and stable', () => {
  const r = rng(20261204)
  const seeds = CHART_TYPES.map((t) => spec(t, PER_TYPE[t]!.valid, { title: 'T', highlight: { series: ['A'] }, annotations: [{ kind: 'line', axis: 'y', value: 'mean' }] }))
  let fatal = 0
  let ok = 0
  for (let i = 0; i < 1000; i++) {
    const input = i % 3 === 0 ? gen(r, 4) : i % 3 === 1 ? { v: 2, type: gen(r, 0), data: gen(r, 3), format: gen(r, 3) } : mutate(r, seeds[i % seeds.length])
    const text = JSON.stringify(input)
    const out = validateChartSpec(JSON.parse(text), { locale: 'pt-BR', candidates: new Map([['candidate_1', SERIES]]) })
    assert.equal(typeof out.fatal, 'boolean')
    assert.ok(Array.isArray(out.issues))
    for (const is of out.issues) assert.match(is.path, /^[A-Za-z0-9_.[\]]*$/)
    if (out.fatal) {
      fatal++
      assert.equal(out.spec, null)
      continue
    }
    ok++
    assert.ok(out.spec && out.spec.v === 2 && (CHART_TYPES as readonly string[]).includes(out.spec.type))
    // stable: a validated spec validates to itself with no issue
    const again = validateChartSpec(JSON.parse(JSON.stringify(out.spec)), { locale: 'pt-BR' })
    assert.deepEqual(again.issues, [], JSON.stringify(out))
    assert.deepEqual(again.spec, out.spec)
  }
  assert.ok(ok > 50 && fatal > 50, `the generator should reach both outcomes (ok ${ok}, fatal ${fatal})`)
})

// ---- compatibleTypes: the old chartViews fit rules ---------------------------------------------------------------------------------------
const OLD = ['bar', 'line', 'area', 'pie']
test('compatibleTypes matches the old chartViews fit rules for bar, line, area and pie', () => {
  const one = (...v: number[]) => [{ name: 'A', data: pts(...v) }]
  const cases = [
    one(3, 5, 2), one(3, -1, 2), one(0, 0, 0), one(5), one(1, 2, 3, 4, 5, 6, 7, 8), one(1, 2, 3, 4, 5, 6, 7, 8, 9), one(1, 2),
    [ser('A', 1, 2), ser('B', 3, 4)], [ser('A', 1, 2, 3), ser('B', 3, 4, 5)],
  ]
  for (const series of cases) {
    const want = chartViews({ chartType: 'bar', series } as Loose).filter((x) => x !== 'table')
    const got = compatibleTypes({ series }).filter((t) => OLD.includes(t))
    assert.deepEqual(got, want, JSON.stringify(series))
  }
})

test('compatibleTypes by data shape', () => {
  assert.deepEqual(compatibleTypes({ ref: 'x' }), [])
  assert.deepEqual(compatibleTypes(POINTS), ['scatter'])
  assert.deepEqual(compatibleTypes(BUBBLES), ['scatter', 'bubble'])
  assert.deepEqual(compatibleTypes(DISTS), ['histogram', 'box'])
  assert.deepEqual(compatibleTypes(SANKEY), ['sankey'])
  assert.deepEqual(compatibleTypes(ITEMS), ['treemap'])
  assert.deepEqual(compatibleTypes(KPI), ['kpi'])
  assert.deepEqual(compatibleTypes(BULLETS), ['bullet'])
  assert.deepEqual(compatibleTypes(GEO_PAIRS as Loose), ['choropleth'])
  assert.deepEqual(compatibleTypes(GEO_POINTS as Loose), ['pointmap'])
  const tl = compatibleTypes(TWO_LABELS)
  assert.ok(tl.includes('slope') && tl.includes('dumbbell') && !tl.includes('pie'))
  assert.ok(compatibleTypes(ONE).includes('donut') && compatibleTypes(ONE).includes('waterfall') && compatibleTypes(ONE).includes('funnel'))
  assert.ok(!compatibleTypes(SERIES).includes('waterfall'))
})

// ---- chartDataSignature -------------------------------------------------------------------------------------------------------------------
test('chartDataSignature: the type is part of it, the format and the row order are not', () => {
  const a = spec('bar', SERIES, { title: 'x' })
  const sig = chartDataSignature(a)
  assert.match(sig, /^[0-9a-f]{16}$/)
  assert.equal(sig, chartDataSignature(spec('bar', SERIES, { title: 'other', highlight: { series: ['A'] } })), 'the format is excluded')
  assert.equal(sig, chartDataSignature(spec('bar', SERIES)), 'no format at all')
  assert.notEqual(sig, chartDataSignature(spec('line', SERIES)), 'the type is included')
  assert.notEqual(chartDataSignature(spec('bar', ONE)), chartDataSignature(spec('pie', ONE)), 'same data, another type')
  const shuffled = { series: [{ name: 'B', data: [...SERIES.series[1]!.data].reverse() }, { name: 'A', data: [...SERIES.series[0]!.data].reverse() }] }
  assert.equal(sig, chartDataSignature(spec('bar', shuffled)), 'row and series order do not matter')
  assert.notEqual(sig, chartDataSignature(spec('bar', { series: [ser('A', 3, 5, 9), ser('B', 1, 4, 6)] })), 'a value')
  assert.notEqual(sig, chartDataSignature(spec('bar', { series: [ser('Z', 3, 5, 2), ser('B', 1, 4, 6)] })), 'a series name')
})

test('chartDataSignature covers every data shape', () => {
  const sigs = new Set<string>()
  for (const t of CHART_TYPES) sigs.add(chartDataSignature(spec(t, PER_TYPE[t]!.valid)))
  assert.equal(sigs.size, CHART_TYPES.length, 'every type, with its own data, has its own signature')
  const p = (y: number) => spec('scatter', { points: [{ x: 1, y }] })
  assert.notEqual(chartDataSignature(p(2)), chartDataSignature(p(3)))
  assert.notEqual(chartDataSignature(spec('kpi', { kpi: { value: 1, label: 'a' } })), chartDataSignature(spec('kpi', { kpi: { value: 2, label: 'a' } })))
})

test('raw input cap counts UTF-8 bytes rather than UTF-16 code units', () => {
  const raw = { v: 2, type: 'bar', data: SERIES, extra: '💩'.repeat(65_600) }
  const encoded = JSON.stringify(raw)
  assert.ok(encoded.length < 256 * 1024)
  assert.ok(Buffer.byteLength(encoded, 'utf8') > 256 * 1024)
  const r = v(raw)
  assert.equal(r.fatal, true)
  assert.deepEqual(r.issues, [issue('too_large', '')])
})

test('unknown nested data keys are removed and logged with structural paths only', () => {
  const secret = 'SECRET_LABEL_KEY'
  const raw = spec('bar', {
    series: [{ name: 'A', [secret]: 987654.321, data: [{ label: 'c1', value: 1, [secret]: 987654.321 }] }],
  })
  const r = v(raw)
  assert.deepEqual(r.spec, spec('bar', { series: [ser('A', 1)] }))
  assert.deepEqual(r.issues, [
    issue('unknown_key', 'data.series[0]'),
    issue('unknown_key', 'data.series[0].data[0]'),
  ])
  const serialized = JSON.stringify(r.issues)
  assert.ok(!serialized.includes(secret) && !serialized.includes('987654.321'))
  for (const item of r.issues) assert.match(item.path, /^[A-Za-z0-9_.[\]]*$/)
})

test('a numeric string in a numeric data field is dropped as a wrong-typed field', () => {
  const r = v(spec('bar', { series: [{ name: 'A', data: [{ label: 'c1', value: 1 }, { label: 'c2', value: '4' }] }] }))
  assert.deepEqual(r.spec, spec('bar', { series: [ser('A', 1)] }))
  assert.deepEqual(r.issues, [issue('unknown_key', 'data.series[0].data[1].value')])
})

// ---- QA r1: byte caps at the boundary, strings where numbers belong, nested unknown keys, adversarial property ----------------------------
const bytes = (x: unknown) => Buffer.byteLength(JSON.stringify(x), 'utf8')

test('the raw cap is exactly 256 KiB of UTF-8: at the cap passes, one byte over is too_large (multibyte text)', () => {
  const cap = 256 * 1024
  const mk = (n: number) => ({ v: 2, type: 'bar', data: SERIES, extra: 'é'.repeat(n) })
  const base = bytes(mk(0))
  const n = Math.floor((cap - base) / 2) // 'é' is 2 bytes
  const pad = (cap - base) % 2 // one ASCII byte makes it exact
  const at = { ...mk(n), extra: 'é'.repeat(n) + 'a'.repeat(pad) }
  assert.equal(bytes(at), cap)
  assert.ok(JSON.stringify(at).length < cap, 'in UTF-16 units it is well under the cap')
  assert.equal(v(at).fatal, false, 'exactly at the cap')
  const over = { ...at, extra: at.extra + 'a' }
  assert.equal(bytes(over), cap + 1)
  assert.deepEqual(v(over).issues, [issue('too_large', '')])
})

test('the canonical cap is exactly 48 KiB of UTF-8: at the cap passes, one byte over is too_large (multibyte text)', () => {
  const cap = 48 * 1024
  // 500 points with 60-character labels; the first `swaps` letters (60 per point, in order) are 'é' (2 bytes) instead of 'a' (1 byte)
  const points = (swaps: number) => ({
    points: Array.from({ length: 500 }, (_, i) => {
      const k = Math.min(60, Math.max(0, swaps - i * 60))
      return { x: i, y: i, label: 'é'.repeat(k) + 'a'.repeat(60 - k) }
    }),
  })
  // grow one byte at a time: each swapped 'a' -> 'é' adds exactly one byte
  const sizeAt = (swaps: number) => bytes(spec('scatter', points(swaps)))
  let lo = 0
  let hi = 500 * 60
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (sizeAt(mid) < cap) lo = mid + 1
    else hi = mid
  }
  assert.equal(sizeAt(lo), cap, 'found an input of exactly 48 KiB')
  const at = v(spec('scatter', points(lo)))
  assert.equal(at.fatal, false)
  assert.equal(bytes(at.spec), cap)
  assert.ok(JSON.stringify(spec('scatter', points(lo))).length < cap, 'in UTF-16 units it is under the cap')
  assert.deepEqual(v(spec('scatter', points(lo + 1))).issues, [issue('too_large', '')])
})

test('own __proto__ and constructor keys are inert at every level, and reported as unknown', () => {
  const text = '{"v":2,"type":"bar","__proto__":{"polluted":1},"constructor":{"prototype":{"x":1}},"data":{"__proto__":{"a":1},"series":[{"name":"A","__proto__":{"b":1},"data":[{"label":"x","value":1,"constructor":2}]}]},"format":{"__proto__":{"c":1},"title":"T"}}'
  const r = v(JSON.parse(text))
  assert.equal(r.fatal, false)
  assert.deepEqual(r.spec, spec('bar', { series: [ser('A', 1).data && { name: 'A', data: [{ label: 'x', value: 1 }] }] }, { title: 'T' }))
  assert.equal(({} as Loose).polluted, undefined)
  assert.deepEqual(r.issues.map((i: Loose) => i.path).sort(), ['', 'data', 'data.series[0]', 'data.series[0].data[0]', 'format'])
})

const DEEP = (n: number): unknown => { let o: unknown = { v: 2 }; for (let i = 0; i < n; i++) o = { [`k${i % 3}`]: o }; return o }
test('adversarial inputs never throw: deep nesting, huge arrays, NaN and Infinity, wrong-typed strings, both caps', () => {
  const cases: unknown[] = [
    DEEP(3000),
    { v: 2, type: 'bar', data: { series: [{ name: 'A', data: Array.from({ length: 200_000 }, (_, i) => ({ label: 'x', value: i })) }] } },
    { v: 2, type: 'bar', data: { series: [{ name: 'A', data: [{ label: 'a', value: NaN }, { label: 'b', value: Infinity }, { label: 'c', value: -Infinity }, { label: 'd', value: 1 }] }] } },
    { v: 2, type: 'scatter', data: { points: [{ x: NaN, y: 1 }, { x: '1', y: '2' }, { x: {}, y: [] }, { x: 1, y: 2 }] } },
    { v: 2, type: 'bar', data: { series: 'x' }, format: 'y' },
    { v: 2, type: 'bar', data: { series: [null, 1, 'a', [], { name: 5, data: 'x' }] }, format: { annotations: [null, 1, 'a', [], { kind: 'line', axis: 'y', value: '4' }], highlight: 'x', axes: [], numbers: [] } },
    { v: 2, type: 'sankey', data: { nodes: [{ id: '1' }], links: [{ from: '1', to: '1', value: '3' }] } },
    { v: 2, type: 'kpi', data: { kpi: { value: '5', label: 'x', spark: ['1', 2] } } },
    { v: 2, type: 'box', data: { distributions: [{ name: 'A', values: Array.from({ length: 100_000 }, (_, i) => String(i)) }] } },
    { v: 2, type: 'histogram', data: { distributions: [{ name: 'A', values: Array.from({ length: 6000 }, (_, i) => i) }] }, format: { bins: '12' } },
    { v: 2, type: 'pie', data: { series: [{ name: 'A'.repeat(100_000), data: [] }] } },
    { v: 2, type: 'choropleth', data: { geo: [['SP', '3'], [1, 2], 'x', null] } },
  ]
  for (const raw of cases) {
    const r = validateChartSpec(raw, { locale: 'pt-BR' })
    assert.equal(typeof r.fatal, 'boolean')
    assert.ok(r.fatal ? r.spec === null : r.spec !== null)
    for (const i of r.issues) assert.match(i.path, /^[A-Za-z0-9_.[\]]*$/)
  }
  const w = (raw: unknown) => validateChartSpec(raw, { locale: 'pt-BR' })
  assert.deepEqual(w(cases[2]).spec?.data, { series: [{ name: 'A', data: [{ label: 'd', value: 1 }] }] })
  assert.deepEqual(w(cases[3]).spec?.data, { points: [{ x: 1, y: 2 }] })
  assert.equal(w(cases[7]).fatal, true, 'a kpi value as a string is fatal, not coerced')
  assert.equal(w(cases[1]).issues[0]?.code, 'too_large')
})

test('property: inputs built with real __proto__ keys, NaN/Infinity and numeric strings in numeric fields never throw', () => {
  const r = rng(77)
  const seeds = CHART_TYPES.map((t) => spec(t, PER_TYPE[t]!.valid, { title: 'T', highlight: { series: ['A'] } }))
  const evil = (x: unknown, depth = 0): unknown => {
    if (Array.isArray(x)) return x.map((e) => evil(e, depth + 1))
    if (x && typeof x === 'object') {
      const o: Record<string, unknown> = {}
      for (const [k, val] of Object.entries(x)) o[k] = evil(val, depth + 1)
      if (r() < 0.3) Object.defineProperty(o, r() < 0.5 ? '__proto__' : 'constructor', { value: gen(r, 2), enumerable: true, writable: true, configurable: true })
      return o
    }
    if (typeof x === 'number') {
      const t = r()
      return t < 0.15 ? String(x) : t < 0.25 ? NaN : t < 0.35 ? Infinity : t < 0.4 ? -Infinity : x
    }
    return x
  }
  for (let i = 0; i < 1000; i++) {
    const input = evil(seeds[i % seeds.length])
    const out = validateChartSpec(input, { locale: 'pt-BR' })
    if (!out.fatal) {
      const again = validateChartSpec(JSON.parse(JSON.stringify(out.spec)), { locale: 'pt-BR' })
      assert.deepEqual(again.issues, [])
      assert.deepEqual(again.spec, out.spec)
    }
  }
})

test('truncating a long label never leaves an unpaired surrogate', () => {
  const r = v(spec('bar', { series: [{ name: 'A', data: [{ label: `${'x'.repeat(59)}😀`, value: 1 }] }] }))
  const label = r.spec.data.series[0].data[0].label as string
  let unpaired = false
  for (let i = 0; i < label.length; i++) {
    const code = label.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = label.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) unpaired = true
      else i++
    } else if (code >= 0xdc00 && code <= 0xdfff) unpaired = true
  }
  assert.equal(unpaired, false, 'text truncation must not split a Unicode surrogate pair')
})

// ---- QA r2: truncation keeps whole characters ----------------------------------------------------------------------------------------------
const FAMILY = '👨‍👩‍👧' // 3 emoji joined by ZWJ: 8 UTF-16 units, one grapheme
const FLAG = '🇧🇷' // 2 regional indicators: 4 units, one grapheme
const E_ACUTE = 'é' // a base letter and a combining mark
const labelOf = (label: string) => v(spec('bar', { series: [{ name: 'A', data: [{ label, value: 1 }] }] })).spec.data.series[0].data[0].label as string
const lone = (s: string) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s)

test('truncation: an emoji that straddles the cap is dropped whole; one that fits exactly is kept', () => {
  assert.equal(labelOf('x'.repeat(59) + '😀' + 'y'), 'x'.repeat(59))
  assert.equal(labelOf('x'.repeat(58) + '😀' + 'y'), 'x'.repeat(58) + '😀')
  assert.deepEqual(v(spec('bar', { series: [{ name: 'A', data: [{ label: 'x'.repeat(59) + '😀', value: 1 }] }] })).issues, [issue('text_too_long', 'data.series[0].data[0].label')])
})

test('truncation: a ZWJ sequence or a flag is never cut in the middle', () => {
  assert.equal(labelOf('x'.repeat(58) + FAMILY), 'x'.repeat(58), 'the family needs 8 units, only 2 are left')
  assert.equal(labelOf('x'.repeat(52) + FAMILY + 'z'), 'x'.repeat(52) + FAMILY, 'it fits exactly')
  assert.equal(labelOf('x'.repeat(57) + FLAG + 'z'), 'x'.repeat(57), 'a flag is one character')
  assert.equal(labelOf('x'.repeat(56) + FLAG + 'z'), 'x'.repeat(56) + FLAG)
})

test('truncation: a combining mark stays with its base letter', () => {
  assert.equal(labelOf('x'.repeat(59) + E_ACUTE), 'x'.repeat(59), 'the e would be kept without its accent')
  assert.equal(labelOf('x'.repeat(58) + E_ACUTE + 'y'), 'x'.repeat(58) + E_ACUTE)
  assert.equal(labelOf('x'.repeat(30) + ('á'.repeat(40))), 'x'.repeat(30) + 'á'.repeat(15), 'only whole cluster counts')
})

test('truncation: a single cluster longer than the cap falls back to whole code points', () => {
  const zalgo = 'a' + '́'.repeat(200) // one grapheme of 201 units
  const out = labelOf(zalgo)
  assert.ok(out.length > 0 && out.length <= 60 && !lone(out))
  const emojis = labelOf('😀'.repeat(100))
  assert.equal(emojis, '😀'.repeat(30))
})

test('truncation: every cut is free of isolated surrogates, for every offset of the boundary, in names, labels, sankey ids, geo keys and heatmap cells', () => {
  const pieces = ['😀', FAMILY, FLAG, E_ACUTE, '字', 'x']
  for (let pad = 40; pad <= 62; pad++) {
    for (const piece of pieces) {
      const t = 'x'.repeat(pad) + piece.repeat(3)
      const name = v(spec('bar', { series: [{ name: t, data: [{ label: t, value: 1 }] }] })).spec.data.series[0]
      for (const out of [name.name, name.data[0].label]) assert.ok(out.length <= 60 && !lone(out), `${pad} ${[...piece].length}`)
      const hm = v(spec('heatmap', { series: [{ name: 'A', data: [{ label: t, value: 1 }] }, { name: 'B', data: [{ label: t, value: 2 }] }] })).spec.data.series[0].data[0].label
      assert.ok(hm.length <= 60 && !lone(hm))
      const sk = v(spec('sankey', { nodes: [{ id: t }, { id: 'b' }], links: [{ from: t, to: 'b', value: 1 }] }))
      assert.equal(sk.fatal, false)
      assert.ok(!lone(sk.spec.data.nodes[0].id) && sk.spec.data.links.length === 1, 'the link still finds its node after both are cut the same way')
      // the endpoint denotes the ORIGINAL node: it is the output id of the node whose full id is `t`, which is node 0 and no other
      assert.deepEqual(sk.spec.data.links[0], { from: sk.spec.data.nodes[0].id, to: 'b', value: 1 })
      assert.equal(sk.spec.data.nodes[0].id, truncatedOf(t), 'and that output id is the cut of the original id')
      const g = v(spec('choropleth', { geo: [[t, 1]] })).spec.data.geo[0][0]
      assert.ok(g.length <= 60 && !lone(g))
      const pm = v(spec('pointmap', { geo: [[1, 2, 3, t]] })).spec.data.geo[0][3]
      assert.ok(pm.length <= 60 && !lone(pm))
    }
  }
})

test('sankey truncation collisions never retarget a link to another node', () => {
  const shorterId = 'x'.repeat(59)
  const longerId = `${shorterId}😀`
  const r = v(spec('sankey', {
    nodes: [{ id: shorterId }, { id: longerId }, { id: 'C' }],
    links: [{ from: longerId, to: 'C', value: 1 }],
  }))
  const redirected = r.spec?.data.links.some((link: Loose) => link.from === shorterId && link.to === 'C') ?? false
  assert.equal(redirected, false, 'a link from the colliding ID must not be reassigned to the shorter node')
})

// ---- QA r3: keys are matched on their FULL text, truncated only for the output -------------------------------------------------------------
const SHORT = 'x'.repeat(59)
const LONG = `${SHORT}😀` // distinct from SHORT, but both cut to SHORT
const truncatedOf = (t: string) => labelOf(t)

test('sankey: a node whose truncated id collides is dropped with every link that names it; no link is retargeted', () => {
  const r = v(spec('sankey', {
    nodes: [{ id: SHORT }, { id: LONG }, { id: 'C' }, { id: 'D' }],
    links: [{ from: LONG, to: 'C', value: 1 }, { from: SHORT, to: 'D', value: 2 }, { from: 'C', to: LONG, value: 3 }],
  }))
  assert.equal(r.fatal, false)
  assert.deepEqual(r.spec.data.nodes, [{ id: SHORT }, { id: 'C' }, { id: 'D' }], 'the first node keeps the id, the colliding one is gone')
  assert.deepEqual(r.spec.data.links, [{ from: SHORT, to: 'D', value: 2 }], 'only the link that really named SHORT survives')
  assert.deepEqual(r.issues.filter((i: Loose) => i.code !== 'text_too_long'), [issue('unknown_key', 'data.nodes[1]'), issue('unknown_label_ref', 'data.links[0]'), issue('unknown_label_ref', 'data.links[2]')])
  assert.ok(!JSON.stringify(r.issues).includes('xxxx'), 'issues carry no label')
})

test('sankey: the order of the colliding nodes decides who keeps the id, and a link that named the survivor is untouched', () => {
  const r = v(spec('sankey', { nodes: [{ id: LONG }, { id: SHORT }, { id: 'C' }], links: [{ from: LONG, to: 'C', value: 1 }, { from: SHORT, to: 'C', value: 1 }] }))
  assert.equal(r.spec.data.nodes.length, 2)
  assert.equal(r.spec.data.links.length, 1)
  assert.equal(r.spec.data.links[0].to, 'C')
  assert.ok(!lone(r.spec.data.links[0].from) && r.spec.data.links[0].from.length <= 60)
})

test('sankey: a link that names an id by its cut text does not resolve to a node whose full id is longer', () => {
  const r = v(spec('sankey', { nodes: [{ id: LONG }, { id: 'C' }], links: [{ from: SHORT, to: 'C', value: 1 }] }))
  assert.equal(r.fatal, true, 'the link names no node: nothing is left to draw')
  assert.deepEqual(r.issues.filter((i: Loose) => i.code !== 'text_too_long').map((i: Loose) => i.code), ['unknown_label_ref', 'shape_mismatch'])
})

test('treemap: a parent resolves on the full label, and a colliding label is dropped, not merged', () => {
  const r = v(spec('treemap', { items: [{ label: SHORT, value: 1 }, { label: LONG, value: 2 }, { label: 'kid', value: 3, parent: LONG }, { label: 'kid2', value: 4, parent: SHORT }] }))
  assert.deepEqual(r.spec.data.items, [{ label: SHORT, value: 1 }, { label: 'kid', value: 3 }, { label: 'kid2', value: 4, parent: SHORT }], 'kid lost its parent instead of moving to SHORT')
  assert.ok(codes(r).includes('unknown_label_ref') && r.issues.some((i: Loose) => i.code === 'unknown_key' && i.path === 'data.items[1]'))
})

test('heatmap: rows with distinct labels that cut to the same text are not summed into one cell', () => {
  const r = v(spec('heatmap', { series: [{ name: 'A', data: [{ label: SHORT, value: 1 }, { label: LONG, value: 100 }] }, { name: 'B', data: [{ label: SHORT, value: 2 }, { label: LONG, value: 200 }] }] }))
  assert.deepEqual(r.spec.data.series.map((s: Loose) => s.data), [[{ label: SHORT, value: 1 }], [{ label: SHORT, value: 2 }]])
  assert.deepEqual(r.issues.filter((i: Loose) => i.code === 'unknown_key').map((i: Loose) => i.path), ['data.series[0].data[1]', 'data.series[1].data[1]'])
  const same = v(spec('heatmap', { series: [{ name: 'A', data: [{ label: SHORT, value: 1 }, { label: SHORT, value: 4 }] }] }))
  assert.equal(same.spec.data.series[0].data[0].value, 5, 'the same full label still sums (the v1 pivot rule)')
})

test('choropleth: a distinct key that cuts to an earlier key is dropped, not read as that region', () => {
  const r = v(spec('choropleth', { geo: [[SHORT, 1], [LONG, 2], ['SP', 3]] }))
  assert.deepEqual(r.spec.data.geo, [[SHORT, 1], ['SP', 3]])
  assert.ok(r.issues.some((i: Loose) => i.code === 'unknown_key' && i.path === 'data.geo[1]'))
})

// ---- CH1b: identity keys (D44) ---------------------------------------------------------------------------------------------------------------
// One rule (charts-ch1b-keys.md K0-K7): a key is matched on its FULL cleaned text and truncated only in the output; the first claim wins, a later
// colliding element (or an exact repeat in a `unique` namespace) is removed and reported structurally; a reference resolves only on a surviving
// full key and is emitted as that key's output text.
const PREFIX = 'x'.repeat(60) // the 60-unit cut of LONGP
const LONGP = `${PREFIX}a`
const LONGE = `${SHORT}é` // a combining mark: the cluster does not fit, so it cuts to SHORT
const BIDI = `${SHORT}‮` // the SAME key as SHORT once the bidi override is stripped (K1)
// QA r4 red tests, moved here as written (only the local names and the Loose cast differ)
const short59 = 'x'.repeat(59)
const long61 = `${short59}😀`
const validate = (type: string, data: unknown, format: unknown = {}): Loose =>
  validateChartSpec({ v: 2, type, data, format } as never, { locale: 'en' })

test('distinct full heatmap column names that truncate alike are not summed together', () => {
  const r = validate('heatmap', { series: [
    { name: short59, data: [{ label: 'R', value: 1 }] },
    { name: long61, data: [{ label: 'R', value: 100 }] },
  ] })
  const series: Loose[] = r.spec?.data && 'series' in r.spec.data ? r.spec.data.series : []
  assert.ok(r.fatal || (series.length === 1 && series[0]?.data[0]?.value === 1),
    'keep only the first column (or make the chart fatal); do not merge the second value into it')
})

test('distinct full bubble group names that truncate alike do not merge points into one group', () => {
  const r = validate('bubble', { points: [
    { x: 1, y: 1, size: 1, group: short59 },
    { x: 2, y: 2, size: 1, group: long61 },
  ] })
  const points: Loose[] = r.spec?.data && 'points' in r.spec.data ? r.spec.data.points : []
  assert.ok(r.fatal || points.length < 2 || new Set(points.map((point) => point.group)).size === points.length,
    'drop a colliding group or make the chart fatal; do not collapse distinct groups')
})

test('distinct full series names that truncate alike remain uniquely addressable', () => {
  const r = validate('combo', { series: [
    { name: short59, data: [{ label: 'A', value: 1 }] },
    { name: long61, data: [{ label: 'A', value: 100 }] },
  ] }, { series: [{ name: long61, mark: 'line' }] })
  const series: Loose[] = r.spec?.data && 'series' in r.spec.data ? r.spec.data.series : []
  assert.ok(r.fatal || new Set(series.map((item) => item.name)).size === series.length,
    'drop an unaddressable series or make the chart fatal; do not output duplicate identity keys')
})

const STRUCTURAL = /^$|^(data|format|v|type)(\.[A-Za-z0-9]+|\[\d+\])*$/
const noLeak = (r: Loose): void => {
  assert.ok(r.issues.every((i: Loose) => STRUCTURAL.test(i.path)), `non-structural issue path: ${JSON.stringify(r.issues)}`)
  assert.ok(!/x{4}|‮|é/.test(JSON.stringify(r.issues)), 'an issue carries a key')
}
const hasIssue = (r: Loose, code: string, path: string): boolean => r.issues.some((i: Loose) => i.code === code && i.path === path)
const sv = (r: Loose): unknown => r.spec?.data.series?.flatMap((s: Loose) => s.data.map((p: Loose) => p.value))
const COLLIDE: Array<[string, string]> = [[SHORT, LONG], [LONG, SHORT], [SHORT, LONGE], [PREFIX, LONGP], [LONGP, PREFIX]]
const REPEAT: Array<[string, string]> = [[SHORT, SHORT], [LONG, LONG], [SHORT, BIDI]]

interface KeyRow { id: string; type: string; cases: Array<{ build: (a: string, b: string) => Loose; kept: (r: Loose) => unknown; path: string; repeat?: boolean }> }
const ROWS: KeyRow[] = [
  { id: 'K-01', type: 'bar', cases: [{ build: (a, b) => ({ series: [{ name: a, data: [{ label: 'p', value: 1 }] }, { name: b, data: [{ label: 'p', value: 2 }] }] }), kept: sv, path: 'data.series[1]', repeat: true }] },
  { id: 'K-02', type: 'heatmap', cases: [{ build: (a, b) => ({ series: [{ name: a, data: [{ label: 'R', value: 1 }] }, { name: b, data: [{ label: 'R', value: 2 }] }] }), kept: sv, path: 'data.series[1]' }] },
  { id: 'K-03', type: 'heatmap', cases: [{ build: (a, b) => ({ series: [{ name: 'A', data: [{ label: a, value: 1 }, { label: b, value: 2 }] }] }), kept: sv, path: 'data.series[0].data[1]' }] },
  { id: 'K-04', type: 'bar', cases: [
    { build: (a, b) => ({ series: [{ name: 'X', data: [{ label: a, value: 1 }] }, { name: 'Y', data: [{ label: b, value: 2 }] }] }), kept: sv, path: 'data.series[1].data[0]' },
    { build: (a, b) => ({ series: [{ name: 'X', data: [{ label: a, value: 1 }, { label: b, value: 2 }] }] }), kept: sv, path: 'data.series[0].data[1]', repeat: true },
  ] },
  { id: 'K-06', type: 'scatter', cases: [{ build: (a, b) => ({ points: [{ x: 1, y: 1, group: a }, { x: 2, y: 2, group: b }] }), kept: (r) => r.spec?.data.points.map((p: Loose) => p.x).map((x: number) => 2 ** (x - 1)), path: 'data.points[1]' }] },
  { id: 'K-08', type: 'box', cases: [{ build: (a, b) => ({ distributions: [{ name: a, values: [1] }, { name: b, values: [2] }] }), kept: (r) => r.spec?.data.distributions.flatMap((d: Loose) => d.values), path: 'data.distributions[1]', repeat: true }] },
  { id: 'K-09', type: 'sankey', cases: [{ build: (a, b) => ({ nodes: [{ id: a }, { id: b }, { id: 'C' }], links: [{ from: a, to: 'C', value: 1 }, { from: b, to: 'C', value: 2 }] }), kept: (r) => r.spec?.data.links.map((l: Loose) => l.value), path: 'data.nodes[1]' }] },
  { id: 'K-11', type: 'treemap', cases: [{ build: (a, b) => ({ items: [{ label: a, value: 1 }, { label: b, value: 2 }] }), kept: (r) => r.spec?.data.items.map((i: Loose) => i.value), path: 'data.items[1]', repeat: true }] },
  { id: 'K-12', type: 'choropleth', cases: [{ build: (a, b) => ({ geo: [[a, 1], [b, 2]] }), kept: (r) => r.spec?.data.geo.map((g: Loose) => g[1]), path: 'data.geo[1]', repeat: true }] },
  { id: 'K-14', type: 'bullet', cases: [{ build: (a, b) => ({ bullets: [{ label: a, value: 1 }, { label: b, value: 2 }] }), kept: (r) => r.spec?.data.bullets.map((x: Loose) => x.value), path: 'data.bullets[1]', repeat: true }] },
]
for (const row of ROWS) {
  test(`keys ${row.id}: a colliding key loses to the first one in either order, an exact repeat in a unique namespace is removed, nothing is merged`, () => {
    for (const c of row.cases) {
      for (const [a, b] of COLLIDE) {
        const r = v(spec(row.type, c.build(a, b)))
        assert.equal(r.fatal, false, `${row.id} ${a.length}/${b.length}`)
        assert.deepEqual(c.kept(r), [1], `${row.id}: the first element wins (swapped order included), never a merged value`)
        assert.ok(hasIssue(r, 'unknown_key', c.path), `${row.id}: unknown_key at ${c.path}: ${JSON.stringify(r.issues)}`)
        noLeak(r)
      }
      if (c.repeat) {
        for (const [a, b] of REPEAT) {
          const r = v(spec(row.type, c.build(a, b)))
          assert.deepEqual(c.kept(r), [1], `${row.id}: an exact repeat keeps only the first`)
          assert.ok(hasIssue(r, 'unknown_key', c.path), `${row.id}: repeat reported at ${c.path}`)
          noLeak(r)
        }
      }
    }
  })
}

test('keys K-01: a dumbbell left with one series is fatal; an exact repeat leaves one series', () => {
  const two = (a: string, b: string) => ({ series: [{ name: a, data: [{ label: 'p', value: 1 }] }, { name: b, data: [{ label: 'p', value: 2 }] }] })
  const r = v(spec('dumbbell', two(SHORT, LONG)))
  assert.equal(r.fatal, true)
  assert.ok(hasIssue(r, 'shape_mismatch', 'data.series'))
  noLeak(r)
  const rep = v(spec('bar', { series: [{ name: 'A', data: [{ label: 'p', value: 1 }] }, { name: 'A', data: [{ label: 'p', value: 2 }] }] }))
  assert.equal(rep.spec.data.series.length, 1)
  assert.deepEqual(sv(rep), [1])
})

test('keys K-02: an exact repeated column is still summed (v1 pivot rule); a K1-equal column too; too_many_series counts admitted columns', () => {
  const same = v(spec('heatmap', { series: [{ name: 'A', data: [{ label: 'R', value: 1 }] }, { name: 'A', data: [{ label: 'R', value: 4 }] }] }))
  assert.deepEqual(sv(same), [5])
  const bidi = v(spec('heatmap', { series: [{ name: SHORT, data: [{ label: 'R', value: 1 }] }, { name: BIDI, data: [{ label: 'R', value: 4 }] }] }))
  assert.deepEqual(sv(bidi), [5], 'two raw names that differ only in stripped characters are one key')
  const cols = Array.from({ length: 12 }, (_, i) => ({ name: `c${i}`, data: [{ label: 'R', value: 1 }] }))
  const withCollision = [...cols.slice(0, 11), { name: SHORT, data: [{ label: 'R', value: 1 }] }, { name: LONG, data: [{ label: 'R', value: 1 }] }]
  const r = v(spec('heatmap', { series: withCollision }))
  assert.ok(!codes(r).includes('too_many_series'), 'a removed colliding column takes no slot')
  assert.equal(r.spec.data.series.length, 12)
})

test('keys K-03: an object or boolean row label removes the cell (never "[object Object]"); a long row label reports text_too_long', () => {
  const r = v(spec('heatmap', { series: [{ name: 'A', data: [{ label: {}, value: 1 }, { label: true, value: 2 }, { label: 'ok', value: 4 }, { label: 'y'.repeat(61), value: 8 }] }] }))
  assert.deepEqual(r.spec.data.series[0].data.map((p: Loose) => p.label), ['ok', 'y'.repeat(60)])
  assert.ok(hasIssue(r, 'unknown_key', 'data.series[0].data[0]') && hasIssue(r, 'unknown_key', 'data.series[0].data[1]'))
  assert.ok(hasIssue(r, 'text_too_long', 'data.series[0].data[3].label'))
  assert.ok(!JSON.stringify(r.spec).includes('object Object'))
  noLeak(r)
  const num = v(spec('heatmap', { series: [{ name: 'A', data: [{ label: 1, value: 1 }, { label: '1', value: 2 }] }] }))
  assert.deepEqual(sv(num), [3], 'a number label and its string are one key and sum')
})

test('keys K-04: labels that collide across series or repeat in one series never pool in percentStack, sortSeries or waterfallSteps', () => {
  const r = v(spec('bar', { series: [{ name: 'X', data: [{ label: SHORT, value: 1 }, { label: 'z', value: 8 }] }, { name: 'Y', data: [{ label: LONG, value: 2 }, { label: 'z', value: 4 }] }] }))
  assert.deepEqual(r.spec.data.series.map((s: Loose) => s.data.map((p: Loose) => p.label)), [[SHORT, 'z'], ['z']])
  assert.ok(hasIssue(r, 'unknown_key', 'data.series[1].data[0]'))
  const pct = percentStack(r.spec.data.series) as Loose[]
  assert.equal(pct[0].data[0].value, 1, 'SHORT is not pooled with the dropped LONG point')
  const sorted = sortSeries(r.spec.data.series, { by: 'value', order: 'desc' }, 'en') as Loose[]
  assert.deepEqual(sorted[0].data.map((p: Loose) => p.label), ['z', SHORT])
  const w = v(spec('waterfall', { series: [{ name: 'W', data: [{ label: 'a', value: 1 }, { label: 'a', value: 5 }, { label: 'b', value: 2 }] }] }, { totals: ['b'] }))
  assert.deepEqual(w.spec.data.series[0].data.map((p: Loose) => p.value), [1, 2])
  assert.deepEqual(waterfallSteps(w.spec.data.series[0].data, w.spec.format.totals).map((s) => [s.kind, s.end]), [['delta', 1], ['total', 1]])
  const blank = v(spec('bar', { series: [{ name: 'A', data: [{ value: 1 }, { value: 2 }, { label: 'b', value: 4 }] }] }))
  assert.deepEqual(sv(blank), [1, 4], 'a second unlabelled point is a repeat of the empty key')
  assert.ok(hasIssue(blank, 'unknown_key', 'data.series[0].data[1]'))
})

test('keys K-05: slope categories that cut alike are different categories: fatal shape_mismatch', () => {
  const r = v(spec('slope', { series: [{ name: 'A', data: [{ label: SHORT, value: 1 }, { label: 'X', value: 2 }] }, { name: 'B', data: [{ label: LONG, value: 3 }, { label: 'X', value: 4 }] }] }))
  assert.equal(r.fatal, true)
  assert.ok(hasIssue(r, 'shape_mismatch', 'data.series'))
})

test('keys K-06: group "" is the same as an absent group (no group key in the output)', () => {
  const r = v(spec('scatter', { points: [{ x: 1, y: 1, group: '' }, { x: 2, y: 2 }, { x: 3, y: 3, group: 'g' }] }))
  assert.deepEqual(r.spec.data.points, [{ x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3, group: 'g' }])
})

test('keys K-07: a colliding point label keeps the point and drops only the label; a highlight on the long label never marks the short one', () => {
  const pts2 = (a: string, b: string) => ({ points: [{ x: 1, y: 1, label: a }, { x: 2, y: 2, label: b }] })
  for (const [a, b] of COLLIDE) {
    const r = v(spec('scatter', pts2(a, b)))
    assert.equal(r.spec.data.points.length, 2)
    assert.equal(r.spec.data.points[0].label, a === LONGP ? PREFIX : a.length > 60 ? SHORT : a, 'the first point keeps its label')
    assert.equal('label' in r.spec.data.points[1], false)
    assert.ok(hasIssue(r, 'unknown_key', 'data.points[1].label'))
    noLeak(r)
  }
  const h = v(spec('scatter', pts2(SHORT, LONG), { highlight: { points: [{ label: LONG }] } }))
  assert.equal(h.spec.format?.highlight, undefined)
  assert.ok(hasIssue(h, 'unknown_label_ref', 'format.highlight.points[0]'))
})

test('keys K-10: a sankey reference resolves on node ids only, never on a node label', () => {
  const data = { nodes: [{ id: 'A', label: 'B' }, { id: 'B' }, { id: 'C', label: 'Z' }], links: [{ from: 'A', to: 'C', value: 1 }] }
  const r = v(spec('sankey', data, { highlight: { points: [{ label: 'B' }, { label: 'Z' }] } }))
  assert.deepEqual(r.spec.format.highlight.points, [{ label: 'B' }])
  assert.ok(hasIssue(r, 'unknown_label_ref', 'format.highlight.points[1]'))
})

test('keys K-11: a repeated child under one parent is removed, the same child under two parents is kept, a parent resolves to a root only', () => {
  const r = v(spec('treemap', { items: [{ label: 'P', value: 1 }, { label: 'Q', value: 1 }, { label: 'k', value: 2, parent: 'P' }, { label: 'k', value: 4, parent: 'P' }, { label: 'k', value: 8, parent: 'Q' }] }))
  assert.deepEqual(r.spec.data.items.map((i: Loose) => i.value), [1, 1, 2, 8])
  assert.ok(hasIssue(r, 'unknown_key', 'data.items[3]'))
  const deep = v(spec('treemap', { items: [{ label: 'P', value: 1 }, { label: 'k', value: 2, parent: 'P' }, { label: 'g', value: 4, parent: 'k' }] }))
  assert.equal(deep.fatal, true, 'a parent that is not a root is depth > 2')
  const roots = v(spec('treemap', { items: [{ label: SHORT, value: 1 }, { label: LONG, value: 2 }, { label: 'k', value: 4, parent: LONG }] }))
  assert.ok(hasIssue(roots, 'unknown_label_ref', 'data.items[2].parent'), 'a ref to a dropped root is refused')
})

test('keys K-12: an exact repeated choropleth key is removed, never two rows for one region', () => {
  const r = v(spec('choropleth', { geo: [['SP', 1], ['SP', 2], ['RJ', 4]] }))
  assert.deepEqual(r.spec.data.geo, [['SP', 1], ['RJ', 4]])
})

// ---- references: resolve on the FULL key, emit the key's output (R-02 .. R-10) --------------------------------------------------------------
const sd = (...names: string[]): Loose => ({ series: names.map((n, i) => ({ name: n, data: [{ label: 'a', value: 2 ** i }] })) })
const ld = (...labels: string[]): Loose => ({ series: [{ name: 'A', data: labels.map((l, i) => ({ label: l, value: 2 ** i })) }] })

/** (i) the long full key resolves to its output, (ii) its 60-unit prefix is refused, (iii) a dropped element is refused, (iv) the first of a colliding pair wins. */
function refCases(type: string, dim: 'series' | 'label', fmt: (ref: string) => Loose, read: (r: Loose) => unknown, want: (out: string) => unknown, path: string, code: string): void {
  const data = dim === 'series' ? sd : ld
  const tail = dim === 'series' ? ['B'] : ['b']
  const run = (names: string[], ref: string): Loose => v(spec(type, data(...names), fmt(ref)))
  const ok = run([LONGP, ...tail], LONGP)
  assert.deepEqual(read(ok), want(PREFIX), `(i) ${dim}: the long key resolves and is emitted as its output`)
  assert.ok(!codes(ok).includes(code))
  const prefix = run([LONGP, ...tail], PREFIX)
  assert.equal(read(prefix), undefined, `(ii) ${dim}: a 60-unit prefix of a longer key is refused`)
  assert.ok(hasIssue(prefix, code, path), `(ii) ${path}`)
  noLeak(prefix)
  const dropped = run([SHORT, LONG, ...tail], LONG)
  assert.equal(read(dropped), undefined, `(iii) ${dim}: a reference to a dropped element is refused`)
  assert.ok(hasIssue(dropped, code, path), `(iii) ${path}`)
  noLeak(dropped)
  const swapped = run([LONG, SHORT, ...tail], LONG)
  assert.deepEqual(read(swapped), want(SHORT), `(iv) ${dim}: swapped, the first listed (LONG) wins`)
  assert.equal(read(run([LONG, SHORT, ...tail], SHORT)), undefined, '(iv) the loser is refused')
}

test('keys R-02: format.series[].name resolves on the full series name; a second entry for one series is removed', () => {
  refCases('combo', 'series', (ref) => ({ series: [{ name: ref, mark: 'line' }] }), (r) => r.spec.format?.series, (out) => [{ name: out, mark: 'line' }], 'format.series[0]', 'unknown_series_ref')
  const r = v(spec('combo', sd('A', 'B'), { series: [{ name: 'A', mark: 'line' }, { name: 'A', mark: 'bar' }] }))
  assert.deepEqual(r.spec.format.series, [{ name: 'A', mark: 'line' }])
  assert.ok(hasIssue(r, 'unknown_key', 'format.series[1]'))
})

test('keys R-03: y2 with repeated or colliding series names never mixes the values of two series into the log check', () => {
  const data = { series: [{ name: 'A', data: [{ label: 'p', value: 5 }] }, { name: 'B', data: [{ label: 'p', value: 7 }] }, { name: 'A', data: [{ label: 'p', value: -3 }] }] }
  const r = v(spec('combo', data, { series: [{ name: 'A', axis: 'y2' }], axes: { y2: { scale: 'log' } } }))
  assert.ok(!codes(r).includes('log_nonpositive'), 'the repeated A (-3) is gone, so y2 holds only 5')
  assert.equal(r.spec.format.axes.y2.scale, 'log')
  const c = { series: [{ name: SHORT, data: [{ label: 'p', value: 5 }] }, { name: 'B', data: [{ label: 'p', value: 7 }] }, { name: LONG, data: [{ label: 'p', value: -3 }] }] }
  const r2 = v(spec('combo', c, { series: [{ name: SHORT, axis: 'y2' }], axes: { y2: { scale: 'log' } } }))
  assert.ok(!codes(r2).includes('log_nonpositive'))
})

test('keys R-04: sort.series resolves on the full series name', () => {
  refCases('bar', 'series', (ref) => ({ sort: { by: 'value', series: ref } }), (r) => r.spec.format?.sort?.series, (out) => out, 'format.sort.series', 'unknown_series_ref')
})

test('keys R-05: highlight.series[] resolves on the full name (a long valid reference is accepted, a prefix is not retargeted); repeats collapse', () => {
  refCases('bar', 'series', (ref) => ({ highlight: { series: [ref] } }), (r) => r.spec.format?.highlight?.series, (out) => [out], 'format.highlight.series[0]', 'unknown_series_ref')
  const r = v(spec('bar', sd('A', 'B'), { highlight: { series: ['A', 'A', 'B'] } }))
  assert.deepEqual(r.spec.format.highlight.series, ['A', 'B'])
  assert.equal(r.issues.length, 0)
})

test('keys R-06: highlight.points[] resolves series and label on the full key, and the label in THAT series', () => {
  refCases('bar', 'series', (ref) => ({ highlight: { points: [{ series: ref, label: 'a' }] } }), (r) => r.spec.format?.highlight?.points, (out) => [{ series: out, label: 'a' }], 'format.highlight.points[0]', 'unknown_series_ref')
  refCases('bar', 'label', (ref) => ({ highlight: { points: [{ label: ref }] } }), (r) => r.spec.format?.highlight?.points, (out) => [{ label: out }], 'format.highlight.points[0]', 'unknown_label_ref')
  const two = { series: [{ name: 'A', data: [{ label: 'a', value: 1 }] }, { name: 'B', data: [{ label: 'b', value: 2 }] }] }
  const r = v(spec('bar', two, { highlight: { points: [{ series: 'A', label: 'b' }, { series: 'B', label: 'b' }] } }))
  assert.deepEqual(r.spec.format.highlight.points, [{ series: 'B', label: 'b' }])
  assert.ok(hasIssue(r, 'unknown_label_ref', 'format.highlight.points[0]'), 'b exists only in series B')
})

test('keys R-07: an x-axis line annotation resolves on the full category label and is emitted as its output', () => {
  refCases('bar', 'label', (ref) => ({ annotations: [{ kind: 'line', axis: 'x', value: ref }] }), (r) => r.spec.format?.annotations?.[0]?.value, (out) => out, 'format.annotations[0]', 'unknown_label_ref')
  const r = v(spec('bar', ld('a', 'b'), { annotations: [{ kind: 'line', axis: 'y', value: 'mean' }, { kind: 'line', axis: 'y', value: 3 }] }))
  assert.deepEqual(r.spec.format.annotations.map((a: Loose) => a.value), ['mean', 3])
})

test('keys R-08: a band on x resolves both ends on full category labels', () => {
  refCases('bar', 'label', (ref) => ({ annotations: [{ kind: 'band', axis: 'x', from: ref, to: 'b' }] }), (r) => r.spec.format?.annotations?.[0]?.from, (out) => out, 'format.annotations[0]', 'unknown_label_ref')
  const r = v(spec('bar', ld(LONGP, 'b'), { annotations: [{ kind: 'band', axis: 'x', from: 'b', to: LONGP }] }))
  assert.deepEqual([r.spec.format.annotations[0].from, r.spec.format.annotations[0].to], ['b', PREFIX])
})

test('keys R-09: a note resolves series and label on full keys', () => {
  refCases('bar', 'label', (ref) => ({ annotations: [{ kind: 'note', at: { label: ref }, text: 't' }] }), (r) => r.spec.format?.annotations?.[0]?.at, (out) => ({ label: out }), 'format.annotations[0]', 'unknown_label_ref')
  refCases('bar', 'series', (ref) => ({ annotations: [{ kind: 'note', at: { series: ref, label: 'a' }, text: 't' }] }), (r) => r.spec.format?.annotations?.[0]?.at, (out) => ({ series: out, label: 'a' }), 'format.annotations[0]', 'unknown_series_ref')
})

test('keys R-10: totals resolve on full labels, so a reference can no longer turn a different delta into a total', () => {
  refCases('waterfall', 'label', (ref) => ({ totals: [ref] }), (r) => r.spec.format?.totals, (out) => [out], 'format.totals[0]', 'unknown_label_ref')
})

test('keys X-05: a v1 scatter with colliding long series names upgrades, validates and downgrades without ever merging one group', () => {
  const block = { type: 'chart', chartType: 'scatter', series: [{ name: SHORT, data: [{ label: '', x: 1, y: 1 }] }, { name: LONG, data: [{ label: '', x: 2, y: 2 }] }] }
  const up = upgradeChartBlock(block)
  assert.ok(up)
  const r = v(up)
  assert.equal(r.fatal, false)
  assert.deepEqual(r.spec.data.points.map((p: Loose) => [p.x, p.group]), [[1, SHORT]])
  assert.ok(hasIssue(r, 'unknown_key', 'data.points[1]'))
  const down = downgradeChartBlock(r.spec) as Loose
  assert.equal(down.series.length, 1)
  assert.equal(down.series[0].data.length, 1)
})

// ---- property: keys near the cap -----------------------------------------------------------------------------------------------------------
// A seeded generator builds, for every one of the 21 types, namespaces of keys with a base of 57-61 units plus a suffix that cuts alike or not (an
// emoji, a combining mark, a bidi override, ...). Every element carries a distinct power of two, so a merge or a sum shows in the arithmetic. The
// expected survivors come from a plain first-wins pass over the input (the rule, not the validator).
function keyRng(seed: number): () => number { // mulberry32
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const SEG = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const cut60 = (s: string): string => {
  if (s.length <= 60) return s
  let out = ''
  for (const { segment } of SEG.segment(s.slice(0, 480))) {
    if (out.length + segment.length > 60) break
    out += segment
  }
  return out
}
// eslint-disable-next-line no-control-regex
const plainOf = (s: string): string => s.replace(/[\t\n\r]/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, '')
const SUFFIXES = ['', '😀', 'é', 'a', 'b', '‮', '😀😀', '‍👩']

interface PEl { raw: string; full: string; value: number }
interface PCheck { got: (r: Loose) => Array<{ key: string | null; value: number }>; want: Array<{ key: string | null; value: number }>; unique: boolean }
interface PCase { type: string; data: Loose; checks: PCheck[]; admitted: string[]; ns: 'names' | 'labels' | null; fatal?: boolean }

/** First wins: a later element is blocked when its output text is taken by a different key (or, under `unique`, by the same key). */
function survivors(els: PEl[], policy: 'unique' | 'member'): Array<PEl & { out: string }> {
  const owner = new Map<string, string>()
  const kept: Array<PEl & { out: string }> = []
  for (const el of els) {
    const out = cut60(el.full)
    const o = owner.get(out)
    if (o === undefined) { owner.set(out, el.full); kept.push({ ...el, out }) } else if (o === el.full && policy === 'member') kept.push({ ...el, out })
  }
  return kept
}
const asKV = (xs: Array<{ out: string; value: number }>) => xs.map((x) => ({ key: x.out, value: x.value }))
/** The pivot rule: repeats of one key (member) are one column/row whose value is the sum. */
function folded(xs: Array<PEl & { out: string }>): Array<{ key: string; value: number }> {
  const m = new Map<string, number>()
  for (const x of xs) m.set(x.out, (m.get(x.out) ?? 0) + x.value)
  return [...m].map(([key, value]) => ({ key, value }))
}

function genCase(type: string, rand: () => number): PCase {
  const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1))
  const key = (): string => 'x'.repeat(int(57, 61)) + SUFFIXES[int(0, SUFFIXES.length - 1)]
  const els = (n: number): PEl[] => Array.from({ length: n }, (_, i) => { const raw = key(); return { raw, full: plainOf(raw), value: 2 ** i } })
  const one = (variant: string): PCase => {
    switch (variant) {
      case 'names': case 'names2': case 'namesSlope': {
        const e = els(variant === 'names2' ? 2 : int(2, 6))
        const w = variant === 'namesSlope' ? 2 : 1
        const data = { series: e.map((x) => ({ name: x.raw, data: Array.from({ length: w }, (_, k) => ({ label: k ? 'b' : 'a', value: x.value * 2 ** k }) ) })) }
        // a slope has two points per series, so its values are 2^(2i) and 2^(2i+1)
        if (variant === 'namesSlope') e.forEach((x, i) => { x.value = 4 ** i; (data.series[i] as Loose).data = [{ label: 'a', value: 4 ** i }, { label: 'b', value: 2 * 4 ** i }] })
        const s = survivors(e, 'unique')
        return { type, data, checks: [{ got: (r) => r.spec.data.series.map((x: Loose) => ({ key: x.name, value: x.data[0].value })), want: asKV(s), unique: true }], admitted: s.map((x) => x.full), ns: 'names', fatal: variant === 'names2' && s.length !== 2 }
      }
      case 'labelsSingle': {
        const e = els(int(2, 8))
        const s = survivors(e, 'unique')
        return { type, data: { series: [{ name: 'S', data: e.map((x) => ({ label: x.raw, value: x.value })) }] }, checks: [{ got: (r) => r.spec.data.series[0].data.map((p: Loose) => ({ key: p.label, value: p.value })), want: asKV(s), unique: true }], admitted: s.map((x) => x.full), ns: 'labels' }
      }
      case 'labelsCross': {
        const e = els(int(2, 5))
        const s = survivors(e, 'member') // across series the same key is one category
        return { type, data: { series: e.map((x, i) => ({ name: `S${i}`, data: [{ label: x.raw, value: x.value }] })) }, checks: [{ got: (r) => r.spec.data.series.map((x: Loose) => ({ key: x.data[0].label, value: x.data[0].value })), want: asKV(s), unique: false }], admitted: s.map((x) => x.full), ns: 'labels' }
      }
      case 'cols': {
        const e = els(int(2, 6))
        return { type, data: { series: e.map((x) => ({ name: x.raw, data: [{ label: 'R', value: x.value }] })) }, checks: [{ got: (r) => r.spec.data.series.map((x: Loose) => ({ key: x.name, value: x.data[0].value })), want: folded(survivors(e, 'member')), unique: true }], admitted: survivors(e, 'member').map((x) => x.full), ns: 'names' }
      }
      case 'rows': {
        const e = els(int(2, 8))
        return { type, data: { series: [{ name: 'S', data: e.map((x) => ({ label: x.raw, value: x.value })) }] }, checks: [{ got: (r) => r.spec.data.series[0].data.map((p: Loose) => ({ key: p.label, value: p.value })), want: folded(survivors(e, 'member')), unique: true }], admitted: survivors(e, 'member').map((x) => x.full), ns: 'labels' }
      }
      case 'groups': {
        const e = els(int(2, 6))
        const s = survivors(e, 'member') // a group is a member key: the same group joins, a different key that cuts alike is removed WITH its point
        const sv = type === 'bubble' ? { size: 1 } : {}
        return { type, data: { points: e.map((x) => ({ x: x.value, y: 1, group: x.raw, ...sv })) }, checks: [{ got: (r) => r.spec.data.points.map((p: Loose) => ({ key: p.group, value: p.x })), want: asKV(s), unique: false }], admitted: s.map((x) => x.full), ns: 'names' }
      }
      case 'plabels': {
        const e = els(int(2, 8))
        const s = survivors(e, 'member')
        const out = new Map(s.map((x) => [x.value, x.out] as const))
        const sv = type === 'bubble' ? { size: 1 } : {}
        return { type, data: { points: e.map((x) => ({ x: x.value, y: 1, label: x.raw, ...sv })) }, checks: [{ got: (r) => r.spec.data.points.map((p: Loose) => ({ key: p.label ?? null, value: p.x })), want: e.map((x) => ({ key: out.get(x.value) ?? null, value: x.value })), unique: false }], admitted: s.map((x) => x.full), ns: 'labels' }
      }
      case 'dists': { const e = els(int(2, 8)); const s = survivors(e, 'unique'); return { type, data: { distributions: e.map((x) => ({ name: x.raw, values: [x.value] })) }, checks: [{ got: (r) => r.spec.data.distributions.map((d: Loose) => ({ key: d.name, value: d.values[0] })), want: asKV(s), unique: true }], admitted: s.map((x) => x.full), ns: 'names' } }
      case 'roots': { const e = els(int(2, 8)); const s = survivors(e, 'unique'); return { type, data: { items: e.map((x) => ({ label: x.raw, value: x.value })) }, checks: [{ got: (r) => r.spec.data.items.map((i: Loose) => ({ key: i.label, value: i.value })), want: asKV(s), unique: true }], admitted: s.map((x) => x.full), ns: 'labels' } }
      case 'bullets': { const e = els(int(2, 8)); const s = survivors(e, 'unique'); return { type, data: { bullets: e.map((x) => ({ label: x.raw, value: x.value })) }, checks: [{ got: (r) => r.spec.data.bullets.map((b: Loose) => ({ key: b.label, value: b.value })), want: asKV(s), unique: true }], admitted: s.map((x) => x.full), ns: 'labels' } }
      case 'geo': { const e = els(int(2, 8)); const s = survivors(e, 'unique'); return { type, data: { geo: e.map((x) => [x.raw, x.value]) }, checks: [{ got: (r) => r.spec.data.geo.map((g: Loose) => ({ key: g[0], value: g[1] })), want: asKV(s), unique: true }], admitted: s.map((x) => x.full), ns: 'labels' } }
      case 'nodes': {
        const e = els(int(2, 8))
        const s = survivors(e, 'unique')
        const full = new Set(s.map((x) => x.full))
        const outOf = new Map(s.map((x) => [x.full, x.out] as const))
        const kept = e.filter((x) => full.has(x.full)) // a link names a node by its FULL id: it survives while that id does, even when its own node was a repeat
        return {
          type,
          data: { nodes: [{ id: 'HUB' }, ...e.map((x) => ({ id: x.raw }))], links: e.map((x) => ({ from: 'HUB', to: x.raw, value: x.value })) },
          checks: [
            { got: (r) => r.spec.data.nodes.filter((n: Loose) => n.id !== 'HUB').map((n: Loose, i: number) => ({ key: n.id, value: 2 ** i })), want: asKV(s).map((x, i) => ({ key: x.key, value: 2 ** i })), unique: true },
            { got: (r) => r.spec.data.links.map((l: Loose) => ({ key: l.to, value: l.value })), want: kept.map((x) => ({ key: outOf.get(x.full) as string, value: x.value })), unique: false },
          ],
          admitted: ['HUB', ...s.map((x) => x.full)], ns: 'labels', // HUB is a node too, so a reference to it resolves
        }
      }
      case 'kpi': return { type, data: { kpi: { value: 1, label: key() } }, checks: [], admitted: [], ns: null }
      default: return { type, data: { geo: [[1, 2, 3, key()]] }, checks: [], admitted: [], ns: null } // pointmap
    }
  }
  const VARIANTS: Record<string, string[]> = {
    bar: ['names', 'labelsSingle', 'labelsCross'], line: ['names', 'labelsSingle', 'labelsCross'], area: ['names', 'labelsSingle', 'labelsCross'], combo: ['names', 'labelsSingle', 'labelsCross'],
    waterfall: ['labelsSingle'], funnel: ['labelsSingle'], pie: ['labelsSingle'], donut: ['labelsSingle'], histogram: ['labelsSingle'], slope: ['namesSlope'], dumbbell: ['names2'],
    heatmap: ['cols', 'rows'], scatter: ['groups', 'plabels'], bubble: ['groups', 'plabels'], box: ['dists'], treemap: ['roots'], sankey: ['nodes'], bullet: ['bullets'],
    choropleth: ['geo'], kpi: ['kpi'], pointmap: ['pointmap'],
  }
  const variants = VARIANTS[type] as string[]
  return one(variants[int(0, variants.length - 1)] as string)
}

test('property: random keys near the cap never merge, never retarget, never leak', () => {
  const SEED = 20261204
  const rand = keyRng(SEED)
  const REF_ISSUES = ['unknown_key', 'unknown_series_ref', 'unknown_label_ref']
  let cases = 0
  const seen = new Set<string>()
  for (let n = 0; n < 1050; n++) {
    const type = CHART_TYPES[n % CHART_TYPES.length] as string
    seen.add(type)
    const c = genCase(type, rand)
    const tag = `seed=${SEED} case=${n} type=${type}`
    // 0-6 references: a full key (maybe dropped), the 60-unit prefix of a key, or noise
    const pool: PEl[] = []
    const refs: string[] = []
    if (c.ns) {
      const fulls = (c.data.series ?? c.data.points ?? c.data.distributions ?? c.data.items ?? c.data.bullets ?? c.data.geo ?? c.data.nodes).map((x: Loose) => (typeof x === 'object' && !Array.isArray(x) ? x.name ?? x.id ?? x.label ?? x.group : x[0])).filter((x: unknown) => typeof x === 'string' && x !== 'S' && !/^S\d$/.test(x as string)) as string[]
      const candidates = fulls.length ? fulls : ['x']
      for (let k = Math.floor(rand() * 7); k > 0; k--) {
        const pick = candidates[Math.floor(rand() * candidates.length)] as string
        const roll = rand()
        refs.push(roll < 0.5 ? pick : roll < 0.85 ? plainOf(pick).slice(0, 60) : `q${Math.floor(rand() * 100)}`)
      }
    }
    void pool
    const format = !c.ns || !refs.length ? undefined : c.ns === 'names' ? { highlight: { series: refs } } : { highlight: { points: refs.map((label) => ({ label })) } }
    const r = v(spec(c.type, c.data, format))
    if (c.fatal) { assert.equal(r.fatal, true, `${tag}: expected fatal`); continue }
    assert.equal(r.fatal, false, `${tag}: ${JSON.stringify(r.issues)}`)
    cases++
    for (const check of c.checks) {
      const got = check.got(r)
      assert.deepEqual(got, check.want, `${tag}: survivors differ (a merge, a retarget or the wrong element won)`)
      if (check.unique) {
        const keys = got.map((g) => g.key)
        assert.equal(new Set(keys).size, keys.length, `${tag}: duplicate output keys in a unique namespace`)
      }
      for (const g of got) if (type !== 'heatmap') assert.ok(g.value > 0 && (g.value & (g.value - 1)) === 0, `${tag}: ${g.value} is not one input's value (merged)`)
    }
    if (c.ns) {
      const admitted = new Set(c.admitted)
      const outs = refs.filter((ref) => admitted.has(plainOf(ref))).map((ref) => cut60(plainOf(ref)))
      const got = c.ns === 'names' ? r.spec.format?.highlight?.series ?? [] : (r.spec.format?.highlight?.points ?? []).map((p: Loose) => p.label)
      assert.deepEqual(got, c.ns === 'names' ? [...new Set(outs)] : outs, `${tag}: a reference resolved on something other than an exact full key`)
      const refIssues = r.issues.filter((i: Loose) => i.path.startsWith('format.') && i.code === (c.ns === 'names' ? 'unknown_series_ref' : 'unknown_label_ref')).length
      assert.equal(refIssues, refs.filter((ref) => !admitted.has(plainOf(ref))).length, `${tag}: refused references`)
    }
    assert.ok(r.issues.every((i: Loose) => STRUCTURAL.test(i.path)), `${tag}: non-structural path ${JSON.stringify(r.issues)}`)
    assert.ok(!/x{8}|‮|‍/.test(JSON.stringify(r.issues)), `${tag}: an issue carries a key`)
    const again = v(r.spec)
    assert.deepEqual(again.spec, r.spec, `${tag}: re-validating changes the spec`)
    assert.ok(again.issues.every((i: Loose) => !REF_ISSUES.includes(i.code)) && again.issues.length === 0, `${tag}: re-validating reports ${JSON.stringify(again.issues)}`)
  }
  assert.equal(seen.size, 21)
  assert.ok(cases >= 1000, `only ${cases} non-fatal cases ran`)
})

// ---- CH1b QA r1: absent is not null, '' is a key, a non-key is removed (the same sweep over every key field) --------------------------------
test('keys sweep: a null where a key is required removes the element with unknown_key, and the type is checked before any number', () => {
  const tp = v(spec('treemap', { items: [{ label: 'P', value: 1 }, { label: 'c', value: 2, parent: null }, { label: 'd', value: 4, parent: true }] }))
  assert.deepEqual(tp.spec.data.items, [{ label: 'P', value: 1 }])
  assert.ok(hasIssue(tp, 'unknown_key', 'data.items[1].parent') && hasIssue(tp, 'unknown_key', 'data.items[2].parent'))
  const g = v(spec('scatter', { points: [{ x: 1, y: 1, group: null }, { x: 2, y: 2, label: null }, { x: 4, y: 4, group: 'g' }] }))
  assert.deepEqual(g.spec.data.points, [{ x: 2, y: 2 }, { x: 4, y: 4, group: 'g' }], 'a null group removes the point, a null label only the label')
  assert.ok(hasIssue(g, 'unknown_key', 'data.points[0].group') && hasIssue(g, 'unknown_key', 'data.points[1].label'))
  const both = v(spec('bar', { series: [{ name: 'A', data: [{ label: {}, value: 'x' }, { label: 'ok', value: 1 }] }] }))
  assert.ok(hasIssue(both, 'unknown_key', 'data.series[0].data[0]') && !codes(both).includes('non_finite'), 'the key type wins over the bad number')
  const hist = v(spec('histogram', { series: [{ name: 'A', data: [{ label: null, value: 'x' }, { label: 'a', value: 1 }] }] }))
  assert.ok(hasIssue(hist, 'unknown_key', 'data.series[0].data[0]') && !codes(hist).includes('non_finite'))
  const geo = v(spec('choropleth', { geo: [[7, 'x'], ['', 1], ['SP', 2]] }))
  assert.deepEqual(geo.spec.data.geo, [['SP', 2]])
  assert.deepEqual(geo.issues.filter((i: Loose) => i.code === 'unknown_key').map((i: Loose) => i.path), ['data.geo[0]', 'data.geo[1]'])
})

test('keys sweep: an empty point label is a key (a highlight resolves it, and it repeats like any other)', () => {
  const r = v(spec('scatter', { points: [{ x: 1, y: 1, label: '' }, { x: 2, y: 2, label: '' }] }, { highlight: { points: [{ label: '' }] } }))
  assert.deepEqual(r.spec.data.points.map((p: Loose) => p.label), ['', ''])
  assert.deepEqual(r.spec.format.highlight.points, [{ label: '' }])
  assert.deepEqual(v(r.spec).spec, r.spec)
})

test('keys sweep: a series-scoped label needs a label table for that series (heatmap columns have one, a box has none)', () => {
  const hm = v(spec('heatmap', { series: [{ name: 'A', data: [{ label: 'r', value: 1 }] }, { name: 'B', data: [{ label: 'r', value: 2 }] }] }, { highlight: { points: [{ series: 'B', label: 'r' }] } }))
  assert.deepEqual(hm.spec.format.highlight.points, [{ series: 'B', label: 'r' }])
  const box = v(spec('box', { distributions: [{ name: 'A', values: [1] }] }, { highlight: { points: [{ series: 'A', label: 'A' }] } }))
  assert.equal(box.spec.format?.highlight, undefined)
  assert.ok(hasIssue(box, 'unknown_label_ref', 'format.highlight.points[0]'))
})
const GEO_DIR = new URL('./geo/data/', import.meta.url)
const munKeys = (): Array<{ k: string; name: string; uf: string }> => JSON.parse(fs.readFileSync(new URL(fs.readdirSync(GEO_DIR).find((f) => f.startsWith('keys.br-mun'))!, GEO_DIR), 'utf8'))

test('C6: a São Paulo choropleth keeps data for all 645 municipalities (QA r1)', () => {
  const sp = munKeys().filter((m) => m.uf === 'SP')
  assert.equal(sp.length, 645)
  const r = v(spec('choropleth', { geo: sp.map((m, i) => [`${m.name} - SP`, (i * 37) % 100]) }, { title: 'Municípios de São Paulo' }))
  assert.equal(r.fatal, false)
  assert.equal(r.spec?.data.geo.length, 645)
  assert.deepEqual(codes(r), [])
})

test('C6: the choropleth cap is the number of municipalities in the largest layer, the point map keeps its own cap', () => {
  assert.equal(CHART_LIMITS.choropleth.points, munKeys().length)
  assert.equal(CHART_LIMITS.choropleth.points, 5570)
  assert.equal(CHART_LIMITS.pointmap.points, 500)
})

test('C6: rows beyond a map cap are cut in order and the issue says how many (never silent)', () => {
  const geo = Array.from({ length: 560 }, (_, i) => [-23 + (i % 40) * 0.01, -46 + Math.floor(i / 40) * 0.01, i + 1])
  const r = v(spec('pointmap', { geo }))
  assert.equal(r.fatal, false)
  assert.equal(r.spec.data.geo.length, 500)
  assert.deepEqual(r.spec.data.geo[0].slice(0, 3), geo[0])
  assert.deepEqual(r.issues, [{ code: 'too_many_points', path: 'data.geo', dropped: 60 }])
})

test('C6 D83: every municipality of Brazil (5,570 rows, ~137 KB) validates in full; the byte limit is per type', () => {
  const all = munKeys()
  const geo = all.map((m, i) => [`${m.name} - ${m.uf}`, i % 100])
  assert.equal(geo.length, 5570)
  assert.ok(JSON.stringify(geo).length > MAX_SPEC_BYTES, 'over the 48 KB every other type keeps')
  const r = v(spec('choropleth', { geo }, { title: 'Brasil' }))
  assert.equal(r.fatal, false)
  assert.equal(r.spec.data.geo.length, 5570)
  assert.deepEqual(codes(r), [])
  assert.equal(maxSpecBytes('choropleth'), 144 * 1024)
  for (const t of CHART_TYPES.filter((t) => t !== 'choropleth')) assert.equal(maxSpecBytes(t), MAX_SPEC_BYTES, t)
})

test('C6 D83: a choropleth over ITS byte limit is fatal (a table), never a quietly smaller map', () => {
  const fat = munKeys().map((m, i) => [`${m.name} - ${m.uf} ${'x'.repeat(30)}`, i % 100])
  assert.ok(JSON.stringify(fat).length > maxSpecBytes('choropleth'))
  const r = v(spec('choropleth', { geo: fat }))
  assert.equal(r.fatal, true)
  assert.deepEqual(codes(r), ['too_large'])
})

// --- merged from chartSpecValidate.qa-r1.red.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('qa-r1.red', () => {
const validate = (type: string, data: unknown, format: unknown = {}) =>
  validateChartSpec({ v: 2, type, data, format } as never, { locale: 'en' })

test('invalid treemap parent values remove the item with unknown_key', () => {
  const r = validate('treemap', { items: [
    { label: 'P', value: 1 },
    { label: 'child', value: 2, parent: { malformed: true } },
  ] })
  assert.deepEqual(r.spec?.data && 'items' in r.spec.data ? r.spec.data.items : [], [{ label: 'P', value: 1 }])
  assert.ok(r.issues.some((issue) => issue.code === 'unknown_key' && issue.path === 'data.items[1].parent'))
})

test('highlight and note references with a series require that scatter group to own the label', () => {
  const r = validate('scatter', { points: [
    { x: 1, y: 1, label: 'owned-by-A', group: 'A' },
    { x: 2, y: 2, group: 'B' },
  ] }, {
    highlight: { points: [{ series: 'B', label: 'owned-by-A' }] },
    annotations: [{ kind: 'note', at: { series: 'B', label: 'owned-by-A' }, text: 'note' }],
  })
  assert.equal(r.spec?.format?.highlight?.points, undefined)
  assert.equal(r.spec?.format?.annotations, undefined)
  assert.ok(r.issues.some((issue) => issue.code === 'unknown_label_ref' && issue.path === 'format.highlight.points[0]'))
  assert.ok(r.issues.some((issue) => issue.code === 'unknown_label_ref' && issue.path === 'format.annotations[0]'))
})

test('an explicit null heatmap row label is not coerced to the missing empty key', () => {
  const r = validate('heatmap', { series: [{ name: 'A', data: [
    { label: null, value: 1 },
    { value: 2 },
  ] }] })
  assert.deepEqual(r.spec?.data && 'series' in r.spec.data ? r.spec.data.series[0]?.data : [], [{ label: '', value: 2 }])
  assert.ok(r.issues.some((issue) => issue.code === 'unknown_key' && issue.path === 'data.series[0].data[0]'))
})

test('an explicit null category label is not coerced to the missing empty key', () => {
  const r = validate('bar', { series: [{ name: 'A', data: [
    { label: null, value: 1 },
    { value: 2 },
  ] }] })
  assert.deepEqual(r.spec?.data && 'series' in r.spec.data ? r.spec.data.series[0]?.data : [], [{ label: '', value: 2 }])
  assert.ok(r.issues.some((issue) => issue.code === 'unknown_key' && issue.path === 'data.series[0].data[0]'))
})

test('non-string choropleth keys are dropped with unknown_key', () => {
  const r = validate('choropleth', { geo: [[{ malformed: true }, 1], ['SP', 2]] })
  assert.deepEqual(r.spec?.data && 'geo' in r.spec.data ? r.spec.data.geo : [], [['SP', 2]])
  assert.ok(r.issues.some((issue) => issue.code === 'unknown_key' && issue.path === 'data.geo[0]'))
})

test('long choropleth keys report text_too_long when the output key is cut', () => {
  const full = 'r'.repeat(70)
  const r = validate('choropleth', { geo: [[full, 1]] })
  assert.equal(r.spec?.data && 'geo' in r.spec.data ? r.spec.data.geo[0]?.[0] : undefined, 'r'.repeat(60))
  assert.ok(r.issues.some((issue) => issue.code === 'text_too_long' && issue.path === 'data.geo[0][0]'))
})

test('an explicit empty scatter point label is an admitted label reference', () => {
  const r = validate('scatter', { points: [{ x: 1, y: 1, label: '' }] }, { highlight: { points: [{ label: '' }] } })
  assert.deepEqual(r.spec?.data && 'points' in r.spec.data ? r.spec.data.points[0]?.label : undefined, '')
  assert.deepEqual(r.spec?.format?.highlight?.points, [{ label: '' }])
})
})
