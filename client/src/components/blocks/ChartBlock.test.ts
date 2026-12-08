// The chart block shell, rendered on the server (renderToString) from a bundle made with esbuild: the lazy ECharts surface is not part of the
// first paint, so these tests pin the shell: the frame, the title, the text alternative, the toolbar, and the table that stands in for anything
// that cannot be drawn. The component is a .tsx that Node cannot import, so the test bundles it with React and react-dom/server (one React).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const HERE = path.dirname(fileURLToPath(import.meta.url))
let dir: string | undefined
// any: a test-only dynamic import of the bundled component and React helpers
let mod: any

before(async () => {
  const out = await build({
    stdin: {
      contents: "export { default as ChartBlock } from './ChartBlock.tsx'\nexport { createElement } from 'react'\nexport { renderToString } from 'react-dom/server'\nexport { I18nProvider } from '../../lib/i18n.tsx'\n",
      resolveDir: HERE,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    jsx: 'automatic',
    splitting: false,
    loader: { '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl' },
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  })
  dir = mkdtempSync(path.join(tmpdir(), 'chartblock-test-'))
  const file = path.join(dir, 'chartblock.mjs')
  writeFileSync(file, (out.outputFiles[0] as { text: string }).text)
  mod = await import(pathToFileURL(file).href)
})

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

const render = (block: unknown) => mod.renderToString(mod.createElement(mod.I18nProvider, { uiLang: 'en' }, mod.createElement(mod.ChartBlock, { block })))

test('a well-formed v1 bar chart renders its title, its text alternative and the toolbar', () => {
  const html = render({ type: 'chart', chartType: 'bar', title: 'Revenue', series: [{ name: 'Q1', data: [{ label: 'a', value: 1 }] }] })
  assert.match(html, /Revenue/)
  assert.match(html, /role="img"[^>]*aria-label="Bar chart: Revenue/)
  assert.match(html, /data-chart-type="bar"/)
  assert.match(html, /Export as image \(PNG\)/)
  assert.match(html, /Download CSV|Export data \(CSV\)/)
})

test('a v2 block renders from its spec: the type of the spec, the title of the format', () => {
  const spec = { v: 2, type: 'waterfall', data: { series: [{ name: 'Bridge', data: [{ label: 'Start', value: 10 }, { label: 'Up', value: 5 }] }] }, format: { title: 'Revenue bridge' } }
  const html = render({ type: 'chart', v: 2, chartId: 'c:1:0', spec })
  assert.match(html, /Revenue bridge/)
  assert.match(html, /data-chart-type="waterfall"/)
  assert.match(html, /Waterfall chart/)
})

test('a series without data is a chart that cannot be drawn: the table and a quiet footnote, never a crash', () => {
  const html = render({ type: 'chart', chartType: 'bar', title: 'Malformed series', series: [{ name: 'series without data' }] })
  assert.match(html, /Malformed series/)
  assert.match(html, /could not be drawn|couldn.t be drawn|cannot be drawn/i)
})

test('a map type is drawn by the map block: the frame, the text alternative and a skeleton until the geometry arrives', () => {
  const spec = { v: 2, type: 'choropleth', data: { geo: [['SP', 1], ['RJ', 2]] }, format: { title: 'Map' } }
  const html = render({ type: 'chart', v: 2, spec })
  assert.match(html, /data-chart-type="choropleth"/)
  assert.match(html, /role="img"[^>]*aria-label="[^"]*chart: Map\./)
  assert.doesNotMatch(html, /could not be drawn/i)
  assert.deepEqual([...html.matchAll(/role="tab"[^>]*>(?:<[^>]+>)*([^<]+)/g)].map((m: RegExpMatchArray) => m[1]), ['Chart', 'Table'])
})

test('the type alternates are gone: only the chart and its table are offered', () => {
  const html = render({ type: 'chart', chartType: 'bar', title: 'R', series: [{ name: 'Q1', data: [{ label: 'a', value: 1 }, { label: 'b', value: 2 }] }] })
  const tabs = [...html.matchAll(/role="tab"[^>]*>(?:<[^>]+>)*([^<]+)/g)].map((m: RegExpMatchArray) => m[1])
  assert.deepEqual(tabs, ['Chart', 'Table'])
  assert.ok(!/>(Line|Area|Pie)</.test(html))
})

test('hostile text in a title or a label is escaped in the shell', () => {
  const hostile = '<img src=x onerror=alert(1)>'
  const html = render({ type: 'chart', chartType: 'bar', title: hostile, series: [{ name: hostile, data: [{ label: hostile, value: 1 }] }] })
  assert.ok(!html.includes('<img src=x'), html)
})

test('a map the model sent with too many rows says how many were not drawn (C6 QA r1)', () => {
  const spec = { v: 2, type: 'pointmap', data: { geo: [[-23.5, -46.6, 1, 'SP'], [-22.9, -43.2, 2, 'RJ']] }, format: { title: 'Stores' } }
  const html = render({ type: 'chart', v: 2, spec, truncated: 60 })
  assert.match(html, /data-chart-truncated[^>]*>[^<]*60/)
  assert.doesNotMatch(render({ type: 'chart', v: 2, spec }), /data-chart-truncated/)
})
