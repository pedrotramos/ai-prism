// The chart placeholder of a deck slide on SAVE (design-charts §R.5 / R.8 CH5, called by sanitizeHtmlDeck): every `data-prism-chart` figure is validated through
// the one chart pipeline (resolveChartBlock, the same as a chat fence) and rewritten to its canonical form. The model's type and format are kept as written; a part
// that cannot be drawn is removed; a spec that cannot be drawn at all becomes a `<table>` of its data (a figure with nothing to show is removed). What a renderer
// injected into the figure is taken out: the stored slide carries the attribute and nothing else. Pure; never throws on model markup.
import { findChartFigures, withChartAttr, withTruncatedAttr, withoutChartSvg, CHART_ATTR } from '../shared/deckChartPlaceholders.ts'
import { fatalTableHtml } from '../shared/chartTable.ts'
import { resolveChartBlock } from './chartBlock.ts'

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
