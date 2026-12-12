// resolveDeckCharts (design-charts §R.5 / R.8 CH5): the `data-prism-chart` placeholder of a deck slide becomes the chart drawn with the TEMPLATE's theme.
// Pure: the renderer is injected (the client loads ECharts lazily), so these run the real one in Node. The stored HTML never carries the drawing.
//   node --test shared/deckChartPlaceholders.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveDeckCharts, findChartFigures, stripResolvedDeckCharts, DECK_CHART_SIZES, encodeChartAttr } from './deckChartPlaceholders.ts'
import { renderChartSvg } from './chart/svg.ts'
import { chartThemeFromTemplate, DEFAULT_CHART_THEME } from './chart/theme.ts'
import { DEFAULT_CHART_STRINGS } from './chart/describe.ts'
import type { ChartSpec } from './chartSpec.ts'

const SPEC: ChartSpec = { v: 2, type: 'bar', data: { series: [{ name: 'Receita', data: [{ label: 'Norte', value: 10 }, { label: 'Sul', value: 30 }] }] }, format: { title: 'Sul lidera' } }
const figure = (spec: unknown, attrs = 'class="prism-chart" data-size="half"') => `<figure ${attrs} data-prism-chart='${encodeChartAttr(spec)}'></figure>`
const slide = (inner: string) => `<section class="slide"><h2>Título</h2>${inner}</section>`
const render = (spec: ChartSpec, ctx: Parameters<typeof renderChartSvg>[1]) => renderChartSvg(spec, ctx)
const opts = { render, strings: DEFAULT_CHART_STRINGS, locale: 'pt' }

// two unrelated design systems: nothing below knows either
const DS_A = { primaryColor: '#0b6e4f', secondaryColor: '#f0a202', accentColor: '#d1495b', backgroundColor: '#fdfaf3', bodyFont: 'Alpha Sans', palette: [{ varName: '--chart-1', value: '#0b6e4f' }, { varName: '--chart-2', value: '#f0a202' }, { varName: '--text', value: '#1b1b1b' }] }
const DS_B = { primaryColor: '#7b2cbf', secondaryColor: '#00b4d8', accentColor: '#ff6b35', backgroundColor: '#10121a', bodyFont: 'Beta Serif', palette: [{ varName: '--series-1', value: '#7b2cbf' }, { varName: '--series-2', value: '#00b4d8' }] }

test('the placeholder resolves to an SVG of the requested size, and the attribute stays', () => {
  const out = resolveDeckCharts(slide(figure(SPEC)), DEFAULT_CHART_THEME, opts)
  assert.match(out, /<svg[^>]*data-prism-chart-svg/)
  assert.match(out, /width="540"[^>]*height="420"|height="420"[^>]*width="540"/, 'half = 540x420')
  assert.match(out, /data-prism-chart='/, 'the canonical attribute is kept')
  assert.ok(!out.includes('var('), 'a resolved drawing never carries var()')
})

test('sizes: full, half and third on the 1280x720 slide', () => {
  assert.deepEqual(DECK_CHART_SIZES, { full: { w: 1120, h: 520 }, half: { w: 540, h: 420 }, third: { w: 350, h: 300 } })
  for (const [k, s] of Object.entries(DECK_CHART_SIZES)) {
    const out = resolveDeckCharts(slide(figure(SPEC, `class="prism-chart" data-size="${k}"`)), DEFAULT_CHART_THEME, opts)
    assert.match(out, new RegExp(`width="${s.w}"`), k)
  }
  assert.match(resolveDeckCharts(slide(figure(SPEC, 'class="prism-chart"')), DEFAULT_CHART_THEME, opts), /width="1120"/, 'no size = full')
})

test('resolving is idempotent and stripping returns the stored form', () => {
  const stored = slide(figure(SPEC))
  const once = resolveDeckCharts(stored, DEFAULT_CHART_THEME, opts)
  assert.equal(resolveDeckCharts(once, DEFAULT_CHART_THEME, opts), once, 'a second pass changes nothing (one svg, not two)')
  assert.equal((once.match(/data-prism-chart-svg/g) || []).length, 1)
  assert.equal(stripResolvedDeckCharts(once), stored)
})

test('the theme comes from the template: two unrelated design systems give different colours, neither is the app default', () => {
  const a = chartThemeFromTemplate(DS_A)
  const b = chartThemeFromTemplate(DS_B)
  assert.deepEqual(a.series.slice(0, 2), ['#0b6e4f', '#f0a202'])
  assert.deepEqual(b.series.slice(0, 2), ['#7b2cbf', '#00b4d8'])
  assert.equal(a.surface, '#fdfaf3')
  assert.equal(b.surface, '#10121a')
  assert.notEqual(a.text, b.text, 'the ink contrasts with each surface (a dark DS gets a light ink)')
  assert.match(a.fontFamily, /Alpha Sans/)
  assert.match(b.fontFamily, /Beta Serif/)
  const svgA = resolveDeckCharts(slide(figure(SPEC)), a, opts)
  const svgB = resolveDeckCharts(slide(figure(SPEC)), b, opts)
  assert.ok(svgA.toLowerCase().includes('#0b6e4f') && !svgA.toLowerCase().includes('#7b2cbf'))
  assert.ok(svgB.toLowerCase().includes('#7b2cbf') && !svgB.toLowerCase().includes('#0b6e4f'))
  assert.ok(!svgA.includes('var(') && !svgB.includes('var('))
  assert.deepEqual(chartThemeFromTemplate(null), DEFAULT_CHART_THEME)
  assert.deepEqual(chartThemeFromTemplate({}).series.length >= 8, true, 'a bare template still gets a full palette')
})

test('a template colour that vanishes on its own background is not a series colour', () => {
  const t = chartThemeFromTemplate({ primaryColor: '#fefefe', backgroundColor: '#ffffff', secondaryColor: '#123456' })
  assert.ok(!t.series.includes('#fefefe'))
  assert.equal(t.series[0], '#123456')
})

test('a spec that cannot render becomes a table, never a blank figure', () => {
  const bad = { v: 2, type: 'nope', data: { series: [{ name: 'S', data: [{ label: 'A', value: 1 }] }] } }
  const out = resolveDeckCharts(slide(figure(bad)), DEFAULT_CHART_THEME, opts)
  assert.match(out, /<table/)
  assert.ok(!/<svg/.test(out))
  const boom = resolveDeckCharts(slide(figure(SPEC)), DEFAULT_CHART_THEME, { ...opts, render: () => { throw new Error('x') } })
  assert.match(boom, /<table/, 'a renderer that throws also falls back to the table')
})

test('hand-drawn SVG slides and slides without a placeholder are returned byte for byte', () => {
  const old = '<section class="slide"><svg viewBox="0 0 10 10"><rect width="5" height="5" fill="var(--primary)"/></svg><p>x</p></section>'
  assert.equal(resolveDeckCharts(old, DEFAULT_CHART_THEME, opts), old)
  assert.equal(resolveDeckCharts('', DEFAULT_CHART_THEME, opts), '')
  assert.equal(resolveDeckCharts(null, DEFAULT_CHART_THEME, opts), '')
})

test('findChartFigures: finds placeholders in either quote style and entity form, skips <style> and comments, outermost only', () => {
  const a = `<figure data-prism-chart="${encodeChartAttr(SPEC).replace(/'/g, '&#39;').replace(/"/g, '&quot;')}"></figure>`
  const b = figure(SPEC)
  const decoy = `<style>.x::after{content:"<figure data-prism-chart='{}'>"}</style><!-- <figure data-prism-chart='{}'></figure> -->`
  const found = findChartFigures(slide(a + decoy + b))
  assert.equal(found.length, 2)
  assert.deepEqual(found.map((f) => f.spec && JSON.parse(f.spec).type), ['bar', 'bar'])
  assert.equal(findChartFigures(`<div data-prism-chart='{"a":1}'><figure data-prism-chart='{"b":1}'></figure></div>`).length, 1)
})

test('the injected markup is inert: a hostile label stays text', () => {
  const evil = { ...SPEC, data: { series: [{ name: '<img src=x onerror=alert(1)>', data: [{ label: '</svg><script>alert(1)</script>', value: 3 }] }] } } as ChartSpec
  const out = resolveDeckCharts(slide(figure(evil)), DEFAULT_CHART_THEME, opts)
  assert.ok(!/<script|<img|onerror=/i.test(out.replace(/data-prism-chart='[^']*'/, '')))
})

test('state colours stay legible on the template\'s own surface: a dark design system does not get the light-app green', () => {
  const dark = chartThemeFromTemplate({ backgroundColor: '#14213d' })
  const light = chartThemeFromTemplate({ backgroundColor: '#ffffff' })
  const cr = (a: string, b: string) => {
    const lum = (h: string) => {
      const [r, g, bl] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!
    }
    const [x, y] = [lum(a), lum(b)]
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
  }
  for (const th of [dark, light]) for (const k of ['positive', 'negative'] as const) assert.ok(cr(th[k], th.surface) >= 3, `${k} on ${th.surface}`)
  assert.equal(light.positive, DEFAULT_CHART_THEME.positive, 'a light template keeps the app default')
})

// C6 (maps in decks): the geometry of a map loads after the first paint. A figure whose drawing is not ready yet (`pending`) stays the placeholder it is
// stored as: never a table (that would be baked into the slide by the editor), never a stale drawing.
test('a pending figure stays the stored placeholder: no drawing, no table', () => {
  const stored = slide(figure(SPEC))
  const out = resolveDeckCharts(stored, DEFAULT_CHART_THEME, { ...opts, pending: () => true })
  assert.equal(out, stored)
  assert.ok(!/<table|<svg/.test(out))
  const drawn = resolveDeckCharts(stored, DEFAULT_CHART_THEME, opts)
  assert.equal(resolveDeckCharts(drawn, DEFAULT_CHART_THEME, { ...opts, pending: () => true }), stored, 'a stale drawing is taken out while the figure is pending')
})

test('pending is asked per validated spec: only the figures it names wait', () => {
  const html = slide(figure(SPEC) + figure({ ...SPEC, type: 'line' }))
  const out = resolveDeckCharts(html, DEFAULT_CHART_THEME, { ...opts, pending: (s) => s.type === 'line' })
  assert.equal((out.match(/data-prism-chart-svg/g) || []).length, 1)
})

test('a drawing that brings its own role and label does not double them', () => {
  const out = resolveDeckCharts(slide(figure(SPEC)), DEFAULT_CHART_THEME, { ...opts, render: () => '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="x" width="10" height="10"></svg>' })
  const open = /<svg[^>]*>/.exec(out)![0]
  assert.equal((open.match(/\brole=/g) || []).length, 1)
  assert.equal((open.match(/\baria-label=/g) || []).length, 1)
  assert.match(open, /aria-label="Receita|aria-label="[^"]*Sul lidera/, 'the description is the figure\'s own, not the renderer\'s')
})

// C6 QA r1: the drawing of a figure whose rows were cut says so (a note INSIDE the svg: the figure's children stay what the editor addresses by index).
test('a truncated figure draws the localized note inside its svg; one that was not cut draws none', () => {
  const stored = slide(figure(SPEC, 'class="prism-chart" data-size="half" data-prism-truncated="60"'))
  const note = (locale: string, truncated: string) => resolveDeckCharts(stored, DEFAULT_CHART_THEME, { ...opts, locale, strings: { ...DEFAULT_CHART_STRINGS, truncated } })
  assert.match(note('pt', 'Linhas além do limite sem desenhar: {dropped}.'), /<text[^>]*data-prism-chart-note[^>]*>Linhas além do limite sem desenhar: 60\.<\/text>/)
  assert.match(note('en', 'Rows beyond the limit not drawn: {dropped}.'), /Rows beyond the limit not drawn: 60\./)
  assert.ok(!resolveDeckCharts(slide(figure(SPEC)), DEFAULT_CHART_THEME, opts).includes('data-prism-chart-note'))
  const out = note('pt', 'x {dropped}')
  assert.equal((out.match(/<\/svg>/g) || []).length, 1)
  assert.equal(stripResolvedDeckCharts(out), stored, 'stripping the drawing takes the note with it')
})

test('a malformed stamp draws no note', () => {
  for (const bad of ['abc', '-3', '0', '1e9']) {
    const out = resolveDeckCharts(slide(figure(SPEC, `class="prism-chart" data-prism-truncated="${bad}"`)), DEFAULT_CHART_THEME, { ...opts, strings: { ...DEFAULT_CHART_STRINGS, truncated: 'x {dropped}' } })
    assert.ok(!out.includes('data-prism-chart-note'), bad)
  }
})

// D83 follow-up: a map that does not fit the deck's room for maps is stored as its data table, stamped with how many rows it hides. The localized note is added at paint
// time (the stored slide carries no language) and taken out again on save, like the drawing.
const budgetTable = (hidden: string) => `<table data-prism-chart-table data-prism-rows-hidden="${hidden}"><tbody><tr><td>SP</td><td>1</td></tr><tr><td>RJ</td><td>2</td></tr></tbody></table>`
const withNote = (locale: string, mapBudget: string, html: string) => resolveDeckCharts(html, DEFAULT_CHART_THEME, { ...opts, locale, strings: { ...DEFAULT_CHART_STRINGS, mapBudget } })

test('a budget table gets the note after it, even when the slide has no chart figure; resolving twice does not double it', () => {
  const stored = slide(budgetTable('5510'))
  const once = withNote('pt', 'Sem espaço para este mapa: {kept} linhas em tabela, {dropped} não exibidas.', stored)
  assert.match(once, /<\/table><p data-prism-fallback-note[^>]*>Sem espaço para este mapa: 2 linhas em tabela, 5510 não exibidas\.<\/p>/)
  assert.equal(withNote('pt', 'Sem espaço para este mapa: {kept} linhas em tabela, {dropped} não exibidas.', once), once)
  assert.match(withNote('en', 'No room for this map: {kept} rows as a table, {dropped} not shown.', stored), /No room for this map: 2 rows as a table, 5510 not shown\./)
  assert.equal(stripResolvedDeckCharts(once), stored, 'saving takes the note out')
})

test('a malformed hidden count draws no note; an ordinary table is untouched', () => {
  for (const bad of ['abc', '0', '-1', '']) assert.ok(!withNote('en', 'x {dropped}', slide(budgetTable(bad))).includes('data-prism-fallback-note'), bad)
  const plain = slide('<table><tbody><tr><td>a</td></tr></tbody></table>')
  assert.equal(withNote('en', 'x {dropped}', plain), plain)
})
