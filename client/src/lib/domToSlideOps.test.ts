// CH6 (design-charts §R.13): a chart figure exports as ONE PNG image op, rasterized in the browser. The DOM is faked (node:test has none); the real canvas is
// exercised by client/e2e/deck-chart-export.spec.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractSlideOps } from './domToSlideOps.ts'
import { fontFaceCss, makeChartCollector, rasterizeChartSvg, settleChartOps } from './chartRaster.ts'
import type { PendingChart } from './domToSlideOps.ts'

type Fake = { tagName: string; attrs: Record<string, string>; children: Fake[]; rect: { left: number; top: number; width: number; height: number } }
const el = (tagName: string, rect: Fake['rect'], attrs: Record<string, string> = {}, children: Fake[] = []): Fake => ({ tagName, attrs, children, rect })
const asEl = (f: Fake) =>
  Object.assign(f, {
    getBoundingClientRect: () => f.rect,
    getAttribute: (n: string) => f.attrs[n] ?? null,
    hasAttribute: (n: string) => n in f.attrs,
    closest: () => null,
  })
const walk = (f: Fake): void => {
  asEl(f)
  f.children.forEach(walk)
}
const win = {
  getComputedStyle: () => new Proxy({}, { get: (_t, k) => (k === 'display' ? 'block' : k === 'opacity' ? '1' : k === 'backgroundColor' ? 'rgba(0, 0, 0, 0)' : k === 'objectFit' ? 'fill' : '') }),
} as unknown as Window & typeof globalThis

const slide = () => {
  const svg = el('svg', { left: 100, top: 100, width: 600, height: 300 }, { 'data-prism-chart-svg': '' })
  const fig = el('figure', { left: 100, top: 100, width: 600, height: 300 }, { 'data-prism-chart': '{}' }, [svg])
  const root = el('section', { left: 0, top: 0, width: 1280, height: 720 }, {}, [fig])
  walk(root)
  return root as unknown as Element
}

test('a chart figure becomes ONE image op, settled to a PNG by the rasterizer', async () => {
  const pending: PendingChart[] = []
  const ops = extractSlideOps(slide(), win, { onChart: makeChartCollector(pending, () => 'data:image/svg+xml;base64,FALL') })
  const imgs = ops.filter((o) => o.type === 'image')
  assert.equal(imgs.length, 1)
  assert.equal(pending.length, 1)
  assert.deepEqual([imgs[0]!.x, imgs[0]!.y, imgs[0]!.w, imgs[0]!.h], [100, 100, 600, 300])
  await settleChartOps(pending, { fontCss: '', rasterize: async () => 'data:image/png;base64,AAAA' })
  assert.equal((imgs[0] as { dataUrl: string }).dataUrl, 'data:image/png;base64,AAAA')
  assert.equal((imgs[0] as { fit?: string }).fit, 'contain')
})

test('a legacy hand-drawn svg (no chart figure) takes the unchanged svg path and registers no chart', () => {
  const svg = el('svg', { left: 0, top: 0, width: 100, height: 40 })
  const root = el('section', { left: 0, top: 0, width: 1280, height: 720 }, {}, [svg])
  walk(root)
  const pending: PendingChart[] = []
  extractSlideOps(root as unknown as Element, win, { onChart: makeChartCollector(pending, () => 'data:image/svg+xml;base64,FALL') })
  assert.equal(pending.length, 0)
})

test('a chart that fails to rasterize keeps today\'s svg image instead of an empty op', async () => {
  const pending: PendingChart[] = []
  const ops = extractSlideOps(slide(), win, { onChart: makeChartCollector(pending, () => 'data:image/svg+xml;base64,FALL') })
  pending[0]!.fallback = () => 'data:image/svg+xml;base64,FALL'
  await settleChartOps(pending, { fontCss: '', rasterize: async () => { throw new Error('tainted') } })
  assert.equal((ops.find((o) => o.type === 'image') as { dataUrl: string }).dataUrl, 'data:image/svg+xml;base64,FALL')
})

test('fontFaceCss keeps only the @font-face rules of the token style', () => {
  const css = ":root{--a:1}@font-face{font-family:'X';src:url(data:font/woff2;base64,AAA) format('woff2')}body{margin:0}@font-face{font-family:'Y';src:url(data:font/woff2;base64,BBB)}"
  const out = fontFaceCss(css)
  assert.match(out, /font-family:'X'/)
  assert.match(out, /font-family:'Y'/)
  assert.doesNotMatch(out, /--a|body/)
})

const fakeDeps = (pngBytes: (w: number) => number) => {
  const calls: { w: number; h: number; fills: string[] }[] = []
  return {
    calls,
    deps: {
      loadImage: async () => ({}) as CanvasImageSource,
      createCanvas: (w: number, h: number) => {
        const call = { w, h, fills: [] as string[] }
        calls.push(call)
        return {
          width: w,
          height: h,
          getContext: () => ({ set fillStyle(v: string) { call.fills.push(v) }, fillRect() {}, drawImage() {} }),
          toDataURL: () => 'data:image/png;base64,' + 'A'.repeat(pngBytes(w)),
        }
      },
    },
  }
}
const svgNode = { cloneNode: () => ({ setAttribute() {}, insertBefore() {}, firstChild: null, ownerDocument: { createElementNS: () => ({ setAttribute() {}, textContent: '', appendChild() {} }) } }) } as unknown as SVGSVGElement
const ser = () => '<svg/>'

test('rasterizes at 2x on an opaque background', async () => {
  const f = fakeDeps(() => 1000)
  const url = await rasterizeChartSvg(svgNode, { w: 1120, h: 520 }, { fontCss: '', background: '#fafafa', deps: { ...f.deps, serialize: ser } })
  assert.match(url, /^data:image\/png/)
  assert.deepEqual([f.calls[0]!.w, f.calls[0]!.h], [2240, 1040])
  assert.equal(f.calls[0]!.fills[0], '#fafafa')
})

test('redraws at 1.5x when the 2x PNG exceeds 600 KB', async () => {
  const f = fakeDeps((w) => (w === 2240 ? 700 * 1024 : 100 * 1024))
  await rasterizeChartSvg(svgNode, { w: 1120, h: 520 }, { fontCss: '', background: '#fff', deps: { ...f.deps, serialize: ser } })
  assert.deepEqual(f.calls.map((c) => c.w), [2240, 1680])
})

test('falls to 1x when 1.5x is still over 600 KB (a gradient-heavy sankey)', async () => {
  const f = fakeDeps((w) => (w >= 1680 ? 700 * 1024 : 100 * 1024))
  await rasterizeChartSvg(svgNode, { w: 1120, h: 520 }, { fontCss: '', background: '#fff', deps: { ...f.deps, serialize: ser } })
  assert.deepEqual(f.calls.map((c) => c.w), [2240, 1680, 1120])
})

// P1 (design-deck-generation §14, row 6b): the .pptx font class comes from the FIRST family of the stack, not from the generic fallback at its end.
// The token style writes every font as `'X',system-ui,-apple-system,sans-serif`, so a serif brand face used to be exported as Arial.
import * as domOps from './domToSlideOps.ts'
const resolve = (family: string | null | undefined, mode = 'universal'): string => (domOps as unknown as { resolveFont: (f: string | null | undefined, m: string) => string }).resolveFont(family, mode)

test('resolveFont: a serif first family with a sans generic tail stays Georgia', () => {
  assert.equal(resolve("'Georgia',system-ui,-apple-system,sans-serif"), 'Georgia')
  assert.equal(resolve("'Playfair Display',system-ui,-apple-system,sans-serif"), 'Georgia')
  assert.equal(resolve("'Source Serif Pro',system-ui,sans-serif"), 'Georgia')
})

test('resolveFont: a sans first family stays Arial', () => {
  assert.equal(resolve("'DM Sans',system-ui,-apple-system,sans-serif"), 'Arial')
  assert.equal(resolve("'Inter',system-ui,sans-serif"), 'Arial')
  assert.equal(resolve('Arial, Helvetica, sans-serif'), 'Arial')
})

test('resolveFont: an unknown first family uses the generic of the stack', () => {
  assert.equal(resolve("'Acme Display', serif"), 'Georgia')
  assert.equal(resolve("'Acme Display', system-ui, sans-serif"), 'Arial')
  assert.equal(resolve("'Acme Code', ui-monospace, monospace"), 'Courier New')
})

test('resolveFont: mono first family and empty input', () => {
  assert.equal(resolve("'JetBrains Mono',system-ui,sans-serif"), 'Courier New')
  assert.equal(resolve(''), 'Arial')
  assert.equal(resolve(null), 'Arial')
})

test('resolveFont: brand mode still returns the first concrete family', () => {
  assert.equal(resolve("'DM Sans',system-ui,sans-serif", 'brand'), 'DM Sans')
})
