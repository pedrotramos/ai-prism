// The server check render draws the deck's chart figures (T9 chart gate): the stored slide carries only the `data-prism-chart` spec, so without this the
// render host showed an empty plot and a chart slide could be `passed` unreviewed. Pure: no browser.
//   node --test server/slideRender/charts.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveSlideCharts } from './charts.ts'
import { encodeChartAttr } from '../../shared/deckChartPlaceholders.ts'

const BAR = { v: 2, type: 'bar', data: { series: [{ name: 'Receita', data: [{ label: 'Norte', value: 10 }, { label: 'Sul', value: 30 }] }] }, format: { title: 'Sul lidera' } }
const MAP = { v: 2, type: 'choropleth', data: { geo: [['SP', 10], ['RJ', 20]] }, format: { title: 'Mapa' } }
const figure = (spec: unknown) => `<figure class="prism-chart" data-size="half" data-prism-chart='${encodeChartAttr(spec)}'></figure>`
const slide = (inner: string) => `<section><h2>Título</h2>${inner}</section>`

test('a bar chart figure is drawn as an SVG with marks, and counts as rendered', async () => {
  const r = await resolveSlideCharts(slide(figure(BAR)), null)
  assert.equal(r.figures, 1)
  assert.equal(r.unrendered, 0)
  assert.match(r.html, /<svg[^>]*data-prism-chart-svg/)
  assert.ok((r.html.match(/<path\b/g) || []).length >= 2, 'the bars are drawn')
})

test('a slide without a chart is returned byte for byte, and the chart runtime is not needed', async () => {
  const html = slide('<p>sem gráfico</p>')
  const r = await resolveSlideCharts(html, null)
  assert.deepEqual(r, { html, figures: 0, unrendered: 0 })
})

test('a map the server cannot draw offline stays unrendered (never counted as drawn)', async () => {
  const r = await resolveSlideCharts(slide(figure(MAP)), null)
  assert.equal(r.figures, 1)
  assert.equal(r.unrendered, 1)
})

test('a spec that cannot be drawn at all is removed by the resolver: nothing is left to review, nothing is counted', async () => {
  const r = await resolveSlideCharts(slide(`<figure data-prism-chart='{"v":2,"type":"nope"}'></figure>`), null)
  assert.equal(r.figures, 0)
  assert.equal(r.unrendered, 0)
})

test('a chart with no drawing or table fallback remains unrendered so review cannot pass it', async () => {
  const r = await resolveSlideCharts(slide(`<figure data-prism-chart='{"v":2,"type":"nope"}'></figure>`), null)
  assert.equal(r.unrendered, 1)
})

test('the server check render formats a Portuguese chart using the client locale', async () => {
  const spec = { v: 2, type: 'bar', data: { series: [{ name: 'Receita', data: [{ label: 'A', value: 1234.5 }, { label: 'B', value: 2345.6 }] }] }, format: { numbers: { decimals: 1 } } }
  const r = await resolveSlideCharts(slide(figure(spec)), null)
  assert.match(r.html, />1\.000,0<\/text>/)
})
