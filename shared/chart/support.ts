// What the ECharts renderer draws, in one tiny module the chat shell can import without pulling the compiler into the first bundle.
import type { ChartSpec, ChartType } from '../chartSpec.ts'
import { CHART_TYPES } from '../chartSpec.ts'

export const MAP_TYPES: readonly ChartType[] = ['choropleth', 'pointmap']
/** Every type ECharts draws: all of them except the maps (MapBlock draws those). */
export const ECHARTS_TYPES: readonly ChartType[] = CHART_TYPES.filter((t) => !MAP_TYPES.includes(t))
export const isEChartsType = (t: unknown): t is ChartType => typeof t === 'string' && (ECHARTS_TYPES as readonly string[]).includes(t)
/** What the chat's lazy chart route draws: the ECharts types and the two maps. */
export const isMapType = (t: unknown): boolean => MAP_TYPES.includes(t as ChartType)
export const isDrawableType = (t: unknown): boolean => isEChartsType(t) || isMapType(t)

export const ZOOM_AUTO_POINTS = 60
const ZOOM_TYPES: readonly ChartType[] = ['bar', 'line', 'area', 'combo', 'histogram', 'waterfall']

/** The longest category axis of a spec (series types only). */
export function categoryCount(spec: ChartSpec): number {
  const d = spec.data
  if (!('series' in d)) return 0
  const labels = new Set<string>()
  for (const s of d.series) for (const p of s.data) labels.add(p.label)
  return labels.size
}

/** Whether the chart gets a zoom slider: forced by `interaction.zoom`, or `auto` above 60 points on a series chart. Maps and non-axis types never. */
export function zoomable(spec: ChartSpec): boolean {
  const z = spec.format?.interaction?.zoom ?? 'auto'
  if (z === 'off' || !ZOOM_TYPES.includes(spec.type) || !('series' in spec.data) && !('distributions' in spec.data)) return false
  if (z === 'on') return true
  return categoryCount(spec) > ZOOM_AUTO_POINTS
}

/** A height that suits the type and the amount of data (px), so the lazy surface never makes the page jump. */
export function suggestHeight(spec: ChartSpec, width: number): number {
  const d = spec.data
  const cats = categoryCount(spec)
  switch (spec.type) {
    case 'kpi': return 132
    case 'sankey': return 340
    case 'treemap': return 320
    case 'heatmap': return 'series' in d ? Math.min(520, Math.max(220, (d.series[0]?.data.length ?? 4) * 32 + 110)) : 260
    case 'bullet': return 'bullets' in d ? Math.min(520, d.bullets.length * 56 + 70) : 240
    case 'dumbbell': return Math.min(560, Math.max(240, cats * 34 + 80))
    case 'pie': case 'donut': return width < 420 ? 260 : 300
    case 'bar': return spec.format?.orientation === 'horizontal' ? Math.min(640, Math.max(240, cats * 34 * Math.max(1, 'series' in d ? Math.min(d.series.length, 3) : 1) + 70)) : 288
    case 'funnel': return 300
    default: return 288
  }
}
