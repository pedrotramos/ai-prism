// Chart spec v2 (design-charts.md §R.5, ADR-C9): the closed, versioned shape the MODEL authors and the host validates, compiles and
// exports. Types only, plus the type list and the limits every module shares. No I/O, no clock, no renderer.
//
// The server never picks, swaps or reorders anything in a spec: `validateChartSpec` (chartSpecValidate.ts) removes what cannot render and
// reports an issue code. v1 chart blocks (shared/chartValue.ts, `chartType` + `series`) stay valid forever and map to and from this shape
// in chartSpecUpgrade.ts.
import type { Series } from './chartValue.ts'

export const CHART_TYPES = [
  'bar', 'line', 'area', 'combo', 'scatter', 'bubble', 'histogram', 'box', 'heatmap', 'treemap', 'waterfall',
  'funnel', 'sankey', 'pie', 'donut', 'kpi', 'bullet', 'slope', 'dumbbell', 'choropleth', 'pointmap',
] as const
export type ChartType = (typeof CHART_TYPES)[number]

export interface ChartSpec {
  v: 2
  type: ChartType
  data: ChartData
  format?: ChartFormat
}

export interface ScatterPoint {
  x: number
  y: number
  size?: number
  label?: string
  group?: string
}
export type GeoRows = Array<[string, number]> | Array<[number, number, number, string?]>

export type ChartData =
  | { ref: string } // Mode 1 (candidate_N); replaced by the candidate's data when resolved
  | { series: Series[] } // Series/ValuePoint from shared/chartValue.ts (the Mode 2 shape)
  | { points: ScatterPoint[] }
  | { distributions: Array<{ name: string; values: number[] }> }
  | { nodes: Array<{ id: string; label?: string }>; links: Array<{ from: string; to: string; value: number }> }
  | { items: Array<{ label: string; value: number; parent?: string }> }
  | { kpi: { value: number; label: string; previous?: number; target?: number; spark?: number[] } }
  | { bullets: Array<{ label: string; value: number; target?: number; ranges?: number[] }> }
  | { geo: GeoRows }

export interface NumberFormat {
  style?: 'number' | 'percent' | 'currency' | 'compact'
  currency?: string // ISO 4217
  decimals?: number
  unit?: string // percent = fractions (0.12 -> 12%); unit '%' suffixes numbers already in percent
}

export interface AxisFormat {
  title?: string | null
  scale?: 'linear' | 'log'
  min?: number
  max?: number
  zero?: boolean
  ticks?: number
  format?: NumberFormat
  reverse?: boolean
  hidden?: boolean
  grid?: boolean
}

export interface SeriesFormat {
  name: string
  mark?: 'bar' | 'line' | 'area'
  axis?: 'y' | 'y2'
  role?: 'actual' | 'forecast' | 'target' | 'benchmark'
  dashed?: boolean
}

export type Annotation =
  | { kind: 'line'; axis: 'x' | 'y' | 'y2'; value: number | string | 'mean' | 'median'; label?: string; tone?: 'neutral' | 'target' | 'alert' }
  | { kind: 'band'; axis: 'x' | 'y'; from: number | string; to: number | string; label?: string; tone?: 'neutral' | 'alert' }
  | { kind: 'note'; at: { series?: string; label: string } | { x: number; y: number }; text: string } // text <= 80

export interface ChartFormat {
  title?: string // the takeaway, <= 120
  subtitle?: string
  source?: string // only when known: never invented
  caption?: string
  orientation?: 'vertical' | 'horizontal'
  stack?: 'none' | 'stacked' | 'percent'
  curve?: 'linear' | 'step'
  markers?: 'auto' | 'none' | 'all'
  axes?: { x?: AxisFormat; y?: AxisFormat; y2?: AxisFormat }
  series?: SeriesFormat[]
  labels?: { show: 'none' | 'all' | 'last' | 'ends' | 'max' | 'min' | 'extremes' | 'highlighted'; format?: NumberFormat; position?: 'auto' | 'inside' | 'outside' }
  legend?: { position: 'auto' | 'none' | 'top' | 'bottom' | 'right' | 'direct' } // direct = the series name at the line end or the bar
  sort?: { by: 'value' | 'label' | 'given'; order?: 'asc' | 'desc'; series?: string } // default 'given' (the data order)
  highlight?: { series?: string[]; points?: Array<{ series?: string; label: string }>; others?: 'muted' | 'normal' }
  annotations?: Annotation[] // <= 8
  numbers?: NumberFormat
  locale?: string // BCP-47; default = the response language's locale
  color?: { scheme?: 'categorical' | 'sequential' | 'diverging'; bySign?: boolean } // roles only: never a hex
  interaction?: { zoom?: 'auto' | 'on' | 'off' }
  totals?: string[] // waterfall: labels drawn as totals
  bins?: number // histogram: 5..40
  // v1 compatibility (chartSpecUpgrade.ts): the heatmap/pivot value caption, and a pivot (a heatmap read as a table).
  valueLabel?: string
  view?: 'pivot'
}

// ---- limits (the v1 per-kind limits stay as they are; the rest are the v2 types'; line, area and combo hold 120 points, see chartLimits.test.ts) -------------------------------------------------------
export const CHART_LIMITS: Record<ChartType, { series: number; points: number }> = {
  bar: { series: 6, points: 30 },
  line: { series: 6, points: 120 }, // time-flowing types hold 120 (a daily series is not cut after a month); `interaction.zoom: 'auto'` slides above 60
  area: { series: 6, points: 120 },
  combo: { series: 6, points: 120 },
  scatter: { series: 6, points: 500 }, // points = total across groups
  bubble: { series: 6, points: 500 },
  histogram: { series: 1, points: 40 }, // points = pre-binned points; raw values per distribution: MAX_RAW_VALUES
  box: { series: 12, points: 2000 }, // points = raw values per distribution
  heatmap: { series: 12, points: 20 },
  treemap: { series: 1, points: 100 },
  waterfall: { series: 1, points: 30 },
  funnel: { series: 1, points: 30 },
  sankey: { series: 1, points: 200 }, // points = links (nodes: MAX_SANKEY_NODES)
  pie: { series: 1, points: 30 },
  donut: { series: 1, points: 30 },
  kpi: { series: 1, points: 60 }, // points = spark points
  bullet: { series: 1, points: 12 },
  slope: { series: 20, points: 2 },
  dumbbell: { series: 2, points: 30 },
  // a choropleth row is one REGION and a region is drawn once: the cap is the largest layer there is (the 5,570 IBGE municipalities, pinned to the geometry by
  // shared/geo/geoData.test.ts), so a row beyond it cannot be real data. A point map has its own, smaller cap: a point is a mark, 500 already overdraw a country.
  choropleth: { series: 1, points: 5570 },
  pointmap: { series: 1, points: 500 },
}
export const MAX_RAW_VALUES = 5000 // raw values of a histogram distribution
export const MAX_SANKEY_NODES = 60
export const MAX_ANNOTATIONS = 8
export const MAX_SPEC_BYTES = 48 * 1024 // a serialized spec (the deck figure attribute shares it)
/** The byte limit of a serialized spec, per type. Only a choropleth differs: a whole-Brazil municipality map is 5,570 rows, 136,597 B measured with names (the longest label of
 *  the bundled keys is 37 chars), so its limit is 144 KB (8% margin). Every other type keeps MAX_SPEC_BYTES. */
export const MAX_SPEC_BYTES_BY_TYPE: Partial<Record<ChartType, number>> = { choropleth: 144 * 1024 }
export const maxSpecBytes = (type: ChartType): number => MAX_SPEC_BYTES_BY_TYPE[type] ?? MAX_SPEC_BYTES
export const MAX_RAW_BYTES = 256 * 1024 // the input guard: anything larger is not even walked
export const TEXT_MAX = { title: 120, subtitle: 160, source: 120, caption: 200, label: 60, name: 60, axisTitle: 60, note: 80, unit: 8 } as const
