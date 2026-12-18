import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateChartSpec } from './chartSpecValidate.js'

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
