// S6 (design-deck-generation §14, D-T4): the content guard protects charts. A `prism-chart` figure keeps its data in the `data-prism-chart` attribute, which no
// text/number/asset check reads, so a fix that dropped the chart passed the guard and the review reported it "fixed" (Tier 2 neutral/pt-fraud-table-12x5-r1, slide 3).
// Fixtures: scripts/fixtures/deck-review/fraud-s3-{with,without}-chart.html (slide 3 of r2 and the blank cell of r1, neutral DS).
//   node --test server/deckReview.figures.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { checkContent, cleanRejected, GUARD_REASONS, REJECT_REASONS } from './deckReview.ts'
import { encodeChartAttr, findChartFigures } from '../shared/deckChartPlaceholders.ts'

const fx = (name: string): string => readFileSync(fileURLToPath(new URL(`../scripts/fixtures/deck-review/${name}`, import.meta.url)), 'utf8')
const WITH = fx('fraud-s3-with-chart.html')
const WITHOUT = fx('fraud-s3-without-chart.html')
const check = (before: string, after: string) => checkContent({ before, after, briefText: '' })

const spec = (type: string, values: number[]) => ({ v: 2, type, data: { series: [{ name: 'S', data: values.map((value, i) => ({ label: `L${i}`, value })) }] } })
const slide = (...figs: string[]) => `<section><h1>Titulo</h1>${figs.join('')}</section>`
const fig = (s: unknown, extra = '') => `<figure class="prism-chart" data-prism-chart='${encodeChartAttr(s)}' ${extra}></figure>`

test('the fixtures are the two sides of the Tier 2 slide: one has the figure, the other the empty cell', () => {
  assert.match(WITH, /data-prism-chart=/)
  assert.doesNotMatch(WITHOUT, /data-prism-chart/)
})

test('a candidate without the figure is refused as figure_dropped (the blank slide of r1)', () => {
  assert.deepEqual(check(WITH, WITHOUT), { ok: false, reason: 'figure_dropped' })
})

test('the same slide is allowed; so is a figure resized by data-h / data-w / data-size', () => {
  assert.deepEqual(check(WITH, WITH), { ok: true })
  assert.deepEqual(check(WITH, WITH.replace('data-h="455"', 'data-h="300" data-w="900"').replace('data-size="full"', 'data-size="half"')), { ok: true })
})

test('the figure may move to another container and its quoting may change', () => {
  const moved = WITH.replace('<div class="c3-chart">', '<div class="c3-chart" style="padding:0">')
  assert.deepEqual(check(WITH, moved), { ok: true })
  const dq = WITH.replace(/data-prism-chart='([^']*)'/, (_m, v: string) => `data-prism-chart="${v.replace(/&#39;/g, "'").replace(/"/g, '&quot;')}"`)
  assert.deepEqual(check(WITH, dq), { ok: true })
})

test('a figure whose numbers change, or whose type changes, is refused as figure_changed', () => {
  const a = slide(fig(spec('bar', [1, 2, 3])))
  assert.deepEqual(check(a, slide(fig(spec('bar', [1, 2, 4])))), { ok: false, reason: 'figure_changed' })
  assert.deepEqual(check(a, slide(fig(spec('line', [1, 2, 3])))), { ok: false, reason: 'figure_changed' })
  assert.deepEqual(check(a, slide(fig(spec('bar', [1, 2])))), { ok: false, reason: 'figure_changed' }, 'a dropped data point is a changed figure')
})

test('formatting that is not data (title, orientation, number format, colours) does not count as a change', () => {
  const a = slide(fig({ ...spec('bar', [1, 2, 3]), format: { title: 'A', numbers: { style: 'percent' }, colors: ['#111'] } }))
  const b = slide(fig({ ...spec('bar', [1, 2, 3]), format: { title: 'B', orientation: 'horizontal', numbers: { style: 'currency' }, colors: ['#222'] } }))
  assert.deepEqual(check(a, b), { ok: true })
})

test('one of two figures dropped is figure_dropped; a figure the slide did not have is figure_changed', () => {
  const f1 = fig(spec('bar', [1, 2]))
  const f2 = fig(spec('line', [5, 6]))
  assert.deepEqual(check(slide(f1, f2), slide(f1)), { ok: false, reason: 'figure_dropped' })
  assert.deepEqual(check(slide(f1), slide(f1, f2)), { ok: false, reason: 'figure_changed' })
  assert.deepEqual(check(slide(f1, f2), slide(f2, f1)), { ok: true }, 'reordering whole figures is not a content change')
})

test('a slide that never had a figure is not affected; a spec that is not JSON must come back byte for byte', () => {
  assert.deepEqual(check('<section><p>a 1</p></section>', '<section><p>a 1</p></section>'), { ok: true })
  const odd = `<section><h1>T</h1><figure class="prism-chart" data-prism-chart="not json"></figure></section>`
  assert.deepEqual(check(odd, odd), { ok: true })
  assert.deepEqual(check(odd, odd.replace('not json', 'other')), { ok: false, reason: 'figure_changed' })
})

test('the new reasons are guard reasons and may leave the server in the refusal counts', () => {
  for (const r of ['figure_dropped', 'figure_changed']) {
    assert.ok((GUARD_REASONS as readonly string[]).includes(r), `${r} in GUARD_REASONS`)
    assert.ok((REJECT_REASONS as readonly string[]).includes(r), `${r} in REJECT_REASONS`)
  }
  assert.deepEqual(cleanRejected({ figure_dropped: 2, figure_changed: 1, nope: 3 }), { figure_dropped: 2, figure_changed: 1 })
})

const series = (name: string, points: Array<[string | number, number]>) => ({ name, data: points.map(([label, value]) => ({ label, value })) })
const bar = (...ss: unknown[]) => slide(fig({ v: 2, type: 'bar', data: { series: ss } }))

test('what a chart says is its identity: category labels (string or numeric), series names and geo codes; changing any is figure_changed (QA r1 point 2)', () => {
  const num = bar(series('S', [[2024, 10], [2025, 20]]))
  assert.deepEqual(check(num, bar(series('S', [[2025, 10], [2026, 20]]))), { ok: false, reason: 'figure_changed' }, 'numeric label')
  const str = bar(series('S', [['Norte', 10], ['Sul', 20]]))
  assert.deepEqual(check(str, bar(series('S', [['Norte', 10], ['Leste', 20]]))), { ok: false, reason: 'figure_changed' }, 'string label')
  assert.deepEqual(check(str, bar(series('Outra', [['Norte', 10], ['Sul', 20]]))), { ok: false, reason: 'figure_changed' }, 'series name')
  const geo = (code: string) => slide(fig({ v: 2, type: 'choropleth', data: { geo: [['SP', 10], [code, 20]] } }))
  assert.deepEqual(check(geo('RJ'), geo('MG')), { ok: false, reason: 'figure_changed' }, 'geo code')
  assert.deepEqual(check(geo('RJ'), geo('RJ')), { ok: true })
  // the same data with the keys written in another order is the same figure
  const reordered = slide(`<figure class="prism-chart" data-prism-chart='{"data":{"series":[{"data":[{"value":10,"label":"Norte"},{"value":20,"label":"Sul"}],"name":"S"}]},"type":"bar","v":2}'></figure>`)
  assert.deepEqual(check(str, reordered), { ok: true })
})

test('a chart moved to a tag the renderer does not draw counts as no figure: figure_dropped (QA r1 point 1)', () => {
  const before = slide(fig(spec('bar', [1, 2])))
  const after = before.replace('<figure', '<span').replace('</figure>', '</span>')
  assert.equal(findChartFigures(after).length, 0, 'the renderer does not recognize a span placeholder')
  assert.deepEqual(check(before, after), { ok: false, reason: 'figure_dropped' })
  // a <div> is drawn, so it is still the figure
  assert.deepEqual(check(before, before.replace('<figure', '<div').replace('</figure>', '</div>')), { ok: true })
})

test('a figure relocated between containers is the same figure', () => {
  const f = fig(spec('bar', [1, 2]))
  assert.deepEqual(check(`<section><div class="a">${f}</div><div class="b"></div></section>`, `<section><div class="a"></div><div class="b">${f}</div></section>`), { ok: true })
})

test('nested data keys in another order are the same figure at any depth (QA r2)', () => {
  const nested = (reverse: boolean, depth: number): Record<string, unknown> => {
    let value: Record<string, unknown> = reverse ? { z: 2, a: 1 } : { a: 1, z: 2 }
    for (let i = 0; i < depth; i++) value = { [`level${i}`]: value }
    return value
  }
  const withMeta = (meta: Record<string, unknown>) => slide(fig({ v: 2, type: 'bar', data: { series: [{ name: 'S', data: [{ label: 'A', value: 1, meta }] }] } }))
  for (const depth of [12, 40]) {
    assert.deepEqual(check(withMeta(nested(false, depth)), withMeta(nested(true, depth))), { ok: true }, `depth ${depth}`)
    const other = nested(true, depth)
    assert.notDeepEqual(check(withMeta(nested(false, depth)), withMeta({ ...other, extra: 1 })), { ok: true }, 'a real change at depth is still a change')
  }
})

test('a spec too large to canonicalize is compared byte for byte, never key-order sensitively (QA r2)', () => {
  const big = (reverse: boolean) => {
    const o: Record<string, number> = {}
    for (let i = 0; i < 60_000; i++) o[`k${reverse ? 60_000 - i : i}`] = i
    return slide(fig({ v: 2, type: 'bar', data: { series: [], meta: o } }))
  }
  assert.deepEqual(check(big(false), big(false)), { ok: true }, 'identical bytes')
  assert.deepEqual(check(big(false), big(true)), { ok: false, reason: 'figure_changed' }, 'other bytes')
})
