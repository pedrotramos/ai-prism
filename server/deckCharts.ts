// The chart placeholder of a deck slide on SAVE (design-charts §R.5 / R.8 CH5, called by sanitizeHtmlDeck): every `data-prism-chart` figure is validated through
// the one chart pipeline (resolveChartBlock, the same as a chat fence) and rewritten to its canonical form. The model's type and format are kept as written; a part
// that cannot be drawn is removed; a spec that cannot be drawn at all becomes a `<table>` of its data (a figure with nothing to show is removed). What a renderer
// injected into the figure is taken out: the stored slide carries the attribute and nothing else. Pure; never throws on model markup.
import { findChartFigures, withChartAttr, withTruncatedAttr, withoutChartSvg, CHART_ATTR, ROWS_HIDDEN_ATTR } from '../shared/deckChartPlaceholders.ts'
import { fatalTableHtml, fatalTableSeries } from '../shared/chartTable.ts'
import { resolveChartBlock } from './chartBlock.ts'
import { isMapType } from '../shared/chart/support.ts'

/**
 * The room a deck's map figures get beyond the 60,000-char slide cap, across the whole deck. A whole-Brazil municipality map is ~137 KB of spec (~148 KB on the wire: JSON escapes
 * the attribute quotes). 1.5M chars is ten of them: with it the worst studio body (4 x 6 MiB attachments + a 9 MiB note + 40 full slides = 45.4 MB) is still inside the 46 MiB
 * studioMedia class (server/middleware/security.test.ts pins it).
 */
export const MAX_MAP_EXTRA_DECK_CHARS = 1_500_000

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v)

/** What replaces one figure: its canonical markup, a table, or nothing. */
function canonicalFigure(html: string, f: ReturnType<typeof findChartFigures>[number]): string {
  let parsed: unknown
  try {
    parsed = f.spec ? JSON.parse(f.spec) : null
  } catch {
    return ''
  }
  if (!isRec(parsed)) return ''
  // a v2 spec is {type, data, format}; anything else is read as the old fence shape (a v1 chartType with series)
  const raw: Rec = isRec(parsed.data) && typeof parsed.type === 'string' ? { type: 'chart', spec: parsed } : { type: 'chart', ...parsed }
  let res: ReturnType<typeof resolveChartBlock> = null
  try {
    res = resolveChartBlock(raw, new Map(), (series) => series)
  } catch {
    res = null
  }
  if (!res) return ''
  const spec = res.block.spec as Rec | undefined
  if (!spec) return ''
  const truncated = typeof res.block.truncated === 'number' ? res.block.truncated : 0
  if (res.block.fatal === true) {
    const format = isRec(spec.format) ? spec.format : null
    return fatalTableHtml(spec.data, typeof format?.title === 'string' ? format.title : undefined) ?? ''
  }
  // the cut is visible: the stamp is the server's own count, set only from this validation (a model-written one is replaced); the stored spec is already cut,
  // so a later save finds nothing to cut and keeps the stamp it has
  const open = withTruncatedAttr(withChartAttr(html.slice(f.start, f.openEnd), spec), truncated || undefined)
  return open + withoutChartSvg(html.slice(f.openEnd, f.closeStart)) + html.slice(f.closeStart, f.end)
}

/** `html` with every chart placeholder canonicalized. The same string when it has none; idempotent. */
export function canonicalizeDeckCharts(html: string): string {
  if (typeof html !== 'string' || !html.includes(CHART_ATTR)) return html
  let out = ''
  let cursor = 0
  for (const f of findChartFigures(html)) {
    out += html.slice(cursor, f.start) + canonicalFigure(html, f)
    cursor = f.end
  }
  return out + html.slice(cursor)
}

const mapType = (spec: string | null): boolean => {
  try {
    const t = (JSON.parse(spec ?? 'null') as Rec | null)?.type
    return typeof t === 'string' && isMapType(t)
  } catch {
    return false
  }
}

/** A map as its data table (the first rows fatalTableSeries keeps), stamped with how many rows it hides: the paint adds the localized note (shared/deckChartPlaceholders.ts). */
function budgetTableHtml(spec: string | null): string {
  try {
    const parsed = JSON.parse(spec ?? 'null') as Rec
    const data = parsed.data as Rec
    const total = Array.isArray(data?.geo) ? data.geo.length : 0
    const title = isRec(parsed.format) && typeof parsed.format.title === 'string' ? parsed.format.title : undefined
    const table = fatalTableHtml(data, title)
    if (!table) return ''
    const shown = (fatalTableSeries(data)?.[0]?.data.length ?? 0)
    const hidden = total - shown
    return hidden > 0 ? table.replace('<table data-prism-chart-table ', `<table data-prism-chart-table ${ROWS_HIDDEN_ATTR}="${hidden}" `) : table
  } catch {
    return ''
  }
}

/**
 * A slide held to `base` characters, plus the room its MAP figures need (at most `budget`, the deck's remaining allowance). A map the room cannot hold is not dropped: it becomes
 * its data table with the count of hidden rows (largest first, until the rest fits). A cut never lands inside a figure: one the cap would split is dropped whole, with everything
 * after it, so no half attribute reaches the sanitizer. `extra` is what the slide used of the budget.
 */
export function capSlideHtml(html: string, base: number, budget: number): { html: string; extra: number } {
  if (html.length <= base) return { html, extra: 0 }
  let h = html
  for (;;) {
    const maps = findChartFigures(h).filter((f) => mapType(f.spec))
    const mapChars = maps.reduce((n, f) => n + (f.end - f.start), 0)
    if (h.length <= base + Math.min(mapChars, budget) || mapChars <= budget) break
    const big = maps.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a))
    h = h.slice(0, big.start) + budgetTableHtml(big.spec) + h.slice(big.end)
  }
  if (h.length <= base) return { html: h, extra: 0 }
  const figures = findChartFigures(h)
  const mapChars = figures.reduce((n, f) => (mapType(f.spec) ? n + (f.end - f.start) : n), 0)
  const room = Math.max(0, Math.min(mapChars, budget))
  if (h.length <= base + room) return { html: h, extra: h.length - base }
  let cut = base + room
  const inside = figures.find((f) => f.start < cut && cut < f.end)
  if (inside) cut = inside.start
  return { html: h.slice(0, cut), extra: Math.max(0, Math.min(cut - base, room)) }
}
