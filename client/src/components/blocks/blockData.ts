// Pure data rules behind the inline artifact blocks. Kept free of React so
// node --test can pin them (blockData.test.js).
import { CHART_KINDS, contrastRatio, heatColor, readableOn } from '../../../../shared/chartValue.js'
import type { ChartKind } from '../../../../shared/chartValue.js'
import type { ChartSpec } from '../../../../shared/chartSpec.js'
import { upgradeChartBlock } from '../../../../shared/chartSpecUpgrade.js'
import { validateChartSpec } from '../../../../shared/chartSpecValidate.js'

// One point of any chart kind: value charts read label/value, scatter x/y.
export interface ChartPoint {
  label: string
  value?: number | null
  x?: number
  y?: number
}

export interface ChartSeries {
  name?: string
  data: ChartPoint[]
}

// A chart block as it arrives from the server, read loosely: older rows can
// miss any field.
export interface ChartBlockData {
  type?: string
  chartType?: ChartKind | string
  v?: number
  chartId?: string
  spec?: unknown
  /** map rows the row cap cut (server/chartBlock.ts): the shell says so */
  truncated?: number
  title?: string
  caption?: string | null
  series?: ChartSeries[]
  xLabel?: string
  yLabel?: string
  rowLabel?: string
  colLabel?: string
  valueLabel?: string
}

export interface TableBlockData {
  type?: 'table'
  title?: string | null
  columns?: string[]
  rows?: (string | null)[][]
}

type Read = (name: string) => string | null | undefined

const TEASER_MAX = 140

function cleanInline(s: string): string {
  return s
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1') // images → alt text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // links → text
    .replace(/`([^`]*)`/g, '$1') // inline code
    .replace(/(\*\*|__)(.+?)\1/g, '$2') // bold
    .replace(/(\*|_)(.+?)\1/g, '$2') // italics
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '') // list marker
    .replace(/^\s*>\s?/, '') // blockquote
}

/**
 * A one-line teaser for a document card: the first prose paragraph, with
 * headings, tables, fenced code and rules skipped and inline marks removed,
 * so the card never shows raw markdown syntax ("| Region | Q2 |…").
 */
export function documentTeaser(markdown: unknown, max = TEASER_MAX): string {
  const lines = String(markdown || '').split('\n')
  const para: string[] = []
  let inFence = false
  for (const raw of lines) {
    const line = raw.trim()
    if (/^(```|~~~)/.test(line)) {
      inFence = !inFence
      if (para.length) break
      continue
    }
    if (inFence) continue
    const skip =
      !line ||
      /^#{1,6}\s/.test(line) ||
      /^\|/.test(line) ||
      /^(-{3,}|\*{3,}|_{3,})$/.test(line) ||
      /^:?-{2,}:?(\s*\|\s*:?-{2,}:?)*\|?$/.test(line)
    if (skip) {
      if (para.length) break
      continue
    }
    para.push(cleanInline(line))
  }
  const text = para.join(' ').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  const cut = text.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return (space > 0 ? cut.slice(0, space) : cut).trimEnd() + '…'
}

/**
 * @deprecated Not used by the UI any more (the type alternates are gone, design-charts.md §R.5). Kept as the oracle of the old fit rules that
 * shared/chartSpecValidate.test.ts compares `compatibleTypes` against.
 */
/** A view of a chart block: one of its kinds, or the rows as a table. */
export type ChartView = ChartKind | 'table'

// A pie keeps one series, so it only reads right for one series of
// non-negative shares, at least two and few enough to tell apart.
const PIE_MAX_SLICES = 8

/**
 * The views the chart type switch offers (Q15-A): only kinds the block's own
 * data already fits, in a fixed order, plus "table". Nothing is re-queried and
 * no kind outside the sanitized set is ever offered. The block's own kind is
 * always among them, so what the model drew can always be shown again. A
 * pivot or heatmap is one matrix, so the pivot is its table and no extra
 * "table" view is added.
 */
export function chartViews(block: ChartBlockData | null | undefined): ChartView[] {
  const kind = String(block?.chartType || 'bar')
  const series = block?.series || []
  const first = series[0]?.data || []
  const own: string = (CHART_KINDS as readonly string[]).includes(kind) ? kind : 'bar'

  if (own === 'pivot' || own === 'heatmap') return ['heatmap', 'pivot']
  if (own === 'scatter') return ['scatter', 'table']

  const fits = new Set<string>([own])
  if (own === 'histogram') {
    fits.add('bar')
  } else {
    const values = first.map((p) => p.value)
    fits.add('bar')
    if (first.length >= 2) {
      fits.add('line')
      fits.add('area')
    }
    const slices = first.length
    const shares = values.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    if (series.length === 1 && shares && slices >= 2 && slices <= PIE_MAX_SLICES && values.some((v) => (v as number) > 0)) fits.add('pie')
  }
  const order: ChartKind[] = ['bar', 'line', 'area', 'pie', 'histogram']
  return [...order.filter((k) => fits.has(k)), 'table']
}

export type ChartViewId = 'chart' | 'table' | 'pivot'

/**
 * The views a chart block offers: the chart and its table, nothing else. The type alternates are gone (design-charts.md §R.5): a format written for
 * one type does not carry over to another, so changing the type is a request to the model. A matrix (heatmap or pivot) reads its table as the pivot.
 */
export function chartViewOptions(matrix: boolean): ChartViewId[] {
  return matrix ? ['chart', 'pivot'] : ['chart', 'table']
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * The spec v2 a chart block draws: a v2 block carries its spec, a v1 block (chartType + series) is upgraded. Either way the spec goes through
 * validateChartSpec (the only input of the renderer); null means nothing renderable is left and the shell shows the data as a table.
 */
export function readChartSpec(block: unknown, locale = 'en'): ChartSpec | null {
  if (!isObj(block)) return null
  let raw: unknown
  if (isObj(block.spec)) raw = block.spec
  else if (block.v === 2) return null
  else raw = upgradeChartBlock(block)
  if (!raw) return null
  const r = validateChartSpec(raw, { locale })
  return r.fatal ? null : r.spec
}

export type ChartEngine = 'echarts' | 'legacy'
/** CHART_ENGINE: `legacy` keeps today's Recharts path for the v1 kinds; anything else is ECharts (the default). */
export function resolveChartEngine(raw: unknown): ChartEngine {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'legacy' ? 'legacy' : 'echarts'
}

/** The rows behind a chart as a `table` block, for the "View data" toggle. */
export function chartToTable(block: ChartBlockData | null | undefined, labelHeader: string): TableBlockData {
  const series = block?.series || []
  if (block?.chartType === 'scatter') {
    return {
      type: 'table',
      title: null,
      columns: [labelHeader, block.xLabel || 'x', block.yLabel || 'y'],
      rows: series.flatMap((s) => (s.data || []).map((p) => [String(p.label || s.name || ''), String(p.x), String(p.y)])),
    }
  }
  const labels = series[0]?.data?.map((d) => d.label) || []
  return {
    type: 'table',
    title: null,
    columns: [labelHeader, ...series.map((s, i) => s.name || `Series ${i + 1}`)],
    rows: labels.map((label, i) => [
      String(label),
      ...series.map((s) => {
        const v = s.data?.[i]?.value
        return v == null ? null : String(v)
      }),
    ]),
  }
}

// Categorical order: a design system may define --chart-1…--chart-6; the app
// falls back to its semantic tokens, which already meet 3:1 on every surface.
const CATEGORICAL: string[][] = [
  ['--chart-1', '--info'],
  ['--chart-2', '--success'],
  ['--chart-3', '--warning'],
  ['--chart-4', '--accent'],
  ['--chart-5', '--muted'],
]
const NEUTRAL: string[] = ['--chart-neutral', '--faint']
// kinds whose two series read as "prior vs current"; scatter groups, pivot
// columns and pie slices are categories, not a comparison
const COMPARISON_KINDS = new Set<string | undefined>(['bar', 'line', 'area'])

/**
 * Series colours for a chart, resolved to concrete values through `read`
 * (getComputedStyle(...).getPropertyValue), so the PNG export, which cannot
 * see CSS variables, paints the same colours. Two series on a bar/line/area
 * chart are a comparison: the first (prior period) is neutral, the second
 * (current) primary; the brand red never marks a prior period as "bad".
 */
export function seriesPalette({ chartType, count, read }: { chartType?: string; count: number; read: Read }): string[] {
  const pick = (names: string[]): string => {
    for (const n of names) {
      const v = (read(n) || '').trim()
      if (v) return v
    }
    return 'currentColor'
  }
  if (COMPARISON_KINDS.has(chartType) && count === 2) return [pick(NEUTRAL), pick(CATEGORICAL[0]!)]
  const out: string[] = []
  for (let i = 0; i < count; i++) out.push(pick(CATEGORICAL[i % CATEGORICAL.length]!))
  return out
}

// Heatmap ramp: from a quiet surface token to the primary chart token, mixed
// in JS from the resolved values so the PNG export paints the same fills. The
// label on each cell is whichever text token reads better; in the mid-ramp
// band where neither reaches AA (4.5:1) the label sits on an opaque --surface
// chip instead (both pinned by the tests for both app themes).
const HEAT_HIGH: string[] = ['--chart-1', '--info']
const HEAT_LOW: string[] = ['--chart-heat-low', '--surface-3']
const HEAT_TEXT: string[][] = [['--text'], ['--bg']]
const HEAT_CHIP: string[] = ['--surface']
const AA = 4.5

export interface HeatPalette {
  low: string
  high: string
  text: string[]
  chip: string
}

export function heatmapPalette({ read }: { read: Read }): HeatPalette {
  const pick = (names: string[]): string => {
    for (const n of names) {
      const v = (read(n) || '').trim()
      if (v) return v
    }
    return ''
  }
  return { low: pick(HEAT_LOW), high: pick(HEAT_HIGH), text: HEAT_TEXT.map(pick).filter(Boolean), chip: pick(HEAT_CHIP) }
}

/**
 * Fill and label colours of a heatmap cell at position t in [0, 1]. `chip` is
 * set when the label needs a surface chip behind it to stay AA.
 */
export function heatCell(palette: HeatPalette, t: number): { fill: string; text: string; chip: string | null } {
  const fill = heatColor(palette.low, palette.high, t)
  const text = readableOn(fill, palette.text)
  if (contrastRatio(text, fill) >= AA || !palette.chip) return { fill, text, chip: null }
  return { fill, text: readableOn(palette.chip, palette.text), chip: palette.chip }
}

/**
 * The data of a v2 block whose spec cannot be drawn, as a table: a best-effort read of its raw series, with every label coerced to text and every
 * value to a finite number or an empty cell. Nothing from the raw spec is trusted beyond that (the validator already refused it).
 */
export function rawSpecTable(block: unknown, labelHeader: string): TableBlockData | null {
  const spec = isObj(block) ? block.spec : null
  const data = isObj(spec) ? spec.data : null
  const list = isObj(data) && Array.isArray(data.series) ? data.series : null
  if (!list) return null
  const series: ChartSeries[] = list.filter(isObj).map((s) => ({
    name: typeof s.name === 'string' ? s.name : undefined,
    data: (Array.isArray(s.data) ? s.data : []).filter(isObj).map((p) => ({ label: String(p.label ?? ''), value: typeof p.value === 'number' && Number.isFinite(p.value) ? p.value : null })),
  }))
  return chartToTable({ chartType: 'bar', series }, labelHeader)
}

/** The title a block shows when its spec could not be validated: the raw format title, as text. */
export function rawSpecTitle(block: unknown): string | undefined {
  const spec = isObj(block) ? block.spec : null
  const f = isObj(spec) && isObj(spec.format) ? spec.format : null
  return f && typeof f.title === 'string' ? f.title.slice(0, 120) : undefined
}
