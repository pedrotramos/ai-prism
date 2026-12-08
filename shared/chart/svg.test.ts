// renderChartSvg (ECharts SSR, no DOM) and sanitizeChartSvg (the allowlist). The SVG is self-contained: it feeds decks, thumbnails and the .pptx image.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderChartSvg, sanitizeChartSvg } from './svg.ts'
import { DEFAULT_CHART_STRINGS } from './describe.ts'
import { DEFAULT_CHART_THEME } from './theme.ts'
import type { CompileContext } from './compileECharts.ts'
import { FIXTURES, RENDERABLE_TYPES, XSS_SPEC, HOSTILE } from './testFixtures.ts'

const CTX: CompileContext = { theme: DEFAULT_CHART_THEME, width: 540, height: 420, locale: 'en', mode: 'static', reducedMotion: true, strings: DEFAULT_CHART_STRINGS }

test('every non-map type renders a self-contained SVG: right size, no var(), no script, no external reference', () => {
  for (const t of RENDERABLE_TYPES) {
    const svg = renderChartSvg(FIXTURES[t], CTX)
    assert.match(svg, /^<svg[^>]*width="540"[^>]*height="420"/, t)
    assert.ok(svg.includes('</svg>'), t)
    assert.ok(!svg.includes('var('), `${t}: var(`)
    assert.ok(!/<script|<foreignObject|\son\w+=|javascript:/i.test(svg), `${t}: active content`)
    assert.ok(!/(?:xlink:)?href="(?!#|data:image\/(?:png|jpeg|webp);base64,)/.test(svg), `${t}: external href`)
    assert.ok(svg.length < 200_000, `${t}: ${svg.length} bytes`)
  }
})

test('the SVG carries the drawn marks and the theme colours', () => {
  const svg = renderChartSvg(FIXTURES.bar, CTX)
  assert.ok(svg.includes(DEFAULT_CHART_THEME.series[0]!.toLowerCase()) || svg.includes(DEFAULT_CHART_THEME.series[0]!))
  assert.match(svg, /North America/)
})

test('the XSS fixture renders inert: markup is text, never an element', () => {
  const svg = renderChartSvg(XSS_SPEC, { ...CTX, mode: 'static' })
  assert.ok(!svg.includes(HOSTILE), 'raw hostile markup')
  assert.ok(!/<img|<script|<b>/i.test(svg))
  assert.match(svg, /&lt;img/)
})

test('sanitizeChartSvg keeps drawing elements and drops everything active', () => {
  const dirty =
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" onload="x()"><script>alert(1)</script><style>@import url(http://evil)</style>' +
    '<foreignObject><div>hi</div></foreignObject><a href="javascript:alert(1)"><rect x="0" y="0" width="5" height="5" fill="#abcdef" onclick="x()"/></a>' +
    '<image href="http://evil/x.png" width="1" height="1"/><image href="data:image/png;base64,AAAA" width="1" height="1"/>' +
    '<use xlink:href="http://evil#a"/><use href="#ok"/><text x="1" y="2" style="fill:#000;background:url(http://evil)">a &lt;b&gt;</text>' +
    '<path d="M0 0L5 5" stroke="url(#g)" fill="none"/></svg>'
  const out = sanitizeChartSvg(dirty)
  for (const bad of ['<script', 'alert(1)', 'onload', 'onclick', 'foreignObject', '<style', 'evil', 'javascript:']) assert.ok(!out.includes(bad), `${bad} in ${out}`)
  for (const keep of ['<rect', 'fill="#abcdef"', '<path', 'stroke="url(#g)"', 'href="#ok"', 'href="data:image/png;base64,AAAA"', '&lt;b&gt;']) assert.ok(out.includes(keep), `${keep} missing in ${out}`)
  assert.match(out, /^<svg /)
  assert.ok(out.endsWith('</svg>'))
})

test('sanitizeChartSvg returns an empty string for anything that is not an svg', () => {
  assert.equal(sanitizeChartSvg('<div>x</div>'), '')
  assert.equal(sanitizeChartSvg(''), '')
  assert.equal(sanitizeChartSvg(undefined as unknown as string), '')
})

test('paint-order survives the allowlist: a label with a halo (stroke painted first) is not drawn with the stroke over its glyphs', () => {
  const out = sanitizeChartSvg('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text x="1" y="5" fill="#111111" stroke="#ffffff" stroke-width="3" paint-order="stroke">Ops</text></svg>')
  assert.match(out, /paint-order="stroke"/)
  const sankey = renderChartSvg(FIXTURES.sankey, CTX)
  assert.match(sankey, /paint-order="stroke"/, 'the real sankey labels carry their halo order')
})
