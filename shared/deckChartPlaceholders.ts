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
import { describeChart, fill } from './chart/describe.ts'

/** The size of a figure on the 1280x720 slide, by its `data-size` (judgment: the design note's table). */
export const DECK_CHART_SIZES = { full: { w: 1120, h: 520 }, half: { w: 540, h: 420 }, third: { w: 350, h: 300 } } as const
type DeckChartSize = keyof typeof DECK_CHART_SIZES

export const CHART_ATTR = 'data-prism-chart'
export const CHART_SVG_ATTR = 'data-prism-chart-svg'
/** The server's count of rows a map lost to its row cap (stamped on save, read at paint): the drawing says so. */
export const TRUNCATED_ATTR = 'data-prism-truncated'
export const CHART_NOTE_ATTR = 'data-prism-chart-note'
/** A map past the deck's room for maps is stored as its data table, stamped with the rows it hides; the note under it is added at paint and taken out on save. */
export const ROWS_HIDDEN_ATTR = 'data-prism-rows-hidden'
export const FALLBACK_NOTE_ATTR = 'data-prism-fallback-note'
const FALLBACK_NOTE_RE = new RegExp(`<p ${FALLBACK_NOTE_ATTR}[^>]*>[^<]*</p>`, 'g')
const MAX_TRUNCATED = 1_000_000
const CHART_TAGS = new Set(['figure', 'div'])
const RAW_TEXT = new Set(['style', 'script', 'textarea', 'title'])

/** Counted work of the slide cap (design-c6-slide-cap.md): tests assert these, never wall time. Passed in; there are no module globals. */
export interface CapStats {
  parses: number
  validations: number
  figureScans: number
  tokenVisits: number
}
export const newCapStats = (): CapStats => ({ parses: 0, validations: 0, figureScans: 0, tokenVisits: 0 })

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
  let lower: string | null = null // lowercased once, the first time a raw-text element needs it (not once per <style>)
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
      const k = (lower ??= html.toLowerCase()).indexOf(`</${name}`, i)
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
export function findChartFigures(html: string | null | undefined, stats?: CapStats): ChartFigure[] {
  if (typeof html !== 'string' || !html.includes(CHART_ATTR)) return []
  const toks = scanTags(html)
  if (stats) {
    stats.figureScans++
    stats.tokenVisits += toks.length
  }
  // every open tag's close in ONE pass, a stack per tag name: an open tag that never closes costs nothing more (it is simply never popped)
  const closeOf = new Map<number, number>()
  const stacks = new Map<string, number[]>()
  for (let t = 0; t < toks.length; t++) {
    const k = toks[t] as Tok
    if (k.selfClose) continue
    let stack = stacks.get(k.name)
    if (!stack) stacks.set(k.name, (stack = []))
    if (!k.closing) stack.push(t)
    else {
      const open = stack.pop()
      if (open !== undefined) closeOf.set(open, t)
    }
  }
  const out: ChartFigure[] = []
  let covered = 0
  const hasAttr = new RegExp(`(?:^|\\s)${CHART_ATTR}(?:\\s|=|$)`, 'i')
  for (let t = 0; t < toks.length; t++) {
    const k = toks[t] as Tok
    if (stats) stats.tokenVisits++
    if (k.closing || k.start < covered || !CHART_TAGS.has(k.name)) continue
    const spec = attrValue(k.attrs, CHART_ATTR)
    if (spec === null && !hasAttr.test(k.attrs)) continue
    const closeAt = k.selfClose ? undefined : closeOf.get(t)
    // an element that never closes is not trusted as a figure: it would swallow the rest of the slide
    if (!k.selfClose && closeAt === undefined) continue
    const close = closeAt === undefined ? null : (toks[closeAt] as Tok)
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

const asCount = (v: string | null): number => (v !== null && /^\d{1,7}$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= MAX_TRUNCATED ? Number(v) : 0)

/** The rows-not-drawn count stamped on a figure's open tag (0: none, or not a positive whole number). */
export const truncatedOf = (openTag: string): number => asCount(attrValue(openTag.replace(/^<\s*\w+/, ''), TRUNCATED_ATTR))

/** The open tag with its stamp set to the recorded count plus `added` (nothing recorded and nothing added: no stamp; a malformed stamp is dropped). */
export function withTruncatedAttr(openTag: string, added?: number): string {
  const total = truncatedOf(openTag) + (added && added > 0 ? Math.floor(added) : 0)
  const re = new RegExp(`\\s${TRUNCATED_ATTR}(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<>\`]+))?`, 'i')
  const bare = openTag.replace(re, '')
  return total ? bare.replace(/\/?>$/, (e) => ` ${TRUNCATED_ATTR}="${Math.min(total, MAX_TRUNCATED)}"${e}`) : bare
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
  if (typeof html === 'string' && html.includes(FALLBACK_NOTE_ATTR)) html = html.replace(FALLBACK_NOTE_RE, '')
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

/** The smallest side a figure box can be set to by `data-h` / `data-w`: below it a chart has no room for its own axes and labels. */
export const DECK_CHART_MIN_SIDE = 160

/** A whole number written as plain digits (no sign, no unit, no exponent, no decimals, no whitespace, 1 to 5 digits); anything else is no override. */
const boxSide = (open: string, name: 'data-h' | 'data-w'): number | null => {
  const m = new RegExp(`(?:^|[\\s"'/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(open)
  // the raw value as written: no trim, so a value with any whitespace around its digits is no override
  const v = m?.[1] ?? m?.[2] ?? m?.[3] ?? ''
  return /^[0-9]{1,5}$/.test(v) ? Number(v) : null
}

/**
 * The box a chart figure is drawn at: its `data-size` base (full 1120x520, half 540x420, third 350x300), with an optional integer `data-h` / `data-w` that makes it smaller,
 * clamped to [DECK_CHART_MIN_SIDE, the base]. A value that is not a plain whole number is ignored. The ONE sizing function: the studio preview, the editor, the server
 * check render and the `.pptx` export all draw through it, so they always draw the same SVG size (F13).
 */
export function chartBoxOf(open: string): { w: number; h: number } {
  const m = /data-size\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(open)
  const k = (m?.[1] ?? m?.[2] ?? m?.[3] ?? 'full').toLowerCase()
  const base = DECK_CHART_SIZES[(k in DECK_CHART_SIZES ? k : 'full') as DeckChartSize]
  const clamp = (v: number | null, max: number) => (v === null ? max : Math.min(max, Math.max(DECK_CHART_MIN_SIDE, v)))
  return { w: clamp(boxSide(open, 'data-w'), base.w), h: clamp(boxSide(open, 'data-h'), base.h) }
}

const sizeOf = chartBoxOf

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)

const NOTE_H = 18

/** The drawing with a strip of `NOTE_H` under it and `text` in it (the figure's box stays the same: the chart is drawn that much shorter). Left as is when the svg has no size to extend. */
function withNote(svg: string, text: string, color: string, font: string): string {
  const open = /^<svg\b[^>]*>/.exec(svg)?.[0]
  if (!open) return svg
  const vb = /\sviewBox="([\d.\s-]+)"/.exec(open)?.[1]?.trim().split(/\s+/).map(Number)
  const w = /\swidth="([\d.]+)"/.exec(open)?.[1]
  const h = /\sheight="([\d.]+)"/.exec(open)?.[1]
  if (!h || !w) return svg
  const [nw, nh] = [Number(w), Number(h) + NOTE_H]
  let grown = open.replace(/\sheight="[\d.]+"/, ` height="${nh}"`)
  // the viewBox grows by the strip in ITS units, so the drawing keeps its scale
  let y = nh - 5
  let x = 8
  if (vb && vb.length === 4 && vb.every(Number.isFinite)) {
    const strip = (NOTE_H * (vb[3] as number)) / Number(h)
    grown = grown.replace(/\sviewBox="[^"]*"/, ` viewBox="${vb[0]} ${vb[1]} ${vb[2]} ${Math.round(((vb[3] as number) + strip) * 100) / 100}"`)
    y = Math.round(((vb[1] as number) + (vb[3] as number) + strip - (5 * strip) / NOTE_H) * 100) / 100
    x = Math.round(((vb[0] as number) + (8 * (vb[2] as number)) / nw) * 100) / 100
  }
  const size = vb && vb.length === 4 ? Math.round((11 * (vb[3] as number)) / Number(h) * 100) / 100 : 11
  const label = `<text ${CHART_NOTE_ATTR} x="${x}" y="${y}" font-size="${size}" fill="${esc(color)}" font-family="${esc(font)}">${esc(text)}</text>`
  return svg.replace(open, grown).replace(/<\/svg>\s*$/, `${label}</svg>`)
}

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
  if (typeof html !== 'string') return ''
  return withBudgetNotes(html.includes(CHART_ATTR) ? resolveFigures(html, theme, opts) : html, opts.strings)
}

/** The note after every budget table (`data-prism-rows-hidden`): the localized text, with how many rows the table shows and how many it hides. Idempotent: an earlier note is replaced. */
function withBudgetNotes(html: string, strings: ChartStrings): string {
  if (!html.includes(ROWS_HIDDEN_ATTR) && !html.includes(FALLBACK_NOTE_ATTR)) return html
  const src = html.replace(FALLBACK_NOTE_RE, '')
  if (!src.includes(ROWS_HIDDEN_ATTR) || !strings.mapBudget) return src
  const toks = scanTags(src)
  let out = ''
  let cursor = 0
  for (let t = 0; t < toks.length; t++) {
    const k = toks[t] as Tok
    if (k.closing || k.name !== 'table' || k.start < cursor) continue
    const hidden = asCount(attrValue(k.attrs, ROWS_HIDDEN_ATTR))
    if (!hidden) continue
    let depth = 1
    let close: Tok | null = null
    for (let u = t + 1; u < toks.length && !close; u++) {
      const c = toks[u] as Tok
      if (c.name !== 'table') continue
      depth += c.closing ? -1 : c.selfClose ? 0 : 1
      if (depth === 0) close = c
    }
    if (!close) continue
    const body = src.slice(k.end, close.start)
    const kept = (body.slice(Math.max(0, body.toLowerCase().indexOf('<tbody'))).match(/<tr[\s>]/gi) || []).length
    const note = `<p ${FALLBACK_NOTE_ATTR} style="margin:8px 0 0;font-size:14px;opacity:.75">${esc(fill(strings.mapBudget, { kept, dropped: hidden }))}</p>`
    out += src.slice(cursor, close.end) + note
    cursor = close.end
  }
  return out + src.slice(cursor)
}

function resolveFigures(html: string, theme: ChartTheme, opts: ResolveChartsOptions): string {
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
      // a figure whose rows were cut says so in a strip under the drawing (the stamp is the server's count; anything but a positive whole number is no note)
      const cut = truncatedOf(open)
      const note = cut && opts.strings.truncated ? fill(opts.strings.truncated, { dropped: cut }) : ''
      try {
        svg = opts.render(v.spec, { theme, width: w, height: note ? h - NOTE_H : h, locale, mode: 'static', reducedMotion: true, strings: opts.strings })
      } catch {
        svg = ''
      }
      if (svg) svg = markSvg(svg, describeChart(v.spec, locale, opts.strings), index)
      if (svg && note) svg = withNote(svg, note, theme.textMuted, theme.fontFamily)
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
