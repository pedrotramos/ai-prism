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

test('a chart with no drawing or table fallback remains unrendered so review cannot pass it', async () => {
  const r = await resolveSlideCharts(slide(`<figure data-prism-chart='{"v":2,"type":"nope"}'></figure>`), null)
  assert.equal(r.unrendered, 1)
})

test('the server check render formats a Portuguese chart using the client locale', async () => {
  const spec = { v: 2, type: 'bar', data: { series: [{ name: 'Receita', data: [{ label: 'A', value: 1234.5 }, { label: 'B', value: 2345.6 }] }] }, format: { numbers: { decimals: 1 } } }
  const r = await resolveSlideCharts(slide(figure(spec)), null)
  assert.match(r.html, />1\.000,0<\/text>/)
})

test('locale parity: the server output equals the client context (same catalogs, same chartStringsFrom, same renderer) in pt, en and es', async () => {
  const { default: cat } = await import('../../client/src/lib/locales/index.ts')
  const { chartStringsFrom } = await import('../../shared/chart/stringsFrom.ts')
  const { resolveDeckCharts } = await import('../../shared/deckChartPlaceholders.ts')
  const { renderChartSvg } = await import('../../shared/chart/svg.ts')
  const { chartThemeFromTemplate } = await import('../../shared/chart/theme.ts')
  const spec = { v: 2, type: 'bar', data: { series: [{ name: 'Receita', data: [{ label: 'A', value: 1234.5 }, { label: 'B', value: 2345.6 }] }] }, format: { title: 'T', numbers: { decimals: 1 } } }
  const outs: Record<string, string> = {}
  for (const lang of ['pt', 'en', 'es'] as const) {
    const c = (cat as Record<string, Record<string, string>>)[lang]!
    const t = (k: string, v?: Record<string, unknown>) => (c[k] ?? k).replace(/\{(\w+)\}/g, (m: string, n: string) => (v && n in v ? String(v[n]) : m))
    const client = resolveDeckCharts(slide(figure(spec)), chartThemeFromTemplate(null), { render: (s, x) => renderChartSvg(s, x), strings: chartStringsFrom(t), locale: lang, pending: () => false })
    const server = await resolveSlideCharts(slide(figure(spec)), null, { locale: lang })
    assert.equal(server.html, client, lang)
    outs[lang] = server.html
  }
  assert.match(outs.pt!, />1\.000,0<\/text>/)
  assert.match(outs.en!, />1,000\.0<\/text>/)
  assert.notEqual(outs.pt, outs.en)
})

test('an unknown locale falls back to the authored default (pt), like the server messages', async () => {
  const spec = { v: 2, type: 'bar', data: { series: [{ name: 'R', data: [{ label: 'A', value: 1234.5 }, { label: 'B', value: 2345.6 }] }] }, format: { numbers: { decimals: 1 } } }
  const r = await resolveSlideCharts(slide(figure(spec)), null, { locale: 'xx' })
  assert.match(r.html, />1\.000,0<\/text>/)
})
