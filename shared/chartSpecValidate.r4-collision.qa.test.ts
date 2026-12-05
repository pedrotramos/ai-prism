import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateChartSpec } from './chartSpecValidate.js'

const short = 'x'.repeat(59)
const long = `${short}😀`
const validate = (type: string, data: unknown, format: unknown = {}) =>
  validateChartSpec({ v: 2, type, data, format } as never, { locale: 'en' })

test('distinct full heatmap column names that truncate alike are not summed together', () => {
  const r = validate('heatmap', { series: [
    { name: short, data: [{ label: 'R', value: 1 }] },
    { name: long, data: [{ label: 'R', value: 100 }] },
  ] })
  const series = r.spec?.data && 'series' in r.spec.data ? r.spec.data.series : []
  assert.ok(r.fatal || (series.length === 1 && series[0].data[0]?.value === 1),
    'keep only the first column (or make the chart fatal); do not merge the second value into it')
})

test('distinct full bubble group names that truncate alike do not merge points into one group', () => {
  const r = validate('bubble', { points: [
    { x: 1, y: 1, size: 1, group: short },
    { x: 2, y: 2, size: 1, group: long },
  ] })
  const points = r.spec?.data && 'points' in r.spec.data ? r.spec.data.points : []
  assert.ok(r.fatal || points.length < 2 || new Set(points.map((point) => point.group)).size === points.length,
    'drop a colliding group or make the chart fatal; do not collapse distinct groups')
})

test('distinct full series names that truncate alike remain uniquely addressable', () => {
  const r = validate('combo', { series: [
    { name: short, data: [{ label: 'A', value: 1 }] },
    { name: long, data: [{ label: 'A', value: 100 }] },
  ] }, { series: [{ name: long, mark: 'line' }] })
  const series = r.spec?.data && 'series' in r.spec.data ? r.spec.data.series : []
  assert.ok(r.fatal || new Set(series.map((item) => item.name)).size === series.length,
    'drop an unaddressable series or make the chart fatal; do not output duplicate identity keys')
})
