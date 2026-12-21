// v1 <-> v2 (design-charts.md §R.5, "v1 fences are accepted forever"). A v1 chart block is `{type:'chart', chartType, title?, caption?, series,
// xLabel?, yLabel?, rowLabel?, colLabel?, valueLabel?}` (shared/chartValue.ts). `upgradeChartBlock` maps it onto a spec v2 without losing a
// field, so that `downgradeChartBlock(upgradeChartBlock(b))` is `b` for the 8 v1 kinds. `downgradeChartBlock` is what the pivot view still reads
// (PivotBlock takes a v1 block): a type with no v1 kind (or data with no series) has no v1 form and the caller shows a table. Pure: no I/O.
import type { ChartFormat, ChartSpec, ChartType, ScatterPoint } from './chartSpec.ts'
import { CHART_KINDS, type ChartKind, type Series, type ValuePoint, type XYPoint } from './chartValue.ts'
import { binValues } from './chartDerive.ts'

export interface V1ChartBlock {
  type: 'chart'
  chartType: ChartKind
  title?: string
  caption?: string
  series: Series<ValuePoint | XYPoint>[]
  xLabel?: string
  yLabel?: string
  rowLabel?: string
  colLabel?: string
  valueLabel?: string
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isKind = (k: unknown): k is ChartKind => typeof k === 'string' && (CHART_KINDS as readonly string[]).includes(k)
const strOf = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

/** A v1 chart block as a spec v2; null when it is not a chart block with a v1 kind and a series list. */
export function upgradeChartBlock(block: unknown): ChartSpec | null {
  if (!isObj(block) || block.type !== 'chart' || !isKind(block.chartType) || !Array.isArray(block.series)) return null
  const kind = block.chartType
  const series = block.series as Series<ValuePoint | XYPoint>[]
  const format: ChartFormat = {}
  const title = strOf(block.title)
  const caption = strOf(block.caption)
  if (title !== undefined) format.title = title
  if (caption !== undefined) format.caption = caption
  const matrix = kind === 'heatmap' || kind === 'pivot'
  const xTitle = strOf(matrix ? block.colLabel : block.xLabel)
  const yTitle = strOf(matrix ? block.rowLabel : block.yLabel)
  if (xTitle !== undefined || yTitle !== undefined) {
    format.axes = {}
    if (xTitle !== undefined) format.axes.x = { title: xTitle }
    if (yTitle !== undefined) format.axes.y = { title: yTitle }
  }
  const valueLabel = strOf(block.valueLabel)
  if (matrix && valueLabel !== undefined) format.valueLabel = valueLabel
  if (kind === 'pivot') format.view = 'pivot'

  const type: ChartType = kind === 'pivot' ? 'heatmap' : kind
  let data: ChartSpec['data']
  if (kind === 'scatter') {
    const points: ScatterPoint[] = []
    for (const s of series) {
      for (const p of (s.data ?? []) as XYPoint[]) {
        const pt: ScatterPoint = { x: p.x, y: p.y, group: s.name }
        if (typeof p.label === 'string' && p.label !== '') pt.label = p.label
        points.push(pt)
      }
    }
    data = { points }
  } else {
    data = { series: series as Series[] }
  }
  return { v: 2, type, data, ...(Object.keys(format).length ? { format } : {}) }
}

const V1_TYPES: readonly string[] = ['bar', 'line', 'area', 'pie', 'heatmap', 'scatter', 'histogram']

/**
 * A spec v2 as a v1 chart block, for the pivot view; null when the type has no v1 kind, or the data has no v1 shape (an unresolved ref, a
 * point list on a bar). What v1 has no field for (highlight, annotations, labels, ...) is dropped, never invented. A histogram of raw
 * distributions is binned (`format.bins`), so the pivot view can still draw it.
 */
export function downgradeChartBlock(spec: ChartSpec): V1ChartBlock | null {
  if (!isObj(spec) || !isObj(spec.data) || !V1_TYPES.includes(spec.type)) return null
  const f: ChartFormat = isObj(spec.format) ? spec.format : {}
  const data = spec.data as Record<string, unknown>
  let chartType: ChartKind = spec.type as ChartKind
  let series: Series<ValuePoint | XYPoint>[]
  if (spec.type === 'scatter') {
    if (!Array.isArray(data.points)) return null
    const groups = new Map<string, XYPoint[]>()
    for (const p of data.points as ScatterPoint[]) {
      const g = p.group ?? ''
      if (!groups.has(g)) groups.set(g, [])
      groups.get(g)?.push({ label: p.label ?? '', x: p.x, y: p.y })
    }
    series = [...groups].map(([name, d]) => ({ name, data: d }))
  } else if (spec.type === 'histogram' && Array.isArray(data.distributions)) {
    const first = (data.distributions as Array<{ name: string; values: number[] }>)[0]
    if (!first) return null
    series = [{ name: first.name, data: binValues(first.values, f.bins).map(({ label, value }) => ({ label, value })) }]
  } else if (Array.isArray(data.series)) {
    series = data.series as Series<ValuePoint>[]
    if (spec.type === 'heatmap' && f.view === 'pivot') chartType = 'pivot'
  } else {
    return null
  }
  const out: V1ChartBlock = { type: 'chart', chartType, series }
  if (typeof f.title === 'string') out.title = f.title
  if (typeof f.caption === 'string') out.caption = f.caption
  const xTitle = f.axes?.x?.title
  const yTitle = f.axes?.y?.title
  const matrix = chartType === 'heatmap' || chartType === 'pivot'
  if (typeof xTitle === 'string') out[matrix ? 'colLabel' : 'xLabel'] = xTitle
  if (typeof yTitle === 'string') out[matrix ? 'rowLabel' : 'yLabel'] = yTitle
  if (matrix && typeof f.valueLabel === 'string') out.valueLabel = f.valueLabel
  return out
}
