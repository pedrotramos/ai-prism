// The numbers the model never computes (design-charts.md §R.5): histogram bins from raw values, box-plot statistics, waterfall steps, mean and
// median for reference lines, percent stacks, and the sort a format asks for. Pure and deterministic: no I/O, no clock. Every function ignores
// non-finite numbers rather than throwing, so a renderer can call it on whatever validateChartSpec let through.
import type { ChartFormat } from './chartSpec.ts'
import { histogramBins, type Bin, type Series, type ValuePoint } from './chartValue.ts'

const finite = (xs: readonly (number | null | undefined)[]): number[] => xs.filter((x): x is number => typeof x === 'number' && Number.isFinite(x))

// a quantile by linear interpolation between the closest ranks (R type 7, what ECharts and numpy use): position p * (n - 1) in the sorted array
function quantile(sorted: number[], p: number): number {
  const pos = p * (sorted.length - 1)
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  const a = sorted[lo] as number
  const b = sorted[hi] as number
  return a + (b - a) * (pos - lo)
}

export interface BoxStats {
  low: number // the lowest value inside the lower fence
  q1: number
  median: number
  q3: number
  high: number // the highest value inside the upper fence
  outliers: number[] // beyond Q1 - 1.5 IQR or Q3 + 1.5 IQR, ascending
  count: number
}

/** Tukey box statistics; null when there is no finite value. */
export function boxStats(values: readonly number[]): BoxStats | null {
  const xs = finite(values).sort((a, b) => a - b)
  if (!xs.length) return null
  const q1 = quantile(xs, 0.25)
  const median = quantile(xs, 0.5)
  const q3 = quantile(xs, 0.75)
  const iqr = q3 - q1
  const loFence = q1 - 1.5 * iqr
  const hiFence = q3 + 1.5 * iqr
  const inside = xs.filter((x) => x >= loFence && x <= hiFence)
  const outliers = xs.filter((x) => x < loFence || x > hiFence)
  return { low: inside[0] as number, q1, median, q3, high: inside[inside.length - 1] as number, outliers, count: xs.length }
}

export interface WaterfallStep {
  label: string
  kind: 'delta' | 'total'
  start: number
  end: number
  value: number // the signed change of a delta, the running total of a total
}

/** Waterfall bars from deltas: a label in `totals` closes at the running sum (its own value is ignored), the others add to it. A missing value is 0. */
export function waterfallSteps(data: readonly ValuePoint[], totals: readonly string[] = []): WaterfallStep[] {
  const isTotal = new Set(totals)
  let run = 0
  return data.map(({ label, value }) => {
    if (isTotal.has(label)) return { label, kind: 'total', start: 0, end: run, value: run }
    const delta = typeof value === 'number' && Number.isFinite(value) ? value : 0
    const start = run
    run = start + delta
    return { label, kind: 'delta', start, end: run, value: delta }
  })
}

const MIN_BINS = 1
const MAX_BINS = 40
const fmtEdge = (n: number) => String(Number(n.toPrecision(6)))

/**
 * Histogram bins of raw values. Without `bins` it is the Sturges histogram of chartValue (the v1 rule). With `bins` (5..40 in a format, 1..40
 * here) it is k equal-width bins over [min, max], half-open with the last one closed. A range that cannot be cut into k distinct finite edges
 * (one distinct value, a subnormal spread) falls back to the Sturges bins, so every finite sample is always counted.
 */
export function binValues(values: readonly number[], bins?: number): Bin[] {
  const nums = finite(values)
  if (!nums.length) return []
  if (bins == null || !Number.isFinite(bins)) return histogramBins(nums)
  const k = Math.min(MAX_BINS, Math.max(MIN_BINS, Math.round(bins)))
  let min = Infinity
  let max = -Infinity
  for (const v of nums) {
    if (v < min) min = v
    if (v > max) max = v
  }
  const range = max - min
  if (min === max || !Number.isFinite(range)) return histogramBins(nums)
  const edges = Array.from({ length: k + 1 }, (_, i) => (i === 0 ? min : i === k ? max : Number((min + (range * i) / k).toPrecision(12))))
  if (!edges.every((e, i) => Number.isFinite(e) && (i === 0 || (edges[i - 1] as number) < e))) return histogramBins(nums)
  const short = edges.slice(0, -1).map((x0, i) => `${fmtEdge(x0)}–${fmtEdge(edges[i + 1] as number)}`)
  const labels = new Set(short).size === short.length ? short : edges.slice(0, -1).map((x0, i) => `${String(x0)}–${String(edges[i + 1])}`)
  const out: Bin[] = labels.map((label, i) => ({ label, value: 0, x0: edges[i] as number, x1: edges[i + 1] as number }))
  for (const v of nums) {
    let lo = 0
    let hi = out.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if ((edges[mid] as number) <= v) lo = mid
      else hi = mid - 1
    }
    const bin = out[lo]
    if (bin) bin.value++
  }
  return out
}

/** The mean or the median of the finite values, for a reference line; null when there are none. */
export function referenceStat(values: readonly number[], stat: 'mean' | 'median'): number | null {
  const xs = finite(values).sort((a, b) => a - b)
  if (!xs.length) return null
  if (stat === 'mean') return xs.reduce((a, b) => a + b, 0) / xs.length
  return quantile(xs, 0.5)
}

/** A 100% stack: each label is split into shares (0..1) of its own total across the series; a zero total gives zeros. */
export function percentStack(series: readonly Series[]): Series[] {
  const total = new Map<string, number>()
  for (const s of series) for (const p of s.data) total.set(p.label, (total.get(p.label) ?? 0) + (typeof p.value === 'number' && Number.isFinite(p.value) ? p.value : 0))
  return series.map((s) => ({
    name: s.name,
    data: s.data.map((p) => {
      const t = total.get(p.label) ?? 0
      const v = typeof p.value === 'number' && Number.isFinite(p.value) ? p.value : 0
      return { label: p.label, value: t === 0 ? 0 : v / t }
    }),
  }))
}

function collatorFor(locale: string): Intl.Collator {
  try {
    return new Intl.Collator(locale, { numeric: true })
  } catch {
    return new Intl.Collator('en', { numeric: true })
  }
}

/**
 * The order a format asks for, applied to every series so they stay aligned. `by: 'value'` ranks labels by the chosen series (else the sum of
 * all of them), descending unless `order: 'asc'`; `by: 'label'` is a natural-order collation, ascending unless `order: 'desc'`; `'given'` or no
 * sort keeps the data order. Ties keep the given order. `seriesIndex` pins the ranking series by position (names may repeat).
 */
export function sortSeries(series: readonly Series[], sort: ChartFormat['sort'] | undefined, locale: string, seriesIndex?: number): Series[] {
  if (!sort || sort.by === 'given' || !series.length) return series.map((s) => s)
  const labels: string[] = []
  for (const s of series) for (const p of s.data) if (!labels.includes(p.label)) labels.push(p.label)
  const rank = new Map<string, number>()
  const given = new Map(labels.map((l, i) => [l, i] as const))
  const sign = (sort.order ?? (sort.by === 'value' ? 'desc' : 'asc')) === 'desc' ? -1 : 1
  if (sort.by === 'value') {
    // Resolved to an index once (an explicit index wins; else the first series of that name), then used by position, never by name again.
    const ix = seriesIndex !== undefined ? seriesIndex : sort.series ? series.findIndex((s) => s.name === sort.series) : -1
    const only = ix >= 0 && ix < series.length ? series[ix] : undefined
    const key = new Map<string, number>()
    for (const s of only ? [only] : series) for (const p of s.data) key.set(p.label, (key.get(p.label) ?? 0) + (typeof p.value === 'number' && Number.isFinite(p.value) ? p.value : 0))
    labels.slice().sort((a, b) => sign * ((key.get(a) ?? 0) - (key.get(b) ?? 0)) || (given.get(a) as number) - (given.get(b) as number)).forEach((l, i) => rank.set(l, i))
  } else {
    const c = collatorFor(locale)
    labels.slice().sort((a, b) => sign * c.compare(a, b) || (given.get(a) as number) - (given.get(b) as number)).forEach((l, i) => rank.set(l, i))
  }
  return series.map((s) => ({
    name: s.name,
    data: s.data.map((p, i) => ({ p, i })).sort((a, b) => (rank.get(a.p.label) as number) - (rank.get(b.p.label) as number) || a.i - b.i).map((e) => e.p),
  }))
}
