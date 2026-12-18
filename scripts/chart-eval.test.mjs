// The chart eval's own contract (CH9): the fixtures are well formed and the scorer says what it claims. No gateway, no model.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadCases, scoreChart, scoreEdit, summarize, meets, usesY2, hasStoryDevice, TARGETS } from './chart-eval.mjs'
import { CHART_TYPES } from '../shared/chartSpec.ts'
import { validateChartSpec } from '../shared/chartSpecValidate.ts'
import { applyChartEdit } from '../server/chartTools.ts'

const cases = loadCases()

test('24 cases, unique ids, every language, every family the brief names', () => {
  assert.equal(cases.length, 24)
  assert.equal(new Set(cases.map((c) => c.id)).size, 24)
  assert.deepEqual([...new Set(cases.map((c) => c.lang))].sort(), ['en', 'es', 'pt'])
  assert.equal(cases.filter((c) => c.edit).length, 4)
  const tags = new Set(cases.flatMap((c) => c.tags || []))
  for (const t of ['img1', 'time', 'part-to-whole', 'distribution', 'correlation', 'flow', 'before-after', 'kpi', 'geo', 'explicit', 'negation', 'prefiero', 'mejor', 'edit']) assert.ok(tags.has(t), t)
})

test('every case carries data and a known type set; stored edit charts are valid specs', () => {
  for (const c of cases) {
    assert.ok(c.prompt && (c.inline || c.rows || c.edit || c.id === 'single-kpi'), c.id)
    if (c.edit) {
      assert.ok(validateChartSpec({ v: 2, ...c.edit.stored }, { locale: 'pt' }).spec, c.id)
      assert.ok(c.edit.expect.length > 0, c.id)
    } else assert.ok(c.acceptable?.length, c.id)
    for (const t of [...(c.acceptable || []), ...(c.avoid || []), ...(c.explicit?.honor || []), ...(c.explicit?.avoid || [])]) assert.ok(CHART_TYPES.includes(t), `${c.id}: ${t}`)
  }
})

test('scoreChart: type set, explicit request, restraint, story device, fatal = invalid', () => {
  const c = { acceptable: ['bar'], avoid: ['line'], basic: true, story: true, explicit: { honor: ['bar'] } }
  const bar = (format = {}) => ({ type: 'chart', spec: { type: 'bar', data: {}, format } })
  assert.deepEqual(scoreChart(c, bar()), { valid: true, type: 'bar', typeAcceptable: true, explicitHonored: true, restraint: true, story: false })
  assert.equal(scoreChart(c, bar({ highlight: { points: [{ label: 'a' }] } })).story, true)
  assert.equal(scoreChart(c, bar({ annotations: [{}, {}] })).restraint, false)
  assert.equal(scoreChart(c, bar({ series: [{ name: 'x', axis: 'y2' }] })).restraint, false)
  assert.equal(scoreChart(c, { type: 'chart', spec: { type: 'line', data: {} } }).typeAcceptable, false)
  assert.equal(scoreChart(c, { type: 'chart', fatal: true, spec: { type: 'table' } }).valid, false)
  assert.equal(scoreChart(c, null).valid, false)
  assert.equal(usesY2({ format: { axes: { y2: {} } } }), true)
  assert.equal(hasStoryDevice({ format: { highlight: { series: [] } } }), false)
})

test('scoreEdit: a tool call that applies keeps the data; a data key, a wrong id or no call does not', () => {
  const c = cases.find((x) => x.id === 'edit-horizontal-sort')
  c.edit.chartId = 'c:1:0'
  const call = (args) => [{ function: { name: 'update_chart', arguments: JSON.stringify(args) } }]
  const good = scoreEdit(c, call({ chart_id: 'c:1:0', format: { orientation: 'horizontal', sort: { by: 'value', order: 'desc' } } }), '', applyChartEdit)
  assert.deepEqual([good.valid, good.dataIdentical, good.asked], [true, true, true])
  assert.equal(scoreEdit(c, call({ chart_id: 'c:1:0', format: { orientation: 'horizontal' } }), '', applyChartEdit).asked, false)
  assert.equal(scoreEdit(c, call({ chart_id: 'c:1:0', data: {} }), '', applyChartEdit).valid, false)
  assert.equal(scoreEdit(c, call({ chart_id: 'c:9:9', format: { title: 'x' } }), '', applyChartEdit).valid, false)
  assert.equal(scoreEdit(c, null, 'text', applyChartEdit).called, false)
  assert.equal(scoreEdit(c, call({ chart_id: 'c:1:0', format: { title: 'x' } }), '```prism-block\n{}', applyChartEdit).dataIdentical, false)
})

test('scoreEdit: a result whose data differs from the stored data is not data-identical, even when the apply says ok', () => {
  const c = cases.find((x) => x.id === 'edit-horizontal-sort')
  c.edit.chartId = 'c:1:0'
  const calls = [{ function: { name: 'update_chart', arguments: JSON.stringify({ chart_id: 'c:1:0', format: { title: 'x' } }) } }]
  const changed = { ...c.edit.stored, data: { series: [{ name: 'R', data: [{ label: 'a', value: 9 }] }] } }
  assert.equal(scoreEdit(c, calls, '', () => ({ ok: true, spec: changed })).dataIdentical, false)
})

test('candidate ids come from the turn allocator: candidate_1..N per case', async () => {
  const { allocateCandidateIds } = await import('../server/chartCandidateIds.ts')
  const state = { nextId: 1, items: [] }
  allocateCandidateIds(state, [{}, {}])
  assert.deepEqual(state.items.map((x) => x.id), ['candidate_1', 'candidate_2'])
})

test('summarize and meets use the brief targets', () => {
  const rows = [{ valid: true, typeAcceptable: true }, { valid: true, typeAcceptable: false }, { isEdit: true, valid: true, dataIdentical: true }]
  const s = summarize(rows)
  assert.equal(s.valid.n, 3)
  assert.equal(s.typeAcceptable.rate, 0.5)
  assert.equal(meets(s).typeAcceptable, false)
  assert.equal(meets(s).editsDataIdentical, true)
  assert.equal(meets(s).story, null)
  assert.deepEqual(Object.keys(TARGETS), ['valid', 'typeAcceptable', 'explicitHonored', 'restraint', 'story', 'editsDataIdentical'])
})
