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

// ---- F13: a chart takes its size from its figure box (`data-h` / `data-w`, clamped to [160, the data-size base]) ----------------------------------------
import { resolveDeckCharts, chartBoxOf, DECK_CHART_SIZES } from '../../shared/deckChartPlaceholders.ts'
import { renderChartSvg } from '../../shared/chart/svg.ts'
import { chartThemeFromTemplate } from '../../shared/chart/theme.ts'
import { DEFAULT_CHART_STRINGS } from '../../shared/chart/describe.ts'

const boxed = (attrs: string) => `<figure class="prism-chart" ${attrs} data-prism-chart='${encodeChartAttr(BAR)}'></figure>`
const svgBox = (html: string): { w: number; h: number } => {
  const open = /<svg\b[^>]*data-prism-chart-svg[^>]*>/.exec(html)?.[0] ?? ''
  return { w: Number(/\swidth="([\d.]+)"/.exec(open)?.[1]), h: Number(/\sheight="([\d.]+)"/.exec(open)?.[1]) }
}

test('F13 chartBoxOf: data-h / data-w are honoured, clamped to [160, base], and garbage is ignored', () => {
  const half = DECK_CHART_SIZES.half
  assert.deepEqual(chartBoxOf('<figure data-size="half">'), half, 'no override: the data-size base')
  assert.deepEqual(chartBoxOf('<figure>'), DECK_CHART_SIZES.full, 'no data-size: full')
  assert.deepEqual(chartBoxOf('<figure data-size="half" data-h="260">'), { w: half.w, h: 260 })
  assert.deepEqual(chartBoxOf('<figure data-size="half" data-w=\'300\' data-h=260>'), { w: 300, h: 260 })
  assert.deepEqual(chartBoxOf('<figure data-size="half" data-h="100" data-w="50">'), { w: 160, h: 160 }, 'below the floor: 160')
  assert.deepEqual(chartBoxOf('<figure data-size="half" data-h="9999" data-w="9999">'), half, 'above the base: the base')
  assert.deepEqual(chartBoxOf('<figure data-size="third" data-h="9999">'), DECK_CHART_SIZES.third, 'the base is the data-size one')
  for (const bad of ['abc', '12.5', '-300', '', '1e3', '0x20', '260px', ' ', 'NaN', '99999999999']) {
    assert.deepEqual(chartBoxOf(`<figure data-size="half" data-h="${bad}" data-w="${bad}">`), half, `garbage ${JSON.stringify(bad)} is ignored`)
  }
  assert.deepEqual(chartBoxOf('<figure data-size="half" data-prism-h="200">'), half, 'a lookalike attribute is not data-h')
})

test('F13 the drawing is made at the figure box, and the preview, the check render and the export draw the same SVG size', async () => {
  const html = `<section>${boxed('data-size="half" data-h="260" data-w="400"')}${boxed('data-size="half"')}</section>`
  const check = await resolveSlideCharts(html, null)
  const client = resolveDeckCharts(html, chartThemeFromTemplate(null), { render: (s, c) => renderChartSvg(s, c), strings: DEFAULT_CHART_STRINGS, locale: 'pt' })
  const sizes = (h: string) => [...h.matchAll(/<svg\b[^>]*data-prism-chart-svg[^>]*>/g)].map((m) => ({ w: Number(/\swidth="([\d.]+)"/.exec(m[0])?.[1]), h: Number(/\sheight="([\d.]+)"/.exec(m[0])?.[1]) }))
  assert.deepEqual(sizes(check.html), [{ w: 400, h: 260 }, DECK_CHART_SIZES.half])
  assert.deepEqual(sizes(client), sizes(check.html), 'the shared sizeOf: the same box in both paths')
  assert.deepEqual(svgBox(check.html), { w: 400, h: 260 })
})

test('F13 a cut-rows note keeps the chart inside the box (the strip is carved out of data-h)', async () => {
  const r = await resolveSlideCharts(`<section><figure class="prism-chart" data-size="half" data-h="260" data-prism-truncated="3" data-prism-chart='${encodeChartAttr(BAR)}'></figure></section>`, null)
  assert.equal(svgBox(r.html).h, 260)
})
