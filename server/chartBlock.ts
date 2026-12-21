// A chart fence → a chart block (design-charts.md §R.5, ADR-C9): the model's chart reaches the renderer unchanged.
//
//   The model authors a closed spec (v2) or an old v1 fence; both modes (a ref to a candidate, or inline data) go through validateChartSpec,
//   which checks that the spec is RENDERABLE and SAFE and nothing else. The type and the format are kept as given: nothing here chooses,
//   swaps or reorders. A part that cannot render is removed (and reported); a spec that cannot render at all is stored as a table of its data
//   (`fatal`), so the shell shows the rows with its quiet footnote. A fence with nothing to show is dropped, as before.
//
// Pure apart from the geo key index (read once, memoized, fail-soft). Never throws on a model-authored fence.
import { CHART_TYPES, type ChartData, type ChartSpec, type GeoRows } from '../shared/chartSpec.ts'
import { chartDataSignature, droppedRows, validateChartSpec, type ChartIssue } from '../shared/chartSpecValidate.ts'
import { downgradeChartBlock, upgradeChartBlock } from '../shared/chartSpecUpgrade.ts'
import { isChartKind } from '../shared/chartValue.ts'
import { matchGeoRows } from '../shared/geo/match.ts'
import { loadGeoKeyIndex } from './geoKeys.ts'
import { candidateData } from './domains/chat/analysis.ts'
import { fatalTableSeries } from '../shared/chartTable.ts'

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v)
const own = (o: Rec, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)

/** What telemetry may know about one chart: names from closed lists and issue codes with structural paths, never a label or a value. */
export interface ChartReport {
  type: string
  mode: 1 | 2
  fatal: boolean
  issues: ChartIssue[]
  features: string[]
}
export interface ChartResolution {
  block: Rec
  report: ChartReport
  /** Type + data (the format is not part of it): the same chart again is dropped. */
  sig: string
  /** The data alone: the same data in another type is kept and counted. Empty for a fatal table. */
  dataSig: string
}

// the format controls whose use is worth a number (never a title or any other text)
const FEATURE_KEYS = ['orientation', 'stack', 'curve', 'markers', 'axes', 'series', 'labels', 'legend', 'sort', 'highlight', 'annotations', 'numbers', 'locale', 'color', 'interaction', 'totals', 'bins'] as const

const META_KEYS = ['xLabel', 'yLabel', 'rowLabel', 'colLabel', 'valueLabel'] as const
const metaOf = (src: unknown): Rec => {
  const out: Rec = {}
  if (!isRec(src)) return out
  for (const k of META_KEYS) if (typeof src[k] === 'string' && src[k].trim()) out[k] = (src[k] as string).trim().slice(0, 60)
  return out
}

type Normalize = (rawSeries: unknown, container: unknown) => unknown

interface SpecInput {
  rawSpec: Rec
  cand?: Rec
  mode: 1 | 2
}

function specInput(raw: Rec, byId: Map<string, Rec>, normalize: Normalize): SpecInput | null {
  // ---- v2: the model wrote the spec ------------------------------------------------------------------------------------------------------
  if (isRec(raw.spec)) {
    const spec: Rec = { ...raw.spec }
    const f: Rec | null = isRec(spec.format) ? { ...spec.format } : spec.format === undefined ? {} : null
    if (f) {
      // a caption or a title written next to the spec (the v1 habit) is the format's when the format has none
      if (f.caption === undefined && typeof raw.caption === 'string') f.caption = raw.caption
      if (f.title === undefined && typeof raw.title === 'string') f.title = raw.title
      spec.format = f
    }
    const data = spec.data
    const hasRef = isRec(data) && own(data, 'ref')
    const cand = hasRef && typeof (data as Rec).ref === 'string' ? byId.get((data as Rec).ref as string) : undefined
    if (hasRef && !cand) return null // a ref that names no candidate: dropped, never a table of nothing
    return { rawSpec: spec, cand, mode: hasRef ? 1 : 2 }
  }

  // ---- v1: Mode 1, a ref. The type is the model's: a chartType it wrote next to the ref (pivot = a heatmap read as a table). A ref with no type
  // gets none from the server (no inheritance from the candidate, no default by data shape): the type is invalid, the spec is fatal (table + footnote)
  // and `chart_spec` logs unknown_type, so the rate of omissions is measurable (CH9). Format is exactly what the model wrote.
  const ref = typeof raw.ref === 'string' ? raw.ref : typeof raw.chartRef === 'string' ? raw.chartRef : undefined
  const cand = ref ? byId.get(ref) : undefined
  if (cand) {
    const named = typeof raw.chartType === 'string' ? raw.chartType : undefined
    const pivot = named === 'pivot'
    const type = pivot ? 'heatmap' : named
    const format: Rec = {}
    if (typeof raw.title === 'string') format.title = raw.title
    if (typeof raw.caption === 'string') format.caption = raw.caption
    if (pivot) format.view = 'pivot'
    return { rawSpec: { v: 2, type, data: { ref }, ...(Object.keys(format).length ? { format } : {}) }, cand, mode: 1 }
  }

  // ---- v1: Mode 2, inline series ----------------------------------------------------------------------------------------------------------
  const format: Rec = {}
  if (typeof raw.title === 'string') format.title = raw.title
  if (typeof raw.caption === 'string') format.caption = raw.caption
  if (isChartKind(raw.chartType) && raw.series !== undefined) {
    const kind = raw.chartType
    const rawValues = kind === 'histogram' && Array.isArray(raw.series) && raw.series.some((s) => isRec(s) && Array.isArray(s.values) && !Array.isArray(s.data))
    if (rawValues) {
      // raw numbers: the server bins them (the model never computes bins); the spec keeps the distribution
      const distributions = (raw.series as unknown[]).filter(isRec).map((s) => ({ name: typeof s.name === 'string' ? s.name : 'valores', values: s.values }))
      return { rawSpec: { v: 2, type: 'histogram', data: { distributions }, ...(Object.keys(format).length ? { format } : {}) }, mode: 2 }
    }
    const series = kind === 'scatter' ? raw.series : normalize(raw.series, raw)
    const upgraded = upgradeChartBlock({ type: 'chart', chartType: kind, ...format, ...metaOf(raw), series })
    return upgraded ? { rawSpec: upgraded as unknown as Rec, mode: 2 } : null
  }
  // a v1 fence that names a v2 type with series (a model drift worth honoring)
  if (typeof raw.chartType === 'string' && (CHART_TYPES as readonly string[]).includes(raw.chartType) && Array.isArray(raw.series)) {
    return { rawSpec: { v: 2, type: raw.chartType, data: { series: normalize(raw.series, raw) }, ...(Object.keys(format).length ? { format } : {}) }, mode: 2 }
  }
  return null
}

/** The ref of a Mode 1 spec resolves to the candidate's data; a map type takes the candidate's geo rows (the C4 descriptor). */
function candidatesFor(spec: Rec, cand: Rec | undefined): Map<string, ChartData> | undefined {
  if (!cand || !isRec(spec.data) || typeof spec.data.ref !== 'string') return undefined
  const geo = isRec(cand.geo) && Array.isArray(cand.geo.rows) ? cand.geo : null
  let data: ChartData | null
  if (spec.type === 'choropleth' && geo?.kind === 'regions') data = { geo: geo.rows as GeoRows }
  else if (spec.type === 'pointmap' && geo?.kind === 'points') data = { geo: geo.rows as GeoRows }
  else data = candidateData(cand)
  return data ? new Map([[spec.data.ref, data]]) : undefined
}

// ---- the table a fatal chart is stored as (the rows: shared/chartTable.ts) ----------------------------------------------------------------

function featuresOf(format: unknown): string[] {
  if (!isRec(format)) return []
  return FEATURE_KEYS.filter((k) => format[k] !== undefined).sort()
}

const typeName = (t: unknown): string => (typeof t === 'string' && (CHART_TYPES as readonly string[]).includes(t) ? t : 'unknown')

/** CHART_SPEC=v1 stores the v1 block when the spec has a v1 form (the client renders v1 forever); a type with none stays v2.
 *  `sigs: false` skips the two data signatures (the chat's duplicate check): a deck figure never reads them, and for a 5,570-row map they are half the validation cost. */
export function resolveChartBlock(raw: Rec, byId: Map<string, Rec>, normalize: Normalize, opts: { v1?: boolean; sigs?: boolean } = {}): ChartResolution | null {
  const input = specInput(raw, byId, normalize)
  if (!input) return null
  const { rawSpec, cand, mode } = input
  const index = loadGeoKeyIndex()
  const v = validateChartSpec(rawSpec, {
    locale: 'pt',
    candidates: candidatesFor(rawSpec, cand),
    ...(index ? { matchGeo: (type: 'choropleth' | 'pointmap', geo: GeoRows) => matchGeoRows(index, type, geo) } : {}),
  })
  const report: ChartReport = { type: typeName(rawSpec.type), mode, fatal: v.fatal, issues: v.issues, features: featuresOf(rawSpec.format) }

  if (!v.fatal && v.spec) {
    const spec: ChartSpec = v.spec
    const sigs = opts.sigs !== false
    const sig = sigs ? chartDataSignature(spec) : ''
    const dataSig = sigs ? chartDataSignature({ ...spec, type: 'bar' }) : ''
    const v1 = opts.v1 ? downgradeChartBlock(spec) : null
    const truncated = droppedRows(v.issues) // rows a map lost to its cap: the shell says so (never silent)
    return { block: v1 ? { ...v1 } : { type: 'chart', v: 2, spec, ...(truncated ? { truncated } : {}) }, report, sig, dataSig }
  }

  // fatal: the data the model chose to show, as a table; with none (an unknown ref never gets here) the fence is dropped
  const source = cand ? candidateData(cand) : isRec(rawSpec.data) ? (rawSpec.data as unknown) : null
  const series = fatalTableSeries(source)
  if (!series) return null
  const title = isRec(rawSpec.format) && typeof rawSpec.format.title === 'string' ? rawSpec.format.title.slice(0, 120) : undefined
  // type 'table' is not a ChartType: the client's validator refuses it, reads the series as rows and shows the quiet footnote
  const spec = { v: 2, type: 'table', data: { series }, ...(title ? { format: { title } } : {}) }
  const sig = chartDataSignature(spec as unknown as ChartSpec)
  return { block: { type: 'chart', v: 2, fatal: true, spec }, report, sig, dataSig: '' }
}
