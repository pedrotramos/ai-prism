// Server- and deck-side rendering: `renderChartSvg` draws a spec with ECharts' zero-dependency SVG renderer (no DOM), then `sanitizeChartSvg` keeps
// only an allowlist of drawing elements and attributes, so the string is safe to inject into a slide, a thumbnail or an <img> and carries no
// external reference. It is self-contained (resolved colours, no var()): the deck export rasterizes exactly this (design-charts.md §R.13, D40).
import { echarts } from './setupAll.ts'
import { compileECharts, type CompileContext } from './compileECharts.ts'
import type { ChartSpec } from '../chartSpec.ts'

const ELEMENTS = new Set(['svg', 'g', 'defs', 'clippath', 'lineargradient', 'radialgradient', 'stop', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'image', 'use', 'title', 'desc', 'pattern', 'mask'])
// element names kept in camelCase on output
// elements whose CONTENT is dropped with them (an unknown element elsewhere only loses its own tag, its drawing children stay)
const DROP_CONTENT = new Set(['script', 'style', 'foreignobject', 'iframe', 'object', 'embed', 'animate', 'animatetransform', 'animatemotion', 'set', 'handler', 'listener'])
const CANON: Record<string, string> = { clippath: 'clipPath', lineargradient: 'linearGradient', radialgradient: 'radialGradient' }
const ATTRS = new Set([
  'xmlns', 'xmlns:xlink', 'version', 'width', 'height', 'viewbox', 'preserveaspectratio', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'transform', 'id', 'class',
  'fill', 'fill-opacity', 'fill-rule', 'paint-order', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset', 'opacity',
  'font-family', 'font-size', 'font-weight', 'font-style', 'text-anchor', 'dominant-baseline', 'dx', 'dy', 'letter-spacing', 'text-decoration', 'clip-path', 'mask', 'offset', 'stop-color', 'stop-opacity',
  'gradientunits', 'gradienttransform', 'patternunits', 'patterntransform', 'clippathunits', 'href', 'xlink:href', 'style', 'role', 'aria-label', 'aria-hidden', 'visibility', 'display', 'vector-effect', 'xml:space',
])
const ATTR_CANON: Record<string, string> = { viewbox: 'viewBox', preserveaspectratio: 'preserveAspectRatio', gradientunits: 'gradientUnits', gradienttransform: 'gradientTransform', patternunits: 'patternUnits', patterntransform: 'patternTransform', clippathunits: 'clipPathUnits' }
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/=]+$/i

// a value may only reference something inside the document: url(#id) is fine, any other url() is not
const safeValue = (name: string, v: string): string | null => {
  const t = v.replace(/[\u0000-\u001f]/g, '').trim()
  if (/javascript:|vbscript:|expression\(|@import|<|&#x?[0-9a-f]+;?/i.test(t.replace(/&(amp|lt|gt|quot|apos);/g, ''))) return null
  if (name === 'href' || name === 'xlink:href') return t.startsWith('#') || SAFE_DATA_IMAGE.test(t) ? t : null
  if (/url\(/i.test(t) && !/^[^()]*(?:url\(\s*['"]?#[\w-]+['"]?\s*\)[^()]*)+$/i.test(t)) return null
  return t
}

const TAG = /<(\/?)([a-zA-Z][\w:.-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g
const ATTR = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

/** Keeps only drawing elements and presentation attributes; everything else (script, style, foreignObject, event handlers, external refs) is dropped. */
export function sanitizeChartSvg(svg: string): string {
  if (typeof svg !== 'string') return ''
  const start = svg.search(/<svg[\s>]/i)
  if (start < 0) return ''
  const src = svg.slice(start)
  let out = ''
  let last = 0
  const skipDepth: string[] = [] // inside a dropped element with content: its text and children go too
  let m: RegExpExecArray | null
  TAG.lastIndex = 0
  while ((m = TAG.exec(src))) {
    const text = src.slice(last, m.index)
    last = TAG.lastIndex
    if (!skipDepth.length && text) out += text.replace(/<[^>]*>?/g, '')
    const closing = m[1] === '/'
    const name = (m[2] as string).toLowerCase()
    const selfClose = m[4] === '/'
    if (skipDepth.length) {
      if (closing && name === skipDepth[skipDepth.length - 1]) skipDepth.pop()
      else if (!closing && !selfClose && name === skipDepth[skipDepth.length - 1]) skipDepth.push(name)
      continue
    }
    if (!ELEMENTS.has(name)) {
      if (DROP_CONTENT.has(name) && !closing && !selfClose) skipDepth.push(name)
      continue
    }
    const canon = CANON[name] ?? name
    if (closing) {
      out += `</${canon}>`
      continue
    }
    let attrs = ''
    ATTR.lastIndex = 0
    let a: RegExpExecArray | null
    while ((a = ATTR.exec(m[3] as string))) {
      const an = (a[1] as string).toLowerCase()
      if (!ATTRS.has(an) || an.startsWith('on')) continue
      const raw = a[2] ?? a[3] ?? a[4] ?? ''
      const v = safeValue(an, raw)
      if (v === null) continue
      attrs += ` ${ATTR_CANON[an] ?? an}="${v.replace(/"/g, '&quot;')}"`
    }
    out += `<${canon}${attrs}${selfClose ? '/' : ''}>`
  }
  if (!skipDepth.length) out += src.slice(last).replace(/<[^>]*>?/g, '')
  const end = out.lastIndexOf('</svg>')
  return /^<svg[\s>]/.test(out) && end >= 0 ? out.slice(0, end + 6) : ''
}

/** A spec as a self-contained, sanitized SVG string, drawn with ECharts' SSR renderer: static (no tooltip, no animation, no zoom). */
export function renderChartSvg(spec: ChartSpec, ctx: CompileContext): string {
  const option = compileECharts(spec, { ...ctx, mode: 'static', reducedMotion: true })
  const chart = echarts.init(null, null, { renderer: 'svg', ssr: true, width: ctx.width, height: ctx.height })
  try {
    chart.setOption(option as Parameters<typeof chart.setOption>[0])
    return sanitizeChartSvg(chart.renderToSVGString())
  } finally {
    chart.dispose()
  }
}
