// One rule for how many points a chart holds and when it zooms (CH3 carry-over: the validator capped every series type at 30 points while the
// renderer only auto-zooms above 60, so `auto` could never fire).
//   The rule: the three time-flowing series types (line, area, combo) hold up to 120 points per series, because cutting a daily or weekly series
//   at 30 shows the first month of the story and silently hides the rest; every other series type stays at 30 (bars, slices and stages stop
//   being legible long before that). `interaction.zoom: 'auto'` turns the slider on above 60 points, so it fires exactly for the types that can
//   hold more than 60.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CHART_LIMITS, MAX_SPEC_BYTES, type ChartType } from './chartSpec.ts'
import { validateChartSpec } from './chartSpecValidate.ts'
import { ZOOM_AUTO_POINTS, zoomable } from './chart/support.ts'

const series = (n: number, k = 1) => Array.from({ length: k }, (_, j) => ({ name: `s${j}`, data: Array.from({ length: n }, (_, i) => ({ label: `2024-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`, value: i + j })) }))
const ok = (type: ChartType, n: number, k = 1) => validateChartSpec({ v: 2, type, data: { series: series(n, k) } }, { locale: 'pt' })

test('line, area and combo hold 120 points per series; the 61st point is kept and the chart zooms on auto', () => {
  for (const type of ['line', 'area', 'combo'] as const) {
    assert.equal(CHART_LIMITS[type].points, 120, type)
    const r = ok(type, 90)
    assert.equal(r.fatal, false)
    assert.deepEqual(r.issues, [])
    const spec = r.spec!
    assert.equal(spec.data && 'series' in spec.data ? spec.data.series[0]!.data.length : 0, 90)
    assert.equal(zoomable(spec), true, `${type}: 90 points is above the ${ZOOM_AUTO_POINTS} threshold`)
  }
})

test('past 120 points the series is cut and reported once (too_many_points), as for every cap', () => {
  const r = ok('line', 200)
  assert.equal(r.fatal, false)
  assert.deepEqual(r.issues.map((i) => i.code), ['too_many_points'])
  assert.equal(r.spec && 'series' in r.spec.data ? r.spec.data.series[0]!.data.length : 0, 120)
})

test('every other series type stays at 30 and never auto-zooms (60 is unreachable for it)', () => {
  for (const type of ['bar', 'pie', 'donut', 'waterfall', 'funnel', 'dumbbell'] as const) {
    assert.equal(CHART_LIMITS[type].points, 30, type)
  }
  const r = ok('bar', 45)
  assert.deepEqual(r.issues.map((i) => i.code), ['too_many_points'])
  assert.equal(zoomable(r.spec!), false)
})

test('consistency: any type whose cap is above the auto-zoom threshold can reach it, and the biggest allowed line still fits the spec size budget', () => {
  const reachable = (Object.keys(CHART_LIMITS) as ChartType[]).filter((t) => CHART_LIMITS[t].points > ZOOM_AUTO_POINTS && ['bar', 'line', 'area', 'combo', 'waterfall'].includes(t))
  assert.deepEqual(reachable.sort(), ['area', 'combo', 'line'])
  const big = ok('line', 120, CHART_LIMITS.line.series)
  assert.equal(big.fatal, false, 'six series of 120 daily points')
  assert.ok(Buffer.byteLength(JSON.stringify(big.spec)) <= MAX_SPEC_BYTES)
  assert.deepEqual(big.issues, [])
})
