// Chart placeholders of a deck slide, split from shared/deckPlaceholders.ts so the client can import the asset resolver statically (it is in the first bundle)
// and THIS module only lazily (a module that is both statically and dynamically imported stays in the entry chunk).
// ---------------------------------------------------------------------------------------------------------------------------------------------
// Chart placeholders (design-charts §R.5, CH5). The model writes `<figure class="prism-chart" data-prism-chart='{spec v2}' data-size="full|half|third">`; the
// stored slide keeps ONLY that attribute (server/deckCharts.ts canonicalizes it on save). At paint time `resolveDeckCharts` draws the spec with the TEMPLATE's
// theme and puts the SVG inside the figure, marked `data-prism-chart-svg` so the editor can take it out again (`stripResolvedDeckCharts`) and the stored HTML
// never carries a drawing. Pure and string-based like the asset resolver: no DOM, so it runs in the preview, the editor, the export frame and in Node.
// The renderer is INJECTED: the client loads ECharts lazily, so this module never imports it.
// ---------------------------------------------------------------------------------------------------------------------------------------------
import { validateChartSpec } from './chartSpecValidate.ts'
import { fatalTableHtml } from './chartTable.ts'
import type { ChartSpec } from './chartSpec.ts'
import type { ChartTheme } from './chart/theme.ts'
import type { ChartStrings } from './chart/describe.ts'
import type { CompileContext } from './chart/compileECharts.ts'
import { describeChart } from './chart/describe.ts'

/** The size of a figure on the 1280x720 slide, by its `data-size` (judgment: the design note's table). */
export const DECK_CHART_SIZES = { full: { w: 1120, h: 520 }, half: { w: 540, h: 420 }, third: { w: 350, h: 300 } } as const
type DeckChartSize = keyof typeof DECK_CHART_SIZES

export const CHART_ATTR = 'data-prism-chart'
export const CHART_SVG_ATTR = 'data-prism-chart-svg'
const CHART_TAGS = new Set(['figure', 'div'])
const RAW_TEXT = new Set(['style', 'script', 'textarea', 'title'])

interface Tok {
  name: string
  closing: boolean
  selfClose: boolean
  start: number
  end: number
  attrs: string
}

/** The tags of `html` in order. Comments and the content of raw-text elements are skipped; a quoted `>` does not end a tag. Linear. */
function scanTags(html: string): Tok[] {
  const out: Tok[] = []
  const n = html.length
  let i = 0
  while (i < n) {
    i = html.indexOf('<', i)
    if (i < 0) break
    if (html.startsWith('<!--', i)) {
      const j = html.indexOf('-->', i + 4)
      i = j < 0 ? n : j + 3
      continue
    }
    const closing = html[i + 1] === '/'
    const nameStart = i + (closing ? 2 : 1)
    const m = /^[A-Za-z][\w:-]*/.exec(html.slice(nameStart, nameStart + 64))
    if (!m) {
      i++
      continue
    }
    let j = nameStart + m[0].length
    let quote = ''
    for (; j < n; j++) {
      const c = html[j]
      if (quote) {
        if (c === quote) quote = ''
      } else if (c === '"' || c === "'") quote = c
      else if (c === '>') break
    }
    if (j >= n) break // an unterminated tag: nothing after it is a tag we can trust
    const name = m[0].toLowerCase()
    let attrs = html.slice(nameStart + m[0].length, j)
    const selfClose = attrs.endsWith('/')
    if (selfClose) attrs = attrs.slice(0, -1)
    out.push({ name, closing, selfClose, start: i, end: j + 1, attrs })
    i = j + 1
    if (!closing && !selfClose && RAW_TEXT.has(name)) {
      const k = html.toLowerCase().indexOf(`</${name}`, i)
      i = k < 0 ? n : k
    }
  }
  return out
}

const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
const ENTITY: Record<string, string> = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'", nbsp: ' ' }
const decodeEntities = (s: string): string =>
  s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,6}));/gi, (m, hx, dec, nm) => {
    if (nm) return ENTITY[String(nm).toLowerCase()] ?? m
    const cp = hx ? parseInt(hx, 16) : parseInt(dec, 10)
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m
  })

function attrValue(attrs: string, name: string): string | null {
  ATTR_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = ATTR_RE.exec(attrs))) {
    if ((m[1] as string).toLowerCase() === name) return decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')
  }
  return null
}

/** A spec as the text of a SINGLE-quoted attribute: JSON with `&` and `'` escaped (the least inflation: JSON is full of double quotes). */
export function encodeChartAttr(spec: unknown): string {
  return JSON.stringify(spec).replace(/&/g, '&amp;').replace(/'/g, '&#39;')
}

export interface ChartFigure {
  tag: string
  /** `html.slice(start, end)` is the whole element, open tag to close tag */
  start: number
  end: number
  /** the open tag, and the content between it and the close tag */
  openEnd: number
  closeStart: number
  /** the decoded attribute text (JSON, unparsed), null when the attribute has no value */
  spec: string | null
}

/** The chart placeholders of a slide, outermost only, in document order. Placeholders inside a comment or a <style> are not placeholders. */
export function findChartFigures(html: string | null | undefined): ChartFigure[] {
  if (typeof html !== 'string' || !html.includes(CHART_ATTR)) return []
  const toks = scanTags(html)
  const out: ChartFigure[] = []
  let covered = 0
  for (let t = 0; t < toks.length; t++) {
    const k = toks[t] as Tok
    if (k.closing || k.start < covered || !CHART_TAGS.has(k.name)) continue
    const spec = attrValue(k.attrs, CHART_ATTR)
    if (spec === null && !new RegExp(`(?:^|\\s)${CHART_ATTR}(?:\\s|=|$)`, 'i').test(k.attrs)) continue
    let depth = 1
    let close: Tok | null = null
    if (!k.selfClose) {
      for (let u = t + 1; u < toks.length; u++) {
        const c = toks[u] as Tok
        if (c.name !== k.name) continue
        depth += c.closing ? -1 : c.selfClose ? 0 : 1
        if (depth === 0) {
          close = c
          break
        }
      }
    }
    // an element that never closes is not trusted as a figure: it would swallow the rest of the slide
    if (!k.selfClose && !close) continue
    const end = close ? close.end : k.end
    out.push({ tag: k.name, start: k.start, end, openEnd: k.end, closeStart: close ? close.start : k.end, spec })
    covered = end
  }
  return out
}

/** The open tag of a figure with its `data-prism-chart` attribute set to the canonical single-quoted form of `spec`. */
export function withChartAttr(openTag: string, spec: unknown): string {
  const value = `${CHART_ATTR}='${encodeChartAttr(spec)}'`
  const re = new RegExp(`${CHART_ATTR}(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<>\`]+))?`, 'i')
  return re.test(openTag) ? openTag.replace(re, () => value) : openTag.replace(/\/?>$/, (e) => ` ${value}${e}`)
}

/** `inner` without the drawings a renderer put there (every `svg[data-prism-chart-svg]`, nested svg included). */
export function withoutChartSvg(inner: string): string {
  if (!inner.includes(CHART_SVG_ATTR)) return inner
  const toks = scanTags(inner)
  let out = ''
  let cursor = 0
  for (let t = 0; t < toks.length; t++) {
    const k = toks[t] as Tok
    if (k.closing || k.name !== 'svg' || k.start < cursor || attrValue(k.attrs, CHART_SVG_ATTR) === null) continue
    let depth = 1
    let end = k.end
    if (!k.selfClose) {
      end = -1
      for (let u = t + 1; u < toks.length; u++) {
        const c = toks[u] as Tok
        if (c.name !== 'svg') continue
        depth += c.closing ? -1 : c.selfClose ? 0 : 1
        if (depth === 0) {
          end = c.end
          break
        }
      }
      if (end < 0) continue
    }
    out += inner.slice(cursor, k.start)
    cursor = end
  }
  return out + inner.slice(cursor)
}

/** The stored form of a slide: every drawing a renderer injected into a chart figure is taken out, the attribute stays. */
export function stripResolvedDeckCharts(html: string | null | undefined): string {
  if (typeof html !== 'string' || !html.includes(CHART_SVG_ATTR)) return html || ''
  let out = ''
  let cursor = 0
  for (const f of findChartFigures(html)) {
    out += html.slice(cursor, f.openEnd) + withoutChartSvg(html.slice(f.openEnd, f.closeStart))
    cursor = f.closeStart
  }
  return out + html.slice(cursor)
}

export interface ResolveChartsOptions {
  /** draws a validated spec; throws or returns '' when it cannot (the figure becomes a table) */
  render: (spec: ChartSpec, ctx: CompileContext) => string
  strings: ChartStrings
  /** the slide's language: a spec's own `format.locale` wins */
  locale?: string
  /** a validated spec whose drawing is not ready yet (a map's geometry is still loading): its figure stays the stored placeholder, never a table */
  pending?: (spec: ChartSpec) => boolean
}

const sizeOf = (open: string): { w: number; h: number } => {
  const m = /data-size\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(open)
  const k = (m?.[1] ?? m?.[2] ?? m?.[3] ?? 'full').toLowerCase()
  return DECK_CHART_SIZES[(k in DECK_CHART_SIZES ? k : 'full') as DeckChartSize]
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)

/** Marks the drawing, sizes it as the figure (centered, no pointer: a click selects the figure in the editor) and labels it for a screen reader. */
function markSvg(svg: string, label: string, index: number): string {
  // ECharts numbers its instances with a process-wide counter (`zr5-c0`): the same spec would draw different bytes every time. The ids stay unique within the
  // slide (the figure's position) and the output is deterministic, so resolving twice gives the same string.
  // a renderer may bring its own role and label (the map SVG does): the figure's description replaces them, so the tag never carries two
  return svg
    .replace(/\bzr\d+-cls-\d+/g, 'zr-cls')
    .replace(/\bzr\d+-/g, `zrf${index}-`)
    .replace(/^<svg\b[^>]*>/, (open) => open.replace(/\s(?:role|aria-label)="[^"]*"/g, '').replace(/^<svg\b/, `<svg ${CHART_SVG_ATTR} role="img" aria-label="${esc(label)}" style="display:block;margin:0 auto;pointer-events:none"`))
}

/**
 * Draws every chart placeholder of `html` with `theme`. A spec that does not validate, a map the renderer cannot draw or a renderer that throws becomes a table of
 * the figure's data. Anything else in the slide, hand-drawn SVG included, is returned byte for byte. Idempotent: an earlier drawing is replaced, not doubled.
 */
export function resolveDeckCharts(html: string | null | undefined, theme: ChartTheme, opts: ResolveChartsOptions): string {
  if (typeof html !== 'string' || !html.includes(CHART_ATTR)) return html || ''
  let out = ''
  let cursor = 0
  const figures = findChartFigures(html)
  for (const [index, f] of figures.entries()) {
    const open = html.slice(f.start, f.openEnd)
    const inner = withoutChartSvg(html.slice(f.openEnd, f.closeStart))
    let parsed: unknown = null
    try {
      parsed = f.spec ? JSON.parse(f.spec) : null
    } catch {
      parsed = null
    }
    const locale = (parsed && typeof parsed === 'object' && typeof (parsed as { format?: { locale?: unknown } }).format?.locale === 'string' ? (parsed as { format: { locale: string } }).format.locale : opts.locale) || 'en'
    const v = validateChartSpec(parsed, { locale })
    let svg = ''
    if (v.spec && !v.fatal && opts.pending?.(v.spec)) {
      out += html.slice(cursor, f.start) + open + inner + html.slice(f.closeStart, f.end)
      cursor = f.end
      continue
    }
    if (v.spec && !v.fatal) {
      const { w, h } = sizeOf(open)
      try {
        svg = opts.render(v.spec, { theme, width: w, height: h, locale, mode: 'static', reducedMotion: true, strings: opts.strings })
      } catch {
        svg = ''
      }
      if (svg) svg = markSvg(svg, describeChart(v.spec, locale, opts.strings), index)
    }
    out += html.slice(cursor, f.start)
    // the drawing is the LAST child: the paths of everything else in the figure (the editor addresses nodes by child index) are the stored ones
    if (svg) out += open + inner + svg + html.slice(f.closeStart, f.end)
    else {
      const data = parsed && typeof parsed === 'object' ? (parsed as { data?: unknown }).data : null
      const title = parsed && typeof parsed === 'object' ? (parsed as { format?: { title?: unknown } }).format?.title : undefined
      out += fatalTableHtml(data, typeof title === 'string' ? title : undefined) ?? ''
    }
    cursor = f.end
  }
  return out + html.slice(cursor)
}
