// The chart placeholder of a deck slide on SAVE (design-charts §R.5 / R.8 CH5, called by sanitizeHtmlDeck): every `data-prism-chart` figure is validated through
// the one chart pipeline (resolveChartBlock, the same as a chat fence) and rewritten to its canonical form. The model's type and format are kept as written; a part
// that cannot be drawn is removed; a spec that cannot be drawn at all becomes a `<table>` of its data (a figure with nothing to show is removed). What a renderer
// injected into the figure is taken out: the stored slide carries the attribute and nothing else. Pure; never throws on model markup.
import { findChartFigures, withChartAttr, withTruncatedAttr, withoutChartSvg, CHART_ATTR, ROWS_HIDDEN_ATTR, type CapStats } from '../shared/deckChartPlaceholders.ts'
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

type Figure = ReturnType<typeof findChartFigures>[number]
/** One figure, parsed and validated once: what replaces it (`html`: its canonical markup, a table, or '' = nothing), what kind that is, and the validated spec of a map. */
interface Canon {
  kind: 'figure' | 'table' | 'none'
  html: string
  map: boolean
  spec?: Rec
}
const NONE: Canon = { kind: 'none', html: '', map: false }

/** The attribute's JSON, parsed (once per figure: a caller that already has it passes it on). */
function parseSpec(f: Figure, stats?: CapStats): Rec | null {
  try {
    if (stats) stats.parses++
    const parsed: unknown = f.spec ? JSON.parse(f.spec) : null
    return isRec(parsed) ? parsed : null
  } catch {
    return null
  }
}

function canonicalFigure(html: string, f: Figure, stats?: CapStats, preParsed?: Rec | null): Canon {
  const parsed = preParsed === undefined ? parseSpec(f, stats) : preParsed
  if (!parsed) return NONE
  // a v2 spec is {type, data, format}; anything else is read as the old fence shape (a v1 chartType with series)
  const raw: Rec = isRec(parsed.data) && typeof parsed.type === 'string' ? { type: 'chart', spec: parsed } : { type: 'chart', ...parsed }
  let res: ReturnType<typeof resolveChartBlock> = null
  try {
    if (stats) stats.validations++
    res = resolveChartBlock(raw, new Map(), (series) => series, { sigs: false })
  } catch {
    res = null
  }
  if (!res) return NONE
  const spec = res.block.spec as Rec | undefined
  if (!spec) return NONE
  const truncated = typeof res.block.truncated === 'number' ? res.block.truncated : 0
  if (res.block.fatal === true) {
    const format = isRec(spec.format) ? spec.format : null
    const table = fatalTableHtml(spec.data, typeof format?.title === 'string' ? format.title : undefined) ?? ''
    return table ? { kind: 'table', html: table, map: false } : NONE
  }
  // the cut is visible: the stamp is the server's own count, set only from this validation (a model-written one is replaced); the stored spec is already cut,
  // so a later save finds nothing to cut and keeps the stamp it has
  const open = withTruncatedAttr(withChartAttr(html.slice(f.start, f.openEnd), spec), truncated || undefined)
  return { kind: 'figure', html: open + withoutChartSvg(html.slice(f.openEnd, f.closeStart)) + html.slice(f.closeStart, f.end), map: typeof spec.type === 'string' && isMapType(spec.type), spec }
}

/** `html` with every chart placeholder canonicalized. The same string when it has none; idempotent. */
export function canonicalizeDeckCharts(html: string, stats?: CapStats): string {
  if (typeof html !== 'string' || !html.includes(CHART_ATTR)) return html
  const out: string[] = []
  let cursor = 0
  for (const f of findChartFigures(html, stats)) {
    out.push(html.slice(cursor, f.start), canonicalFigure(html, f, stats).html)
    cursor = f.end
  }
  out.push(html.slice(cursor))
  return out.join('')
}

/** A map as its data table (the first rows fatalTableSeries keeps), stamped with how many rows it hides: the paint adds the localized note (shared/deckChartPlaceholders.ts). */
function budgetTableHtml(data: unknown, formatTitle: unknown): string {
  const rows = isRec(data) && Array.isArray(data.geo) ? data.geo.length : 0
  const table = fatalTableHtml(data, typeof formatTitle === 'string' ? formatTitle : undefined)
  if (!table) return ''
  const hidden = rows - (fatalTableSeries(data)?.[0]?.data.length ?? 0)
  return hidden > 0 ? table.replace('<table data-prism-chart-table ', `<table data-prism-chart-table ${ROWS_HIDDEN_ATTR}="${hidden}" `) : table
}

/**
 * A slide held to `base` characters of its own content, plus the deck's room for MAPS (`budget`, what is left of the deck's allowance), in ONE pass in document order
 * (design-c6-slide-cap.md). Each chart figure is parsed and validated at most once. A map takes the room first come, first served (`extra` is what it took); one the room
 * cannot hold is not dropped: it becomes its data table with the count of hidden rows, built from the spec already validated, and counts as ordinary content. When the
 * content reaches `base` the walk stops and nothing after it is parsed. A cut falls in text between figures, never inside one; a figure that does not fit is dropped whole.
 */
export function capDeckSlide(html: string, base: number, budget: number, stats?: CapStats): { html: string; extra: number } {
  if (typeof html !== 'string' || !html.includes(CHART_ATTR)) return { html: html.length > base ? html.slice(0, base) : html, extra: 0 }
  const out: string[] = []
  let content = 0
  let mapUsed = 0
  let cursor = 0
  let stopped = false
  for (const f of findChartFigures(html, stats)) {
    const gap = html.slice(cursor, f.start)
    if (content + gap.length > base) {
      out.push(gap.slice(0, base - content))
      stopped = true
      break
    }
    out.push(gap)
    content += gap.length
    cursor = f.end
    // the deck's room is spent: a map skips validation and goes straight to its table (the raw spec is only read for its rows)
    let c: Canon
    const raw = budget - mapUsed <= 0 ? parseSpec(f, stats) : undefined
    if (raw && typeof raw.type === 'string' && isMapType(raw.type)) {
      const t = budgetTableHtml(raw.data, isRec(raw.format) ? raw.format.title : undefined)
      c = t ? { kind: 'table', html: t, map: false } : NONE
    } else {
      c = canonicalFigure(html, f, stats, raw)
      if (c.map && mapUsed + c.html.length > budget) {
        const t = budgetTableHtml(c.spec?.data, isRec(c.spec?.format) ? (c.spec.format as Rec).title : undefined)
        c = t ? { kind: 'table', html: t, map: false } : NONE
      }
    }
    if (c.map) mapUsed += c.html.length
    else {
      if (content + c.html.length > base) {
        stopped = true
        break
      }
      content += c.html.length
    }
    out.push(c.html)
  }
  if (!stopped) {
    const tail = html.slice(cursor)
    out.push(content + tail.length > base ? tail.slice(0, base - content) : tail)
  }
  return { html: out.join(''), extra: mapUsed }
}
