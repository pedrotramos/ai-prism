// QA regression tests for CH2: scatter/bubble references retain their optional group index.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compileECharts } from './compileECharts.ts'
import { DEFAULT_CHART_STRINGS } from './describe.ts'
import { DEFAULT_CHART_THEME } from './theme.ts'
import type { CompileContext } from './compileECharts.ts'
import { validateChartSpec } from '../chartSpecValidate.ts'

const ctx: CompileContext = {
  theme: DEFAULT_CHART_THEME,
  width: 640,
  height: 320,
  locale: 'en',
  mode: 'interactive',
  reducedMotion: false,
  strings: DEFAULT_CHART_STRINGS,
}
const repeatedLabelSpec = (format: Record<string, unknown>) => validateChartSpec({
  v: 2,
  type: 'scatter',
  data: { points: [
    { x: 1, y: 1, label: 'shared', group: 'A' },
    { x: 9, y: 9, label: 'shared', group: 'B' },
  ] },
  format,
}, { locale: 'en' })

const compileChecked = (checked: ReturnType<typeof repeatedLabelSpec>) => {
  assert.equal(checked.fatal, false)
  assert.deepEqual(checked.issues, [])
  assert.ok(checked.spec)
  return compileECharts(checked.spec, ctx) as any
}

test('scatter point highlight with a series qualifier targets that group when labels repeat', () => {
  const option = compileChecked(repeatedLabelSpec({
    highlight: { points: [{ series: 'B', label: 'shared' }], others: 'muted' },
  }))
  const byGroup = new Map<string, any>(option.series.map((series: any) => [series.name, series]))
  assert.equal(byGroup.get('A').data[0].itemStyle.color, DEFAULT_CHART_THEME.muted)
  assert.equal(byGroup.get('B').data[0].itemStyle.color, DEFAULT_CHART_THEME.accent)
})

test('scatter note with a series qualifier uses that group point when labels repeat', () => {
  const option = compileChecked(repeatedLabelSpec({
    annotations: [{ kind: 'note', at: { series: 'B', label: 'shared' }, text: 'B note' }],
  }))
  const byGroup = new Map<string, any>(option.series.map((series: any) => [series.name, series]))
  assert.equal(byGroup.get('A').markPoint, undefined)
  assert.deepEqual(byGroup.get('B').markPoint.data[0].coord, [9, 9])
  assert.equal(byGroup.get('B').markPoint.data[0].label.formatter(), 'B note')
})

test('combo note on a secondary-axis series is attached to that series', () => {
  const checked = validateChartSpec({
    v: 2,
    type: 'combo',
    data: { series: [
      { name: 'Revenue', data: [{ label: 'Jan', value: 100 }, { label: 'Feb', value: 120 }] },
      { name: 'Margin', data: [{ label: 'Jan', value: 10 }, { label: 'Feb', value: 15 }] },
    ] },
    format: {
      series: [
        { name: 'Revenue', mark: 'bar', axis: 'y' },
        { name: 'Margin', mark: 'line', axis: 'y2' },
      ],
      annotations: [{ kind: 'note', at: { series: 'Margin', label: 'Feb' }, text: 'Margin note' }],
    },
  }, { locale: 'en' })
  const option = compileChecked(checked)
  const revenue = option.series.find((series: any) => series.name === 'Revenue')
  const margin = option.series.find((series: any) => series.name === 'Margin')
  assert.equal(revenue.yAxisIndex ?? 0, 0)
  assert.equal(margin.yAxisIndex, 1)
  assert.equal(revenue.markPoint, undefined)
  assert.deepEqual(margin.markPoint.data[0].coord, [1, 15])
})

test('near-cap series names that collapse to one output key are removed before references compile', () => {
  const name = 'n'.repeat(60)
  const checked = validateChartSpec({
    v: 2,
    type: 'combo',
    data: { series: [
      { name, data: [{ label: 'Jan', value: 100 }, { label: 'Feb', value: 1 }] },
      { name: `${name}B`, data: [{ label: 'Jan', value: 1 }, { label: 'Feb', value: 100 }] },
    ] },
    format: {
      sort: { by: 'value', order: 'desc', series: `${name}B` },
      series: [
        { name, mark: 'bar', axis: 'y' },
        { name: `${name}B`, mark: 'line', axis: 'y2' },
      ],
    },
  }, { locale: 'en' })
  assert.equal(checked.fatal, false)
  assert.ok(checked.spec)
  const names = (checked.spec.data as any).series.map((series: any) => series.name)
  assert.equal(new Set(names).size, names.length)
})
