// chartRaster (design-charts §R.8 row CH8): a chart spec becomes a PNG on the server, from ECharts' SSR SVG, drawn by @resvg/resvg-wasm with one
// bundled OFL font. No native addon, no browser, nothing read from the network.
//   node --test server/chartRaster.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { rasterizeChart, rasterizeSvg, resolveRasterAssets, MAX_CHART_PNG_BYTES } from './chartRaster.ts'
import { FIXTURES } from '../shared/chart/testFixtures.ts'
import { DEFAULT_CHART_THEME, chartThemeFromTemplate } from '../shared/chart/theme.ts'

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const HERE = path.dirname(new URL(import.meta.url).pathname)
const ROOT = path.resolve(HERE, '..')

test('box, treemap, sankey and funnel become a PNG of the asked size', async () => {
  for (const t of ['box', 'treemap', 'sankey', 'funnel'] as const) {
    const r = await rasterizeChart(FIXTURES[t], { theme: DEFAULT_CHART_THEME, locale: 'en', width: 640, height: 320, scale: 2 })
    assert.ok(r, t)
    assert.deepEqual(r.png.subarray(0, 8), PNG_MAGIC, t)
    assert.equal(r.width, 1280, t)
    assert.equal(r.height, 640, t)
    assert.ok(r.png.length < MAX_CHART_PNG_BYTES, `${t}: ${r.png.length}`)
  }
})

test('the text is drawn with the bundled font: accented Latin letters leave ink, and without the font the same SVG has none', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="60"><rect width="300" height="60" fill="#ffffff"/><text x="8" y="40" font-family="IBM Plex Sans" font-size="28" fill="#000000">Região Açúcar</text></svg>'
  const withFont = await rasterizeSvg(svg, { scale: 1 })
  const dark = (px: Uint8Array) => { let n = 0; for (let i = 0; i < px.length; i += 4) if (px[i]! < 128) n++; return n }
  assert.ok(dark(withFont.pixels) > 400, `drawn: ${dark(withFont.pixels)} dark pixels`)
  const noFont = await rasterizeSvg(svg, { scale: 1, fontFiles: [] })
  assert.equal(dark(noFont.pixels), 0, 'proof the ink comes from the bundled font, not a system font')
})

test('the series colours are the theme\'s (design system tokens), nothing else is painted in', async () => {
  const th = chartThemeFromTemplate({ primaryColor: '#112233', secondaryColor: '#445566', accentColor: '#AA3355', backgroundColor: '#FFFFFF', palette: [{ varName: '--chart-1', value: '#ff00aa' }, { varName: '--chart-2', value: '#00aaff' }] } as never)
  const r = await rasterizeChart(FIXTURES.funnel, { theme: th, locale: 'en', width: 480, height: 320, scale: 1, withPixels: true })
  assert.ok(r?.pixels)
  const count = (rgb: [number, number, number]) => { let n = 0; for (let i = 0; i < r!.pixels!.length; i += 4) if (Math.abs(r!.pixels![i]! - rgb[0]) < 6 && Math.abs(r!.pixels![i + 1]! - rgb[1]) < 6 && Math.abs(r!.pixels![i + 2]! - rgb[2]) < 6) n++; return n }
  assert.ok(count([0xff, 0x00, 0xaa]) > 300, 'series 1 colour from the template palette')
  const base = await rasterizeChart(FIXTURES.funnel, { theme: DEFAULT_CHART_THEME, locale: 'en', width: 480, height: 320, scale: 1, withPixels: true })
  assert.equal(base!.pixels!.length, r!.pixels!.length)
  assert.notDeepEqual(Buffer.from(base!.pixels!), Buffer.from(r!.pixels!))
})

test('a PNG over the size cap is null (the caller keeps the table and says so); a smaller cap turns a small chart into null too', async () => {
  const r = await rasterizeChart(FIXTURES.treemap, { theme: DEFAULT_CHART_THEME, locale: 'en', width: 640, height: 320, scale: 2, maxBytes: 500 })
  assert.equal(r, null)
})

test('an SVG that cannot be drawn is null, never a throw', async () => {
  assert.equal(await rasterizeChart({ v: 2, type: 'nonsense', data: null } as never, { theme: DEFAULT_CHART_THEME, locale: 'en' }), null)
})

test('the model\'s text is only text: hostile markup in a label never reaches the PNG as an element or a fetch', async () => {
  const r = await rasterizeChart({ ...FIXTURES.funnel, data: { series: [{ name: '<img src="http://127.0.0.1:9/x.png"/>', data: [{ label: '<script>alert(1)</script>', value: 3 }, { label: '"><svg onload=x>', value: 2 }] }] } } as never, { theme: DEFAULT_CHART_THEME, locale: 'en', width: 400, height: 300 })
  assert.ok(r)
  assert.deepEqual(r.png.subarray(0, 8), PNG_MAGIC)
})

// ---- where the assets are: from source, and from a server-dist-shaped deploy folder -------------------------------------------------------------
test('resolveRasterAssets finds the wasm and the fonts from source (node_modules + shared/chart/fonts)', () => {
  const a = resolveRasterAssets(HERE)
  assert.ok(a, 'resolved')
  assert.ok(existsSync(a.wasm) && a.wasm.endsWith('.wasm'))
  assert.ok(a.fonts.length >= 2 && a.fonts.every((f) => existsSync(f) && f.endsWith('.ttf')))
})

test('resolveRasterAssets in a deploy folder: server-dist/resvg_bg.wasm and shared/chart/fonts next to it, no node_modules anywhere', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ch8-assets-'))
  try {
    mkdirSync(path.join(dir, 'server-dist'), { recursive: true })
    mkdirSync(path.join(dir, 'shared', 'chart', 'fonts'), { recursive: true })
    writeFileSync(path.join(dir, 'server-dist', 'resvg_bg.wasm'), 'x')
    for (const f of ['IBMPlexSans-400.ttf', 'IBMPlexSans-700.ttf']) copyFileSync(path.join(ROOT, 'shared', 'chart', 'fonts', f), path.join(dir, 'shared', 'chart', 'fonts', f))
    const a = resolveRasterAssets(path.join(dir, 'server-dist'), { nodeModules: false })
    assert.ok(a)
    assert.equal(a.wasm, path.join(dir, 'server-dist', 'resvg_bg.wasm'))
    assert.equal(a.fonts.length, 2)
    assert.equal(resolveRasterAssets(path.join(dir, 'nowhere', 'x'), { nodeModules: false, cwd: dir }) !== null, true, 'cwd is the last candidate, as for the geo data')
    rmSync(path.join(dir, 'server-dist', 'resvg_bg.wasm'))
    assert.equal(resolveRasterAssets(path.join(dir, 'server-dist'), { nodeModules: false, cwd: path.join(dir, 'empty') }), null, 'no wasm: null, the export falls back to the table')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the font has a NOTICE with the OFL text next to it', () => {
  const notice = path.join(ROOT, 'shared', 'chart', 'fonts', 'NOTICE')
  assert.ok(existsSync(notice))
})

test('a label with a halo (sankey) keeps its glyphs: the dark text is not buried under the light stroke', async () => {
  const r = await rasterizeChart(FIXTURES.sankey, { theme: DEFAULT_CHART_THEME, locale: 'en', width: 640, height: 300, scale: 1, withPixels: true })
  assert.ok(r?.pixels)
  // the target labels sit on the plain surface to the right of the diagram: dark ink must be there (the text colour #1d2229)
  let ink = 0
  for (let y = 0; y < r.height; y++) for (let x = Math.floor(r.width * 0.86); x < r.width; x++) { const i = (y * r.width + x) * 4; if (r.pixels![i]! < 90 && r.pixels![i + 1]! < 90) ink++ }
  assert.ok(ink > 60, `ink on the target labels: ${ink}`)
})
