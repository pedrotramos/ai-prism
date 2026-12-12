// describeChart (the text alternative), chartToCsv (the CSV download) and the chart strings.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeChart, chartToCsv, DEFAULT_CHART_STRINGS } from './describe.ts'
import { FIXTURES, RENDERABLE_TYPES } from './testFixtures.ts'
import type { ChartSpec } from '../chartSpec.ts'

test('describeChart names the type, the title, the size and the extremes', () => {
  const d = describeChart(FIXTURES.bar, 'en', DEFAULT_CHART_STRINGS)
  assert.match(d, /^Bar chart: EMEA grew fastest\./)
  assert.match(d, /2 series/)
  assert.match(d, /4 categories/)
  assert.match(d, /Highest: North America \(41\.5\)/)
  assert.match(d, /Lowest: LATAM \(12\.4\)/)
})

test('describeChart works for every type and without a title', () => {
  for (const t of RENDERABLE_TYPES) {
    const d = describeChart(FIXTURES[t], 'en', DEFAULT_CHART_STRINGS)
    assert.ok(d.length > 10 && d.length < 600, `${t}: ${d}`)
    assert.ok(!/undefined|NaN|\[object/.test(d), `${t}: ${d}`)
  }
  assert.match(describeChart({ ...FIXTURES.line, format: undefined }, 'en', DEFAULT_CHART_STRINGS), /Untitled chart/)
})

test('describeChart strips control characters from model text', () => {
  const spec: ChartSpec = { ...FIXTURES.line, format: { title: 'a\u0000b‮c' } }
  assert.ok(!/[\u0000-\u001f‮]/.test(describeChart(spec, 'en', DEFAULT_CHART_STRINGS)))
})

test('chartToCsv: a header, one row per label, quoting, and formula cells defused', () => {
  const csv = chartToCsv(FIXTURES.bar)
  assert.equal(csv.split('\r\n')[0], 'Category,Q2,Q3')
  assert.equal(csv.split('\r\n')[1], 'North America,41.2,41.5')
  const nasty: ChartSpec = { v: 2, type: 'bar', data: { series: [{ name: '=cmd', data: [{ label: '=SUM(1)', value: -5 }, { label: '+1', value: null }, { label: 'a,"b"', value: 2 }, { label: '@x', value: 1 }, { label: '-y', value: 1 }] }] } }
  const rows = chartToCsv(nasty).split('\r\n')
  assert.equal(rows[0], "Category,'=cmd")
  assert.equal(rows[1], "'=SUM(1),-5", 'a number stays a number, a text cell is defused')
  assert.equal(rows[2], "'+1,")
  assert.equal(rows[3], '"a,""b""",2')
  assert.equal(rows[4], "'@x,1")
  assert.equal(rows[5], "'-y,1")
})

test('chartToCsv covers every data shape', () => {
  assert.match(chartToCsv(FIXTURES.scatter), /^x,y,group/)
  assert.match(chartToCsv(FIXTURES.box), /^name,value/)
  assert.match(chartToCsv(FIXTURES.sankey), /^from,to,value/)
  assert.match(chartToCsv(FIXTURES.treemap), /^label,value,parent/)
  assert.match(chartToCsv(FIXTURES.kpi), /^label,value/)
  assert.match(chartToCsv(FIXTURES.bullet), /^label,value,target/)
  for (const t of RENDERABLE_TYPES) assert.ok(chartToCsv(FIXTURES[t]).length > 5, t)
})

import { chartRows } from './describe.ts'
test('a point map\'s table has lat, lng, value and label columns (not region/value)', () => {
  const spec = { v: 2, type: 'pointmap', data: { geo: [[-23.5, -46.6, 10, 'SP'], [-22.9, -43.2, 5]] }, format: {} } as unknown as ChartSpec
  const r = chartRows(spec)
  assert.deepEqual(r.columns, ['lat', 'lng', 'value', 'label'])
  assert.deepEqual(r.rows, [[-23.5, -46.6, 10, 'SP'], [-22.9, -43.2, 5, null]])
  const c = { v: 2, type: 'choropleth', data: { geo: [['SP', 1]] }, format: {} } as unknown as ChartSpec
  assert.deepEqual(chartRows(c).columns, ['region', 'value'])
})
