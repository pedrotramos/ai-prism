// sanitizeHtmlDeck and the chart placeholder (design-charts §R.8 CH5): the stored HTML keeps ONLY the canonical `data-prism-chart` attribute; a spec that cannot
// be drawn becomes a table; nothing the model drew inside the figure survives as chart markup.
//   node --test server/deckCharts.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeHtmlDeck } from './domains/chat/blocks.ts'
import { sanitizeDeckSlideHtml } from './domains/branding/sanitizeDsHtml.ts'
import { findChartFigures } from '../shared/deckChartPlaceholders.ts'
import { SLIDE_MATERIALIZE_POLICY } from './deckHtmlPolicy.ts'
import { canonicalizeDeckCharts } from './deckCharts.ts'

const SPEC = { v: 2, type: 'bar', data: { series: [{ name: 'Receita', data: [{ label: 'Norte', value: 10 }, { label: 'Sul', value: 30 }] }] }, format: { title: 'Sul lidera' } }
const save = (html: string): string => {
  const d = sanitizeHtmlDeck({ title: 't', slides: [html] })
  assert.ok(d, 'the deck is kept')
  return d.slides[0] as string
}
const fig = (spec: unknown, inner = '') => `<section class="slide"><figure class="prism-chart" data-size="half" data-prism-chart='${JSON.stringify(spec).replace(/&/g, '&amp;').replace(/'/g, '&#39;')}'>${inner}</figure></section>`

test('a valid spec is stored as the canonical attribute and nothing else', () => {
  const out = save(fig(SPEC))
  const [f] = findChartFigures(out)
  assert.ok(f)
  assert.deepEqual(JSON.parse(f.spec as string), SPEC)
  assert.ok(!/<svg/.test(out))
  assert.match(out, /data-size="half"/)
  assert.equal(save(out), out, 'saving again changes nothing (canonical form is a fixed point)')
})

test('a drawing injected by a renderer is not stored: only the attribute stays', () => {
  const out = save(fig(SPEC, '<svg data-prism-chart-svg width="540" height="420"><g><rect width="5" height="5"/></g></svg>'))
  assert.ok(!/<svg/.test(out) && !/data-prism-chart-svg/.test(out))
  assert.equal(findChartFigures(out).length, 1)
})

test('the same figure survives the sanitizer round trip with the attribute escaped by it (double-quoted, &quot;)', () => {
  const dq = `<section class="slide"><figure data-prism-chart="${JSON.stringify(SPEC).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></figure></section>`
  const out = save(dq)
  assert.deepEqual(JSON.parse(findChartFigures(out)[0]!.spec as string), SPEC)
})

test('a spec that cannot be drawn becomes a table of its data', () => {
  const out = save(fig({ ...SPEC, type: 'not-a-type' }))
  assert.match(out, /<table/)
  assert.match(out, /Norte/)
  assert.equal(findChartFigures(out).length, 0)
})

test('a spec with nothing to show, a ref and broken JSON are removed, not stored as a blank figure', () => {
  for (const html of [fig({ v: 2, type: 'bar', data: { ref: 'candidate_1' } }), `<section class="slide"><figure data-prism-chart='{not json'></figure><p>keep</p></section>`, fig({ v: 2, type: 'bar', data: { series: [] } })]) {
    const out = save(html)
    assert.equal(findChartFigures(out).length, 0)
    assert.ok(!/<table/.test(out))
  }
})

test('the model\'s format is kept as written; a partial spec is repaired, not replaced', () => {
  const spec = { ...SPEC, format: { title: 'T', highlight: { points: [{ series: 'Receita', label: 'Sul' }] }, annotations: [{ kind: 'line', axis: 'y', value: 99999999, label: 'meta' }], bogus: 1 } }
  const out = save(fig(spec))
  const stored = JSON.parse(findChartFigures(out)[0]!.spec as string)
  assert.equal(stored.type, 'bar')
  assert.equal(stored.format.title, 'T')
  assert.ok(!('bogus' in stored.format), 'an unknown key is removed by the validator')
})

test('an oversized attribute is a table, not a truncated tag', () => {
  const rows = Array.from({ length: 12000 }, (_, i) => ({ label: `L${i}`, value: i }))
  const out = save(fig({ v: 2, type: 'bar', data: { series: [{ name: 'S', data: rows }] } }))
  assert.equal(findChartFigures(out).length, 0)
  assert.ok(!/data-prism-chart=/.test(out))
  assert.match(out, /<table/)
})

test('hand-drawn SVG slides are stored exactly as before', () => {
  const html = '<section class="slide"><svg viewBox="0 0 10 10"><rect width="5" height="5" fill="#123456"/></svg></section>'
  assert.equal(save(html), sanitizeDeckSlideHtml(html), 'the same bytes the sanitizer alone produces (no chart pass touches it)')
  assert.match(save(html), /<rect[^>]*fill="#123456"/)
})

test('the materialize policy tells the model to write the placeholder, not to draw chart SVG', () => {
  assert.match(SLIDE_MATERIALIZE_POLICY, /data-prism-chart/)
  assert.match(SLIDE_MATERIALIZE_POLICY, /data-size/)
  assert.doesNotMatch(SLIDE_MATERIALIZE_POLICY, /desenhe SVG inline \(barras, linhas, área, pizza\)/)
})

// C6: the model may put a map in a slide through the SAME placeholder (D41: never `data-prism-map`, never hand-drawn paths)
test('the materialize policy teaches the two map types through the same placeholder', () => {
  assert.match(SLIDE_MATERIALIZE_POLICY, /"choropleth"[^\n]*"geo"/)
  assert.match(SLIDE_MATERIALIZE_POLICY, /"pointmap"/)
  assert.doesNotMatch(SLIDE_MATERIALIZE_POLICY, /data-prism-map/)
})

test('a map spec is validated and stored as the canonical attribute, with no geometry', () => {
  const map = { v: 2, type: 'choropleth', data: { geo: [['SP', 120], ['RJ', 80]] }, format: { title: 'Receita por UF' } }
  const out = save(fig(map))
  const [f] = findChartFigures(out)
  assert.deepEqual(JSON.parse(f!.spec as string).data, map.data)
  assert.ok(!/<svg|<path|data-prism-map/.test(out))
})

// C6 QA r1: a cut is visible. The canonical figure remembers how many rows were not drawn, so the drawing can say so (the stored spec is already cut).
const pointsSpec = (n: number) => ({ v: 2, type: 'pointmap', data: { geo: Array.from({ length: n }, (_, i) => [-23 + (i % 40) * 0.01, -46 + Math.floor(i / 40) * 0.01, i + 1]) }, format: { title: 'Lojas' } })

test('a map cut at save time is stamped with the number of rows not drawn, and the stamp is a fixed point', () => {
  const once = save(fig(pointsSpec(560)))
  assert.match(once, /data-prism-truncated="60"/)
  assert.equal(save(once), once, 'saving again neither loses nor doubles the stamp')
})

test('a figure that was not cut carries no stamp; a malformed stamp is dropped (a valid one is only a note on the author\'s own slide, so a re-save keeps it)', () => {
  assert.doesNotMatch(save(fig(pointsSpec(20))), /data-prism-truncated/)
  for (const bad of ['abc', '-3', '0', '1e9', '']) {
    assert.doesNotMatch(save(fig(pointsSpec(20)).replace('<figure ', `<figure data-prism-truncated="${bad}" `)), /data-prism-truncated/, bad)
  }
  assert.match(save(fig(pointsSpec(560)).replace('<figure ', '<figure data-prism-truncated="5" ')), /data-prism-truncated="65"/, 'a new cut adds to the one already recorded')
})

// ---- F13: the box the fit (or the model) sets on a chart figure survives the save ---------------------------------------------------------------------
test('F13 data-h and data-w stay on the figure through the sanitizer and canonicalizeDeckCharts, and saving again changes nothing', () => {
  const html = `<section class="slide"><figure class="prism-chart" data-size="half" data-h="260" data-w="400" data-prism-chart='${JSON.stringify(SPEC)}'></figure></section>`
  const out = save(html)
  assert.match(out, /data-h="260"/)
  assert.match(out, /data-w="400"/)
  assert.equal(save(out), out)
  assert.equal(canonicalizeDeckCharts(out), out)
  assert.match(canonicalizeDeckCharts(html), /data-h="260"[^>]*data-w="400"|data-w="400"[^>]*data-h="260"/)
})
