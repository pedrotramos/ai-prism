// Browser rasterization of a deck chart figure for the .pptx (design-charts §R.13, CH6). Loaded on demand by extractOpsFromSlides: the first bundle does not carry it.
// The .pptx cannot carry an SVG from Node (the fallback blip is broken), so the SVG the preview shows is drawn here with the same renderer and fonts as the chat:
// the DS @font-face rules are inlined into it (an SVG drawn as an image loads no external fonts), at 2x (1.5x, then 1x, above 600 KB) over the opaque slide surface.
import type { ChartCollector, PendingChart } from './domToSlideOps.ts'

const PNG_BUDGET_B64 = 600 * 1024

/** The `@font-face` rules of a token stylesheet (their data-URL sources carry no `}`). */
export function fontFaceCss(css: string): string {
  return (css.match(/@font-face\s*\{[^}]*\}/g) || []).join('\n')
}

interface RasterCanvas { width: number; height: number; getContext(k: '2d'): unknown; toDataURL(t: string): string }
export interface RasterDeps {
  loadImage(url: string): Promise<CanvasImageSource>
  createCanvas(w: number, h: number): RasterCanvas
  serialize(svg: SVGSVGElement): string
}
const browserDeps = (): RasterDeps => ({
  loadImage: (url) =>
    new Promise((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error('chart svg did not load'))
      img.src = url
    }),
  createCanvas: (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h }) as unknown as RasterCanvas,
  serialize: (svg) => new XMLSerializer().serializeToString(svg),
})

/** A PNG data URL of `svg` at `box` (stage px) x scale, over `background`, with `fontCss` inlined. Redraws at 1.5x when the 2x PNG is over 600 KB. */
export async function rasterizeChartSvg(
  svg: SVGSVGElement,
  box: { w: number; h: number },
  o: { fontCss: string; scale?: number; background: string; deps?: Partial<RasterDeps> },
): Promise<string> {
  const deps = { ...browserDeps(), ...o.deps }
  const clone = svg.cloneNode(true) as SVGSVGElement
  clone.setAttribute('width', String(box.w))
  clone.setAttribute('height', String(box.h))
  if (!clone.getAttribute?.('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  if (o.fontCss) {
    const style = clone.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'style')
    style.textContent = o.fontCss
    clone.insertBefore(style, clone.firstChild)
  }
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(deps.serialize(clone))
  await deps.loadImage(url) // warm-up: the first load decodes the inlined fonts, the drawn one finds them ready
  const img = await deps.loadImage(url)
  const draw = (scale: number): string => {
    const c = deps.createCanvas(Math.round(box.w * scale), Math.round(box.h * scale))
    const ctx = c.getContext('2d') as CanvasRenderingContext2D
    ctx.fillStyle = o.background
    ctx.fillRect(0, 0, c.width, c.height)
    ctx.drawImage(img, 0, 0, c.width, c.height)
    return c.toDataURL('image/png')
  }
  if (o.scale != null) return draw(o.scale)
  let png = draw(2)
  for (const scale of [1.5, 1]) if (png.length > PNG_BUDGET_B64) png = draw(scale) // smooth gradients (a sankey) stay big at 1.5x: 1x is the floor
  return png
}

/** Rasterizes every pending chart (one at a time: canvases are big). A chart that fails keeps the SVG image and is logged as `chart_export svg_fallback`. */
export async function settleChartOps(pending: PendingChart[], o: { fontCss: string; rasterize?: typeof rasterizeChartSvg }): Promise<void> {
  const raster = o.rasterize || rasterizeChartSvg
  for (const p of pending) {
    try {
      p.op.dataUrl = await raster(p.svg, p.box, { fontCss: o.fontCss, background: p.background })
      console.info('chart_export', { target: 'pptx', mode: 'png' })
    } catch (e) {
      p.op.dataUrl = p.fallback()
      console.warn('chart_export', { target: 'pptx', mode: 'svg_fallback', error: String((e as Error)?.message || e).slice(0, 120) })
    }
  }
}


/** The collector extractSlideOps calls for each chart figure: one image op (PNG later) per figure that holds its drawing; `fallback` is today's SVG image. */
export function makeChartCollector(pending: PendingChart[], fallback: (svg: SVGSVGElement, w: number, h: number) => string): ChartCollector {
  return (figure, box, opacity, backdrop, ops) => {
    const svg = figure.hasAttribute('data-prism-chart') ? ([...figure.children].find((c) => c.hasAttribute('data-prism-chart-svg')) as SVGSVGElement | undefined) : undefined
    if (!svg) return false
    const sb = box(svg)
    const op: PendingChart['op'] = { type: 'image', ...sb, dataUrl: '', fit: 'contain', ...(opacity < 0.999 ? { transparency: Math.round((1 - opacity) * 100) } : {}) }
    ops.push(op)
    pending.push({ op, svg, box: { w: sb.w, h: sb.h }, background: '#' + backdrop, fallback: () => fallback(svg, sb.w, sb.h) })
    return true
  }
}
