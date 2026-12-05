// validateChartSpec (design-charts.md §R.5, ADR-C9): the host checks that a model-authored spec is RENDERABLE and SAFE, and nothing else.
//
//   remove what cannot render, never substitute: the type, the data order and the marks the model asked for are never changed. A part that cannot
//   render is removed and reported as an issue; a spec that cannot render at all is `fatal` (the caller shows a table with a footnote).
//   issues carry a code and a structural path (`format.highlight.series[1]`), NEVER a label, a value or a key the model chose: that text is
//   data, and an issue is logged.
//
// Pure: no I/O, no clock, never throws (a bug in here is reported as a fatal shape_mismatch, not an exception in the turn).
import {
  CHART_LIMITS, CHART_TYPES, MAX_ANNOTATIONS, MAX_RAW_BYTES, MAX_RAW_VALUES, MAX_SANKEY_NODES, MAX_SPEC_BYTES, TEXT_MAX,
  type Annotation, type AxisFormat, type ChartData, type ChartFormat, type ChartSpec, type ChartType, type GeoRows, type NumberFormat,
  type ScatterPoint, type SeriesFormat,
} from './chartSpec.ts'
import { sanitizeChartSeries, type Series, type ValuePoint } from './chartValue.ts'

export type ChartIssueCode =
  | 'unknown_type' | 'shape_mismatch' | 'too_many_series' | 'too_many_points' | 'non_finite' | 'log_nonpositive' | 'pie_negative'
  | 'percent_negative' | 'unknown_series_ref' | 'unknown_label_ref' | 'y2_without_y' | 'sankey_cycle' | 'too_many_annotations'
  | 'text_too_long' | 'unknown_key' | 'bad_number_format' | 'geo_unmatched' | 'too_large'
export interface ChartIssue {
  code: ChartIssueCode
  path: string // structural only: never a label, a value or a model-chosen key
}
export interface ValidateContext {
  candidates?: Map<string, ChartData> // Mode 1: candidate_N -> its data
  locale: string
  /** Optional geo matcher (C4): the share of regions that resolve; under 80% a map is fatal (geo_unmatched). Without it only the shape is checked. */
  matchGeo?: (type: 'choropleth' | 'pointmap', geo: GeoRows) => { matched: number; total: number }
}
export interface ChartValidation {
  spec: ChartSpec | null
  issues: ChartIssue[]
  fatal: boolean
}

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v)
const own = (o: Rec, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)
const MAX_ISSUES = 64
const GEO_MIN_SHARE = 0.8

// ---- plumbing -----------------------------------------------------------------------------------------------------------------------------
class Run {
  issues: ChartIssue[] = []
  add(code: ChartIssueCode, path: string): void {
    if (this.issues.length < MAX_ISSUES) this.issues.push({ code, path })
  }
}
interface Fatal {
  __fatal: true
  code: ChartIssueCode
  path: string
}
const fatal = (code: ChartIssueCode, path: string): never => {
  throw { __fatal: true, code, path } satisfies Fatal
}
const isFatal = (e: unknown): e is Fatal => isRec(e) && e.__fatal === true

// control characters (and the bidi overrides that reorder text) out; tab and newline become a space
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g
const plain = (s: string): string => s.replace(/[\t\n\r]/g, ' ').replace(CONTROL, '')

// Truncation never splits a user-perceived character: whole grapheme clusters (an emoji, a ZWJ sequence, a base letter with its combining marks)
// are kept while they fit in `max` UTF-16 units, so the cut can leave neither an isolated surrogate nor an orphaned combining mark. A single
// cluster longer than `max` falls back to whole code points. Only strings already over the cap are segmented, and only a bounded prefix.
const SEGMENTER = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null
function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  const head = s.slice(0, max * 8)
  let out = ''
  if (SEGMENTER) {
    for (const { segment } of SEGMENTER.segment(head)) {
      if (out.length + segment.length > max) break
      out += segment
    }
  }
  if (out) return out
  for (const ch of head) { // code points: the fallback when there is no Segmenter, or the first cluster alone is over the cap
    if (out.length + ch.length > max) break
    out += ch
  }
  return out
}

/**
 * Keys are matched on their FULL text and truncated only for the output. Two distinct full keys that truncate to the same output text would
 * silently merge or retarget (a link, a parent, a row); the first one keeps the output text, the later one is refused (the caller drops it and
 * reports an issue). The same full key claiming again is not a collision.
 */
function claim(owners: Map<string, string>, out: string, full: string): boolean {
  const owner = owners.get(out)
  if (owner === undefined) {
    owners.set(out, full)
    return true
  }
  return owner === full
}

/** A string field: a string or (when `numeric`) a number; truncated to `max` with a text_too_long issue. undefined when it is neither. */
function text(R: Run, raw: unknown, max: number, path: string, numeric = false): string | undefined {
  const s = typeof raw === 'string' ? raw : numeric && typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : undefined
  if (s === undefined) return undefined
  const clean = plain(s)
  if (clean.length > max) {
    R.add('text_too_long', path)
    return truncate(clean, max)
  }
  return clean
}
// a number is a finite JS number: a numeric STRING is the wrong type and is never coerced (it is reported, then dropped)
const num = (raw: unknown): number | null => (typeof raw === 'number' && Number.isFinite(raw) ? raw : null)
/** Reports a numeric field that cannot be used: a string is the wrong type (unknown_key at the field), anything else is non_finite at the element. */
function dropNum(R: Run, rec: Rec | unknown[], elementPath: string, fields: Array<string | number>): void {
  const bad = fields.find((f) => typeof (rec as Rec)[f as string] === 'string')
  if (bad === undefined) R.add('non_finite', elementPath)
  else R.add('unknown_key', typeof bad === 'number' ? `${elementPath}[${bad}]` : `${elementPath}.${bad}`)
}

/** Reports (once) the keys of `o` that are not in `allowed`. */
function unknownKeys(R: Run, o: Rec, allowed: readonly string[], path: string): void {
  if (Object.keys(o).some((k) => !allowed.includes(k))) R.add('unknown_key', path)
}
function oneOf<T extends string>(R: Run, raw: unknown, values: readonly T[], path: string): T | undefined {
  if (raw === undefined) return undefined
  if (typeof raw === 'string' && (values as readonly string[]).includes(raw)) return raw as T
  R.add('unknown_key', path)
  return undefined
}
function bool(R: Run, raw: unknown, path: string): boolean | undefined {
  if (raw === undefined) return undefined
  if (typeof raw === 'boolean') return raw
  R.add('unknown_key', path)
  return undefined
}
const pruneObj = <T extends object>(o: T): T | undefined => (Object.keys(o).length ? o : undefined)

// ---- data ---------------------------------------------------------------------------------------------------------------------------------
const SERIES_TYPES: readonly ChartType[] = ['bar', 'line', 'area', 'combo', 'heatmap', 'waterfall', 'funnel', 'pie', 'donut', 'slope', 'dumbbell']
const GAP_TYPES: readonly ChartType[] = ['line', 'area', 'combo'] // a null value is a gap, not a bad point

function seriesList(R: Run, raw: unknown, path: string): Array<{ name: string; list: unknown[]; index: number }> {
  if (!Array.isArray(raw)) return fatal('shape_mismatch', path)
  const out: Array<{ name: string; list: unknown[]; index: number }> = []
  raw.forEach((s, index) => {
    const name = isRec(s) ? text(R, s.name, TEXT_MAX.name, `${path}[${index}].name`) : undefined
    if (!isRec(s) || name === undefined || !Array.isArray(s.data)) R.add('unknown_key', `${path}[${index}]`)
    else {
      unknownKeys(R, s, ['name', 'data'], `${path}[${index}]`)
      out.push({ name, list: s.data, index })
    }
  })
  return out
}

function sanitizeSeries(R: Run, type: ChartType, d: Rec): ChartData {
  const lim = CHART_LIMITS[type]
  if (type === 'heatmap') return sanitizeMatrix(R, d, lim)
  const list = seriesList(R, d.series, 'data.series')
  const cleaned: Array<Series & { index: number }> = []
  for (const s of list) {
    const data: ValuePoint[] = []
    s.list.forEach((p, j) => {
      const pp = `data.series[${s.index}].data[${j}]`
      if (!isRec(p)) return R.add('non_finite', pp)
      unknownKeys(R, p, ['label', 'value'], pp)
      const value = num(p.value)
      const gap = p.value === null && GAP_TYPES.includes(type)
      if (value === null && !gap) return dropNum(R, p, pp, ['value'])
      const label = text(R, p.label ?? '', TEXT_MAX.label, `${pp}.label`, true) ?? ''
      data.push({ label, value })
    })
    if (!data.length) R.add('non_finite', `data.series[${s.index}]`)
    else cleaned.push({ name: s.name, data, index: s.index })
  }
  if (!cleaned.length) return fatal('shape_mismatch', 'data.series')
  const exactly = type === 'pie' || type === 'donut' || type === 'waterfall' || type === 'funnel' ? 1 : type === 'dumbbell' ? 2 : 0
  if (exactly && cleaned.length !== exactly) return fatal('shape_mismatch', 'data.series')
  let out = cleaned
  if (out.length > lim.series) {
    R.add('too_many_series', 'data.series')
    out = out.slice(0, lim.series)
  }
  out = out.map((s) => {
    if (type !== 'slope' && s.data.length > lim.points) {
      R.add('too_many_points', `data.series[${s.index}].data`)
      return { ...s, data: s.data.slice(0, lim.points) }
    }
    return s
  })
  if (type === 'slope') {
    const first = out[0]?.data.map((p) => p.label)
    const ok = !!first && first.length === 2 && out.every((s) => s.data.length === 2 && s.data.every((p, i) => p.label === first[i]))
    if (!ok) return fatal('shape_mismatch', 'data.series')
  }
  for (const s of out) {
    for (const p of s.data) {
      if (typeof p.value === 'number' && p.value < 0) {
        if (type === 'pie' || type === 'donut') return fatal('pie_negative', 'data.series')
        if (type === 'funnel') return fatal('shape_mismatch', 'data.series')
      }
    }
  }
  return { series: out.map(({ name, data }) => ({ name, data })) }
}

// the pivot rule of v1 (a repeated cell is summed, a missing one stays null) is kept by delegating to sanitizeChartSeries
function sanitizeMatrix(R: Run, d: Rec, lim: { series: number; points: number }): ChartData {
  const list = seriesList(R, d.series, 'data.series')
  const names = new Set(list.map((s) => s.name))
  if (names.size > lim.series) R.add('too_many_series', 'data.series')
  // a row is its FULL label; a distinct label that truncates to an earlier row's text would be summed into that row by the pivot rule, so its cells
  // are dropped instead (see claim)
  const owners = new Map<string, string>()
  const clean = list.map((s) => ({
    name: s.name,
    data: s.list.flatMap((p, j) => {
      if (!isRec(p)) return []
      const cp = `data.series[${s.index}].data[${j}]`
      unknownKeys(R, p, ['label', 'value'], cp)
      const full = plain(String(p.label ?? ''))
      const label = truncate(full, TEXT_MAX.label)
      if (!claim(owners, label, full)) {
        R.add('unknown_key', cp)
        return []
      }
      if (typeof p.value === 'string') R.add('unknown_key', `${cp}.value`)
      return [{ label, value: num(p.value) }]
    }),
  }))
  if (owners.size > lim.points) R.add('too_many_points', `data.series[${list[0]?.index ?? 0}].data`)
  const out = sanitizeChartSeries('heatmap', clean)
  if (!out) return fatal('shape_mismatch', 'data.series')
  return { series: out as Series[] }
}

function sanitizePoints(R: Run, type: ChartType, d: Rec): ChartData {
  if (!Array.isArray(d.points)) return fatal('shape_mismatch', 'data.points')
  const lim = CHART_LIMITS[type]
  let points: ScatterPoint[] = []
  d.points.forEach((p, i) => {
    const pp = `data.points[${i}]`
    if (!isRec(p)) return R.add('non_finite', pp)
    unknownKeys(R, p, ['x', 'y', 'size', 'label', 'group'], pp)
    const x = num(p.x)
    const y = num(p.y)
    if (x === null || y === null) return dropNum(R, p, pp, ['x', 'y'])
    const pt: ScatterPoint = { x, y }
    if (p.size !== undefined) {
      const size = num(p.size)
      if (size === null || size < 0) R.add(typeof p.size === 'string' ? 'unknown_key' : 'non_finite', `${pp}.size`)
      else pt.size = size
    }
    if (type === 'bubble' && pt.size === undefined) return R.add('non_finite', `${pp}.size`)
    const label = text(R, p.label, TEXT_MAX.label, `${pp}.label`)
    const group = text(R, p.group, TEXT_MAX.name, `${pp}.group`)
    if (label) pt.label = label
    if (group !== undefined) pt.group = group
    points.push(pt)
  })
  const groups: string[] = []
  for (const p of points) if (!groups.includes(p.group ?? '')) groups.push(p.group ?? '')
  if (groups.length > lim.series) {
    R.add('too_many_series', 'data.points')
    const keep = new Set(groups.slice(0, lim.series))
    points = points.filter((p) => keep.has(p.group ?? ''))
  }
  if (points.length > lim.points) {
    R.add('too_many_points', 'data.points')
    points = points.slice(0, lim.points)
  }
  if (!points.length) return fatal('shape_mismatch', 'data.points')
  return { points }
}

function sanitizeDistributions(R: Run, type: ChartType, d: Rec): ChartData {
  if (!Array.isArray(d.distributions)) return fatal('shape_mismatch', 'data.distributions')
  const lim = CHART_LIMITS[type]
  const cap = type === 'histogram' ? MAX_RAW_VALUES : lim.points
  let out: Array<{ name: string; values: number[] }> = []
  d.distributions.forEach((s, i) => {
    const name = isRec(s) ? text(R, s.name, TEXT_MAX.name, `data.distributions[${i}].name`) : undefined
    if (!isRec(s) || name === undefined || !Array.isArray(s.values)) return R.add('unknown_key', `data.distributions[${i}]`)
    unknownKeys(R, s, ['name', 'values'], `data.distributions[${i}]`)
    let values = s.values.map(num).filter((n): n is number => n !== null)
    if (values.length !== s.values.length) R.add(s.values.some((x) => typeof x === 'string') ? 'unknown_key' : 'non_finite', `data.distributions[${i}].values`)
    if (values.length > cap) {
      R.add('too_many_points', `data.distributions[${i}].values`)
      values = values.slice(0, cap)
    }
    if (values.length) out.push({ name, values })
  })
  if (!out.length) return fatal('shape_mismatch', 'data.distributions')
  if (out.length > lim.series) {
    R.add('too_many_series', 'data.distributions')
    out = out.slice(0, lim.series)
  }
  return { distributions: out }
}

function sanitizeSankey(R: Run, d: Rec): ChartData {
  if (!Array.isArray(d.nodes) || !Array.isArray(d.links)) return fatal('shape_mismatch', 'data')
  // links resolve against the FULL node ids; the output id is the truncated one. A node whose truncated id is already taken by a different
  // full id is dropped with every link that names it, so a link can never end up on another node.
  let nodes: Array<{ id: string; label?: string; full: string }> = []
  const owners = new Map<string, string>()
  const seen = new Set<string>()
  d.nodes.forEach((n, i) => {
    const id = isRec(n) ? text(R, n.id, TEXT_MAX.name, `data.nodes[${i}].id`) : undefined
    if (!isRec(n) || !id || typeof n.id !== 'string') return R.add('unknown_key', `data.nodes[${i}]`)
    const full = plain(n.id)
    if (seen.has(full) || !claim(owners, id, full)) return R.add('unknown_key', `data.nodes[${i}]`)
    unknownKeys(R, n, ['id', 'label'], `data.nodes[${i}]`)
    seen.add(full)
    const label = text(R, n.label, TEXT_MAX.label, `data.nodes[${i}].label`)
    nodes.push(label === undefined ? { id, full } : { id, label, full })
  })
  if (nodes.length > MAX_SANKEY_NODES) {
    R.add('too_many_points', 'data.nodes')
    nodes = nodes.slice(0, MAX_SANKEY_NODES)
  }
  const outOf = new Map(nodes.map((n) => [n.full, n.id] as const))
  let links: Array<{ from: string; to: string; value: number }> = []
  d.links.forEach((l, i) => {
    const lp = `data.links[${i}]`
    if (!isRec(l) || typeof l.from !== 'string' || typeof l.to !== 'string') return R.add('unknown_key', lp)
    unknownKeys(R, l, ['from', 'to', 'value'], lp)
    const value = num(l.value)
    if (value === null) return dropNum(R, l, lp, ['value'])
    if (value <= 0) return R.add('non_finite', lp)
    const from = outOf.get(plain(l.from))
    const to = outOf.get(plain(l.to))
    if (from === undefined || to === undefined) return R.add('unknown_label_ref', lp)
    links.push({ from, to, value })
  })
  if (links.length > CHART_LIMITS.sankey.points) {
    R.add('too_many_points', 'data.links')
    links = links.slice(0, CHART_LIMITS.sankey.points)
  }
  if (!links.length) return fatal('shape_mismatch', 'data.links')
  // a cycle (a self-link included) cannot be laid out left to right
  const next = new Map<string, string[]>()
  for (const l of links) next.set(l.from, [...(next.get(l.from) ?? []), l.to])
  const state = new Map<string, 1 | 2>()
  const visit = (n: string): boolean => {
    if (state.get(n) === 2) return false
    if (state.get(n) === 1) return true
    state.set(n, 1)
    for (const m of next.get(n) ?? []) if (visit(m)) return true
    state.set(n, 2)
    return false
  }
  for (const n of next.keys()) if (visit(n)) return fatal('sankey_cycle', 'data.links')
  return { nodes: nodes.map(({ id, label }) => (label === undefined ? { id } : { id, label })), links }
}

function sanitizeItems(R: Run, d: Rec): ChartData {
  if (!Array.isArray(d.items)) return fatal('shape_mismatch', 'data.items')
  const lim = CHART_LIMITS.treemap
  // parents resolve against the FULL labels (see claim): a distinct label that truncates to an earlier one is dropped, never merged into it
  let items: Array<{ label: string; value: number; parent?: string; full: string; fullParent?: string }> = []
  const owners = new Map<string, string>()
  d.items.forEach((it, i) => {
    const ip = `data.items[${i}]`
    const label = isRec(it) ? text(R, it.label, TEXT_MAX.label, `${ip}.label`, true) : undefined
    if (!isRec(it) || !label) return R.add('unknown_key', ip)
    unknownKeys(R, it, ['label', 'value', 'parent'], ip)
    const value = num(it.value)
    if (value === null) return dropNum(R, it, ip, ['value'])
    if (value < 0) return fatal('shape_mismatch', ip)
    const full = plain(typeof it.label === 'number' ? String(it.label) : (it.label as string))
    if (!claim(owners, label, full)) return R.add('unknown_key', ip)
    const parent = text(R, it.parent, TEXT_MAX.label, `${ip}.parent`, true)
    if (parent === undefined) items.push({ label, value, full })
    else items.push({ label, value, parent, full, fullParent: plain(typeof it.parent === 'number' ? String(it.parent) : (it.parent as string)) })
  })
  if (items.length > lim.points) {
    R.add('too_many_points', 'data.items')
    items = items.slice(0, lim.points)
  }
  if (!items.length) return fatal('shape_mismatch', 'data.items')
  const outOf = new Map(items.map((i) => [i.full, i.label] as const))
  const resolved = items.map((it, i): { label: string; value: number; parent?: string } => {
    if (it.fullParent === undefined) return { label: it.label, value: it.value }
    const parent = it.fullParent === it.full ? undefined : outOf.get(it.fullParent)
    if (parent === undefined) {
      R.add('unknown_label_ref', `data.items[${i}].parent`)
      return { label: it.label, value: it.value }
    }
    return { label: it.label, value: it.value, parent }
  })
  items = resolved as typeof items
  const parentOf = new Map<string, string | undefined>()
  for (const it of items) if (!parentOf.has(it.label)) parentOf.set(it.label, it.parent)
  if (items.some((it) => it.parent !== undefined && parentOf.get(it.parent) !== undefined)) return fatal('shape_mismatch', 'data.items') // depth > 2
  return { items: items.map(({ label, value, parent }) => (parent === undefined ? { label, value } : { label, value, parent })) }
}

function finiteList(R: Run, raw: unknown, max: number, path: string): number[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    R.add('unknown_key', path)
    return undefined
  }
  let xs = raw.map(num).filter((n): n is number => n !== null)
  if (xs.length !== raw.length) R.add(raw.some((x) => typeof x === 'string') ? 'unknown_key' : 'non_finite', path)
  if (xs.length > max) {
    R.add('too_many_points', path)
    xs = xs.slice(0, max)
  }
  return xs
}

function sanitizeKpi(R: Run, d: Rec): ChartData {
  const k = d.kpi
  if (!isRec(k)) return fatal('shape_mismatch', 'data.kpi')
  unknownKeys(R, k, ['value', 'label', 'previous', 'target', 'spark'], 'data.kpi')
  const value = num(k.value)
  const label = text(R, k.label, TEXT_MAX.label, 'data.kpi.label')
  if (value === null || label === undefined) return fatal('shape_mismatch', 'data.kpi')
  const out: { value: number; label: string; previous?: number; target?: number; spark?: number[] } = { value, label }
  for (const key of ['previous', 'target'] as const) {
    if (k[key] === undefined) continue
    const n = num(k[key])
    if (n === null) R.add(typeof k[key] === 'string' ? 'unknown_key' : 'non_finite', `data.kpi.${key}`)
    else out[key] = n
  }
  const spark = finiteList(R, k.spark, CHART_LIMITS.kpi.points, 'data.kpi.spark')
  if (spark?.length) out.spark = spark
  return { kpi: out }
}

function sanitizeBullets(R: Run, d: Rec): ChartData {
  if (!Array.isArray(d.bullets)) return fatal('shape_mismatch', 'data.bullets')
  let bullets: Array<{ label: string; value: number; target?: number; ranges?: number[] }> = []
  d.bullets.forEach((b, i) => {
    const bp = `data.bullets[${i}]`
    const label = isRec(b) ? text(R, b.label, TEXT_MAX.label, `${bp}.label`, true) : undefined
    if (!isRec(b) || label === undefined) return R.add('unknown_key', bp)
    unknownKeys(R, b, ['label', 'value', 'target', 'ranges'], bp)
    const value = num(b.value)
    if (value === null) return dropNum(R, b, bp, ['value'])
    const out: { label: string; value: number; target?: number; ranges?: number[] } = { label, value }
    if (b.target !== undefined) {
      const t = num(b.target)
      if (t === null) R.add(typeof b.target === 'string' ? 'unknown_key' : 'non_finite', `${bp}.target`)
      else out.target = t
    }
    const ranges = finiteList(R, b.ranges, 4, `${bp}.ranges`)
    if (ranges?.length) out.ranges = ranges
    bullets.push(out)
  })
  if (bullets.length > CHART_LIMITS.bullet.points) {
    R.add('too_many_points', 'data.bullets')
    bullets = bullets.slice(0, CHART_LIMITS.bullet.points)
  }
  if (!bullets.length) return fatal('shape_mismatch', 'data.bullets')
  return { bullets }
}

function sanitizeGeo(R: Run, type: ChartType, d: Rec): ChartData {
  if (!Array.isArray(d.geo)) return fatal('shape_mismatch', 'data.geo')
  const lim = CHART_LIMITS[type]
  const pairs = type === 'choropleth'
  const rows: unknown[] = []
  const owners = new Map<string, string>() // choropleth keys: a distinct key that truncates to an earlier one would be read as that region
  d.geo.forEach((row, i) => {
    const rp = `data.geo[${i}]`
    if (!Array.isArray(row)) return R.add('non_finite', rp)
    if (pairs) {
      const full = typeof row[0] === 'string' ? plain(row[0]) : undefined
      const key = full === undefined ? undefined : truncate(full, TEXT_MAX.label)
      const value = num(row[1])
      if (!key || full === undefined || value === null || row.length !== 2) return dropNum(R, row, rp, [0, 1])
      if (!claim(owners, key, full)) return R.add('unknown_key', rp)
      rows.push([key, value])
    } else {
      const [lat, lon, value] = [num(row[0]), num(row[1]), num(row[2])]
      if (lat === null || lon === null || value === null || lat < -90 || lat > 90 || lon < -180 || lon > 180 || row.length > 4) return dropNum(R, row, rp, [0, 1, 2])
      const label = typeof row[3] === 'string' ? truncate(plain(row[3]), TEXT_MAX.label) : undefined
      rows.push(label === undefined ? [lat, lon, value] : [lat, lon, value, label])
    }
  })
  if (rows.length > lim.points) {
    R.add('too_many_points', 'data.geo')
    rows.length = lim.points
  }
  if (!rows.length) return fatal('shape_mismatch', 'data.geo')
  return { geo: rows as GeoRows }
}

const DATA_KEYS: Partial<Record<ChartType, readonly string[]>> = {
  scatter: ['points'], bubble: ['points'], box: ['distributions'], histogram: ['distributions', 'series'], treemap: ['items'],
  sankey: ['nodes', 'links'], kpi: ['kpi'], bullet: ['bullets'], choropleth: ['geo'], pointmap: ['geo'],
}

function sanitizeData(R: Run, type: ChartType, d: Rec): ChartData {
  const keys = DATA_KEYS[type] ?? ['series']
  const used = type === 'histogram' ? (own(d, 'distributions') ? ['distributions'] : ['series']) : keys
  unknownKeys(R, d, used, 'data')
  if (!used.some((k) => own(d, k))) return fatal('shape_mismatch', 'data')
  switch (type) {
    case 'scatter': case 'bubble': return sanitizePoints(R, type, d)
    case 'box': return sanitizeDistributions(R, type, d)
    case 'histogram':
      if (own(d, 'distributions')) return sanitizeDistributions(R, type, d)
      return sanitizeHistogramSeries(R, d)
    case 'treemap': return sanitizeItems(R, d)
    case 'sankey': return sanitizeSankey(R, d)
    case 'kpi': return sanitizeKpi(R, d)
    case 'bullet': return sanitizeBullets(R, d)
    case 'choropleth': case 'pointmap': return sanitizeGeo(R, type, d)
    default: return sanitizeSeries(R, type, d)
  }
}

// a pre-binned histogram (the v1 shape): one series of label/value bars
function sanitizeHistogramSeries(R: Run, d: Rec): ChartData {
  const lim = CHART_LIMITS.histogram
  const list = seriesList(R, d.series, 'data.series')
  let out: Series[] = []
  for (const s of list) {
    const data: ValuePoint[] = []
    s.list.forEach((p, j) => {
      const pp = `data.series[${s.index}].data[${j}]`
      const value = isRec(p) ? num(p.value) : null
      if (!isRec(p) || value === null) return isRec(p) ? dropNum(R, p, pp, ['value']) : R.add('non_finite', pp)
      unknownKeys(R, p, ['label', 'value'], pp)
      data.push({ label: text(R, p.label ?? '', TEXT_MAX.label, `${pp}.label`, true) ?? '', value })
    })
    if (data.length > lim.points) {
      R.add('too_many_points', `data.series[${s.index}].data`)
      data.length = lim.points
    }
    if (data.length) out.push({ name: s.name, data })
  }
  if (!out.length) return fatal('shape_mismatch', 'data.series')
  if (out.length > lim.series) {
    R.add('too_many_series', 'data.series')
    out = out.slice(0, lim.series)
  }
  return { series: out }
}

// ---- format -------------------------------------------------------------------------------------------------------------------------------
interface Facts {
  names: string[] // series names, scatter groups, distribution names
  labels: Set<string> // the category labels a ref may name
  values: { x: number[]; y: number[]; y2: (names: Set<string>) => number[] }
}

function factsOf(data: ChartData): Facts {
  const names: string[] = []
  const labels = new Set<string>()
  const x: number[] = []
  const y: number[] = []
  let byName: Array<[string, number[]]> = []
  if ('series' in data) {
    for (const s of data.series) {
      names.push(s.name)
      const vals = s.data.map((p) => p.value).filter((v): v is number => typeof v === 'number')
      y.push(...vals)
      byName.push([s.name, vals])
      for (const p of s.data) labels.add(p.label)
    }
  } else if ('points' in data) {
    for (const p of data.points) {
      x.push(p.x)
      y.push(p.y)
      if (p.group !== undefined && !names.includes(p.group)) names.push(p.group)
      if (p.label) labels.add(p.label)
    }
  } else if ('distributions' in data) {
    for (const s of data.distributions) {
      names.push(s.name)
      labels.add(s.name)
      y.push(...s.values)
    }
  } else if ('items' in data) {
    for (const i of data.items) {
      labels.add(i.label)
      y.push(i.value)
    }
  } else if ('bullets' in data) {
    for (const b of data.bullets) {
      labels.add(b.label)
      y.push(b.value, ...(b.target === undefined ? [] : [b.target]))
    }
  } else if ('nodes' in data) {
    for (const n of data.nodes) {
      labels.add(n.id)
      if (n.label) labels.add(n.label)
    }
    y.push(...data.links.map((l) => l.value))
  } else if ('kpi' in data) {
    y.push(data.kpi.value)
  } else if ('geo' in data) {
    for (const r of data.geo) if (typeof r[0] === 'string') labels.add(r[0])
  }
  byName = byName.slice()
  return { names, labels, values: { x, y, y2: (on) => byName.filter(([n]) => on.has(n)).flatMap(([, v]) => v) } }
}

const NF_STYLES = ['number', 'percent', 'currency', 'compact'] as const
function numberFormat(R: Run, raw: unknown, path: string, locale: string): NumberFormat | undefined {
  if (raw === undefined) return undefined
  const bad = (): undefined => {
    R.add('bad_number_format', path)
    return undefined
  }
  if (!isRec(raw) || Object.keys(raw).some((k) => !['style', 'currency', 'decimals', 'unit'].includes(k))) return bad()
  const out: NumberFormat = {}
  if (raw.style !== undefined) {
    if (typeof raw.style !== 'string' || !(NF_STYLES as readonly string[]).includes(raw.style)) return bad()
    out.style = raw.style as NumberFormat['style']
  }
  if (raw.currency !== undefined) {
    if (typeof raw.currency !== 'string' || !/^[A-Z]{3}$/.test(raw.currency)) return bad()
    out.currency = raw.currency
  }
  if (out.style === 'currency') {
    try {
      new Intl.NumberFormat(locale || 'en', { style: 'currency', currency: out.currency ?? '' })
    } catch {
      return bad()
    }
  }
  if (raw.decimals !== undefined) {
    if (typeof raw.decimals !== 'number' || !Number.isInteger(raw.decimals) || raw.decimals < 0 || raw.decimals > 10) return bad()
    out.decimals = raw.decimals
  }
  if (raw.unit !== undefined) {
    if (typeof raw.unit !== 'string' || raw.unit.length > TEXT_MAX.unit) return bad()
    out.unit = plain(raw.unit)
  }
  return out
}

function localeOk(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 35 || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,4}$/.test(raw)) return false
  try {
    Intl.getCanonicalLocales(raw)
    return true
  } catch {
    return false
  }
}

const AXIS_KEYS = ['title', 'scale', 'min', 'max', 'zero', 'ticks', 'format', 'reverse', 'hidden', 'grid'] as const
interface LogCheck {
  axis: 'x' | 'y' | 'y2'
  path: string
  min?: number
}

function sanitizeAxes(R: Run, raw: unknown, ctx: ValidateContext, logs: LogCheck[]): ChartFormat['axes'] | undefined {
  if (!isRec(raw)) {
    R.add('unknown_key', 'format.axes')
    return undefined
  }
  unknownKeys(R, raw, ['x', 'y', 'y2'], 'format.axes')
  const out: NonNullable<ChartFormat['axes']> = {}
  for (const k of ['x', 'y', 'y2'] as const) {
    if (!own(raw, k)) continue
    const a = raw[k]
    const p = `format.axes.${k}`
    if (!isRec(a)) {
      R.add('unknown_key', p)
      continue
    }
    unknownKeys(R, a, AXIS_KEYS, p)
    const ax: AxisFormat = {}
    for (const key of Object.keys(a)) {
      const kp = `${p}.${key}`
      const v = a[key]
      if (key === 'title') {
        if (v === null) ax.title = null
        else {
          const t = text(R, v, TEXT_MAX.axisTitle, kp)
          if (t === undefined) R.add('unknown_key', kp)
          else ax.title = t
        }
      } else if (key === 'scale') {
        const s = oneOf(R, v, ['linear', 'log'] as const, kp)
        if (s) ax.scale = s
      } else if (key === 'min' || key === 'max') {
        const n = num(v)
        if (n === null) R.add(typeof v === 'string' ? 'unknown_key' : 'non_finite', kp)
        else ax[key] = n
      } else if (key === 'ticks') {
        if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 20) ax.ticks = v
        else R.add('unknown_key', kp)
      } else if (key === 'format') {
        const f = numberFormat(R, v, kp, ctx.locale)
        if (f) ax.format = f
      } else if (key === 'zero' || key === 'reverse' || key === 'hidden' || key === 'grid') {
        const b = bool(R, v, kp)
        if (b !== undefined) ax[key] = b
      }
    }
    if (ax.scale === 'log') logs.push({ axis: k, path: `${p}.scale`, ...(ax.min === undefined ? {} : { min: ax.min }) })
    const kept = pruneObj(ax)
    if (kept) out[k] = kept
  }
  return pruneObj(out)
}

function strList(R: Run, raw: unknown, path: string): unknown[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    R.add('unknown_key', path)
    return undefined
  }
  return raw
}

function sanitizeAnnotations(R: Run, raw: unknown, f: Facts): Annotation[] | undefined {
  const list = strList(R, raw, 'format.annotations')
  if (!list) return undefined
  let items = list
  if (items.length > MAX_ANNOTATIONS) {
    R.add('too_many_annotations', 'format.annotations')
    items = items.slice(0, MAX_ANNOTATIONS)
  }
  const out: Annotation[] = []
  items.forEach((a, i) => {
    const p = `format.annotations[${i}]`
    if (!isRec(a)) return R.add('unknown_key', p)
    const kind = a.kind
    const refOk = (v: unknown): boolean => typeof v !== 'string' || f.labels.has(v)
    if (kind === 'line') {
      unknownKeys(R, a, ['kind', 'axis', 'value', 'label', 'tone'], p)
      const axis = oneOf(R, a.axis, ['x', 'y', 'y2'] as const, `${p}.axis`)
      if (!axis) return
      const stat = a.value === 'mean' || a.value === 'median'
      const n = num(a.value)
      if (typeof a.value === 'string' && !stat && axis !== 'x') return R.add('unknown_key', `${p}.value`)
      if (typeof a.value === 'string' && !stat && !f.labels.has(plain(a.value)) && n === null) return R.add('unknown_label_ref', p)
      const value: number | string | null = stat ? (a.value as string) : n !== null && axis !== 'x' ? n : typeof a.value === 'string' ? plain(a.value) : n
      if (value === null) return R.add('non_finite', `${p}.value`)
      const line: Annotation = { kind: 'line', axis, value }
      const label = text(R, a.label, TEXT_MAX.label, `${p}.label`)
      const tone = oneOf(R, a.tone, ['neutral', 'target', 'alert'] as const, `${p}.tone`)
      if (label !== undefined) line.label = label
      if (tone) line.tone = tone
      out.push(line)
    } else if (kind === 'band') {
      unknownKeys(R, a, ['kind', 'axis', 'from', 'to', 'label', 'tone'], p)
      const axis = oneOf(R, a.axis, ['x', 'y'] as const, `${p}.axis`)
      if (!axis) return
      const ends = [a.from, a.to].map((v) => v)
      if (ends.some((v) => typeof v !== 'string' && num(v) === null)) return R.add('non_finite', p)
      if (ends.some((v) => typeof v === 'string' && (axis === 'y' || !refOk(plain(v))))) return R.add(axis === 'y' ? 'unknown_key' : 'unknown_label_ref', p)
      const [from, to] = ends.map((v) => (typeof v === 'string' ? plain(v) : (num(v) as number))) as [string | number, string | number]
      const band: Annotation = { kind: 'band', axis, from, to }
      const label = text(R, a.label, TEXT_MAX.label, `${p}.label`)
      const tone = oneOf(R, a.tone, ['neutral', 'alert'] as const, `${p}.tone`)
      if (label !== undefined) band.label = label
      if (tone) band.tone = tone
      out.push(band)
    } else if (kind === 'note') {
      unknownKeys(R, a, ['kind', 'at', 'text'], p)
      const t = text(R, a.text, TEXT_MAX.note, `${p}.text`)
      if (t === undefined || !isRec(a.at)) return R.add('unknown_key', p)
      const at = a.at
      if (typeof at.label === 'string') {
        if (!f.labels.has(plain(at.label))) return R.add('unknown_label_ref', p)
        if (at.series !== undefined && (typeof at.series !== 'string' || !f.names.includes(plain(at.series)))) return R.add('unknown_series_ref', p)
        const target: { series?: string; label: string } = { label: plain(at.label) }
        if (typeof at.series === 'string') target.series = plain(at.series)
        out.push({ kind: 'note', at: target, text: t })
      } else {
        const x = num(at.x)
        const y = num(at.y)
        if (x === null || y === null) return R.add('non_finite', p)
        out.push({ kind: 'note', at: { x, y }, text: t })
      }
    } else {
      R.add('unknown_key', p)
    }
  })
  return out.length ? out : undefined
}

const FORMAT_KEYS = [
  'title', 'subtitle', 'source', 'caption', 'orientation', 'stack', 'curve', 'markers', 'axes', 'series', 'labels', 'legend', 'sort', 'highlight',
  'annotations', 'numbers', 'locale', 'color', 'interaction', 'totals', 'bins', 'valueLabel', 'view',
] as const

function sanitizeFormat(R: Run, raw: unknown, data: ChartData, ctx: ValidateContext): ChartFormat | undefined {
  if (raw === undefined) return undefined
  if (!isRec(raw)) {
    R.add('unknown_key', 'format')
    return undefined
  }
  unknownKeys(R, raw, FORMAT_KEYS, 'format')
  const f = factsOf(data)
  const out: ChartFormat = {}
  const logs: LogCheck[] = []
  for (const key of Object.keys(raw)) {
    const v = raw[key]
    const p = `format.${key}`
    switch (key) {
      case 'title': case 'subtitle': case 'source': case 'caption': {
        const t = text(R, v, TEXT_MAX[key], p)
        if (t === undefined) R.add('unknown_key', p)
        else out[key] = t
        break
      }
      case 'valueLabel': {
        const t = text(R, v, TEXT_MAX.label, p)
        if (t === undefined) R.add('unknown_key', p)
        else out.valueLabel = t
        break
      }
      case 'orientation': { const e = oneOf(R, v, ['vertical', 'horizontal'] as const, p); if (e) out.orientation = e; break }
      case 'stack': { const e = oneOf(R, v, ['none', 'stacked', 'percent'] as const, p); if (e) out.stack = e; break }
      case 'curve': { const e = oneOf(R, v, ['linear', 'step'] as const, p); if (e) out.curve = e; break }
      case 'markers': { const e = oneOf(R, v, ['auto', 'none', 'all'] as const, p); if (e) out.markers = e; break }
      case 'view': { const e = oneOf(R, v, ['pivot'] as const, p); if (e) out.view = e; break }
      case 'axes': { const a = sanitizeAxes(R, v, ctx, logs); if (a) out.axes = a; break }
      case 'series': {
        const list = strList(R, v, p)
        if (!list) break
        const kept: Array<{ i: number; s: SeriesFormat }> = []
        list.forEach((e, i) => {
          const ep = `${p}[${i}]`
          if (!isRec(e)) return R.add('unknown_key', ep)
          unknownKeys(R, e, ['name', 'mark', 'axis', 'role', 'dashed'], ep)
          const name = text(R, e.name, TEXT_MAX.name, `${ep}.name`)
          if (name === undefined) return R.add('unknown_key', ep)
          if (!f.names.includes(name)) return R.add('unknown_series_ref', ep)
          const s: SeriesFormat = { name }
          const mark = oneOf(R, e.mark, ['bar', 'line', 'area'] as const, `${ep}.mark`)
          const axis = oneOf(R, e.axis, ['y', 'y2'] as const, `${ep}.axis`)
          const role = oneOf(R, e.role, ['actual', 'forecast', 'target', 'benchmark'] as const, `${ep}.role`)
          const dashed = bool(R, e.dashed, `${ep}.dashed`)
          if (mark) s.mark = mark
          if (axis) s.axis = axis
          if (role) s.role = role
          if (dashed !== undefined) s.dashed = dashed
          kept.push({ i, s })
        })
        // every series on y2 and none on y: the second axis has nothing to be second to, so they move to y
        const onY2 = new Set(kept.filter((k) => k.s.axis === 'y2').map((k) => k.s.name))
        if (onY2.size > 0 && f.names.every((n) => onY2.has(n))) {
          for (const k of kept) {
            if (k.s.axis === 'y2') {
              k.s.axis = 'y'
              R.add('y2_without_y', `${p}[${k.i}].axis`)
            }
          }
        }
        if (kept.length) out.series = kept.map((k) => k.s)
        break
      }
      case 'labels': {
        if (!isRec(v)) { R.add('unknown_key', p); break }
        unknownKeys(R, v, ['show', 'format', 'position'], p)
        const show = oneOf(R, v.show, ['none', 'all', 'last', 'ends', 'max', 'min', 'extremes', 'highlighted'] as const, `${p}.show`)
        if (v.show === undefined) R.add('unknown_key', `${p}.show`)
        const fmt = numberFormat(R, v.format, `${p}.format`, ctx.locale)
        const position = oneOf(R, v.position, ['auto', 'inside', 'outside'] as const, `${p}.position`)
        if (show) out.labels = { show, ...(fmt ? { format: fmt } : {}), ...(position ? { position } : {}) }
        break
      }
      case 'legend': {
        if (!isRec(v)) { R.add('unknown_key', p); break }
        unknownKeys(R, v, ['position'], p)
        const position = oneOf(R, v.position, ['auto', 'none', 'top', 'bottom', 'right', 'direct'] as const, `${p}.position`)
        if (v.position === undefined) R.add('unknown_key', `${p}.position`)
        if (position) out.legend = { position }
        break
      }
      case 'sort': {
        if (!isRec(v)) { R.add('unknown_key', p); break }
        unknownKeys(R, v, ['by', 'order', 'series'], p)
        const by = oneOf(R, v.by, ['value', 'label', 'given'] as const, `${p}.by`)
        if (v.by === undefined) R.add('unknown_key', `${p}.by`)
        const order = oneOf(R, v.order, ['asc', 'desc'] as const, `${p}.order`)
        let series: string | undefined
        if (v.series !== undefined) {
          const s = text(R, v.series, TEXT_MAX.name, `${p}.series`)
          if (s === undefined) R.add('unknown_key', `${p}.series`)
          else if (!f.names.includes(s)) R.add('unknown_series_ref', `${p}.series`)
          else series = s
        }
        if (by) out.sort = { by, ...(order ? { order } : {}), ...(series === undefined ? {} : { series }) }
        break
      }
      case 'highlight': {
        if (!isRec(v)) { R.add('unknown_key', p); break }
        unknownKeys(R, v, ['series', 'points', 'others'], p)
        const h: NonNullable<ChartFormat['highlight']> = {}
        const sl = strList(R, v.series, `${p}.series`)
        if (sl) {
          const kept: string[] = []
          sl.forEach((s, i) => {
            const name = typeof s === 'string' ? plain(s) : undefined
            if (name === undefined) R.add('unknown_key', `${p}.series[${i}]`)
            else if (!f.names.includes(name)) R.add('unknown_series_ref', `${p}.series[${i}]`)
            else kept.push(name)
          })
          if (kept.length) h.series = kept
        }
        const pl = strList(R, v.points, `${p}.points`)
        if (pl) {
          const kept: Array<{ series?: string; label: string }> = []
          pl.forEach((e, i) => {
            const ep = `${p}.points[${i}]`
            if (!isRec(e) || typeof e.label !== 'string') return R.add('unknown_key', ep)
            const label = plain(e.label)
            if (!f.labels.has(label)) return R.add('unknown_label_ref', ep)
            if (e.series !== undefined && (typeof e.series !== 'string' || !f.names.includes(plain(e.series)))) return R.add('unknown_series_ref', ep)
            kept.push(typeof e.series === 'string' ? { series: plain(e.series), label } : { label })
          })
          if (kept.length) h.points = kept
        }
        const others = oneOf(R, v.others, ['muted', 'normal'] as const, `${p}.others`)
        if (others) h.others = others
        const kept = pruneObj(h)
        if (kept) out.highlight = kept
        break
      }
      case 'annotations': { const a = sanitizeAnnotations(R, v, f); if (a) out.annotations = a; break }
      case 'numbers': { const n = numberFormat(R, v, p, ctx.locale); if (n) out.numbers = n; break }
      case 'locale': if (localeOk(v)) out.locale = v; else R.add('bad_number_format', p); break
      case 'color': {
        if (!isRec(v)) { R.add('unknown_key', p); break }
        unknownKeys(R, v, ['scheme', 'bySign'], p)
        const c: NonNullable<ChartFormat['color']> = {}
        const scheme = oneOf(R, v.scheme, ['categorical', 'sequential', 'diverging'] as const, `${p}.scheme`)
        const bySign = bool(R, v.bySign, `${p}.bySign`)
        if (scheme) c.scheme = scheme
        if (bySign !== undefined) c.bySign = bySign
        const kept = pruneObj(c)
        if (kept) out.color = kept
        break
      }
      case 'interaction': {
        if (!isRec(v)) { R.add('unknown_key', p); break }
        unknownKeys(R, v, ['zoom'], p)
        const zoom = oneOf(R, v.zoom, ['auto', 'on', 'off'] as const, `${p}.zoom`)
        if (zoom) out.interaction = { zoom }
        break
      }
      case 'totals': {
        const list = strList(R, v, p)
        if (!list) break
        const kept: string[] = []
        list.slice(0, 30).forEach((t, i) => {
          const label = typeof t === 'string' ? plain(t) : undefined
          if (label === undefined) R.add('unknown_key', `${p}[${i}]`)
          else if (!f.labels.has(label)) R.add('unknown_label_ref', `${p}[${i}]`)
          else kept.push(label)
        })
        if (kept.length) out.totals = kept
        break
      }
      case 'bins': {
        if (typeof v === 'number' && Number.isInteger(v) && v >= 5 && v <= 40) out.bins = v
        else R.add('unknown_key', p)
        break
      }
      default: break // unknown keys were reported above
    }
  }
  // log scales: a value (or a floor) at or below zero has no place on one
  const on2 = new Set((out.series ?? []).filter((s) => s.axis === 'y2').map((s) => s.name))
  for (const l of logs) {
    const vals = l.axis === 'x' ? f.values.x : l.axis === 'y2' ? f.values.y2(on2) : f.values.y
    if ((l.min !== undefined && l.min <= 0) || vals.some((n) => n <= 0)) {
      R.add('log_nonpositive', l.path)
      const ax = out.axes?.[l.axis]
      if (ax) {
        delete ax.scale
        if (!Object.keys(ax).length && out.axes) {
          delete out.axes[l.axis]
          if (!Object.keys(out.axes).length) delete out.axes
        }
      }
    }
  }
  return pruneObj(out)
}

// ---- entry point --------------------------------------------------------------------------------------------------------------------------
const STACKABLE: readonly ChartType[] = ['bar', 'area', 'combo']
const encoder = new TextEncoder()

function fail(R: Run, code: ChartIssueCode, path: string): ChartValidation {
  if (R.issues.length >= MAX_ISSUES) R.issues.length = MAX_ISSUES - 1
  R.issues.push({ code, path })
  return { spec: null, issues: R.issues, fatal: true }
}

/**
 * Validates a model-authored spec. Never throws. `fatal` means nothing renderable is left (the caller shows the data as a table); otherwise
 * `spec` is the model's spec with the parts that cannot render removed, one issue per removal. Mode 1 (`data.ref`) is resolved from
 * `ctx.candidates`; the model's `type` and `format` are kept as given.
 */
export function validateChartSpec(raw: unknown, ctx: ValidateContext): ChartValidation {
  const R = new Run()
  try {
    if (!isRec(raw)) return fail(R, 'shape_mismatch', '')
    let size: number
    try {
      size = encoder.encode(JSON.stringify(raw)).length // UTF-8 bytes, not UTF-16 units
    } catch {
      return fail(R, 'shape_mismatch', '')
    }
    if (size > MAX_RAW_BYTES) return fail(R, 'too_large', '')
    unknownKeys(R, raw, ['v', 'type', 'data', 'format'], '')
    if (raw.v !== undefined && raw.v !== 2) return fail(R, 'shape_mismatch', 'v')
    const type = raw.type
    if (typeof type !== 'string' || !(CHART_TYPES as readonly string[]).includes(type)) return fail(R, 'unknown_type', 'type')
    const t = type as ChartType
    if (!isRec(raw.data)) return fail(R, 'shape_mismatch', 'data')
    let d: Rec = raw.data
    if (own(d, 'ref')) {
      const cand = typeof d.ref === 'string' ? ctx.candidates?.get(d.ref) : undefined
      if (!isRec(cand)) return fail(R, 'shape_mismatch', 'data.ref')
      if (Object.keys(d).length > 1) R.add('unknown_key', 'data')
      d = cand
    }
    const data = sanitizeData(R, t, d)
    const format = sanitizeFormat(R, raw.format, data, ctx)
    if (format?.stack === 'percent' && STACKABLE.includes(t) && 'series' in data && data.series.some((s) => s.data.some((p) => typeof p.value === 'number' && p.value < 0))) {
      return fail(R, 'percent_negative', 'format.stack')
    }
    if ((t === 'choropleth' || t === 'pointmap') && ctx.matchGeo && 'geo' in data) {
      const m = ctx.matchGeo(t, data.geo)
      if (!(m.total > 0) || m.matched / m.total < GEO_MIN_SHARE) return fail(R, 'geo_unmatched', 'data.geo')
    }
    const spec: ChartSpec = { v: 2, type: t, data, ...(format ? { format } : {}) }
    if (encoder.encode(JSON.stringify(spec)).length > MAX_SPEC_BYTES) return fail(R, 'too_large', '')
    return { spec, issues: R.issues, fatal: false }
  } catch (e) {
    if (isFatal(e)) return fail(R, e.code, e.path)
    return fail(R, 'shape_mismatch', '') // a bug here must not break the turn
  }
}

// ---- compatibleTypes ----------------------------------------------------------------------------------------------------------------------
const PIE_MAX_SLICES = 8 // the old chartViews rule

/**
 * The types a data shape can be drawn as (advice for update_chart errors, never applied by the server). For series of label/value points the
 * bar, line, area and pie answers are the old chartViews fit rules: a pie needs one series of non-negative shares, at least two and at most
 * eight; a line or an area needs at least two points.
 */
export function compatibleTypes(data: ChartData): ChartType[] {
  const fits = new Set<ChartType>()
  if ('series' in data) {
    const s = data.series
    const first = s[0]?.data ?? []
    if (s.length) fits.add('bar')
    if (first.length >= 2) (['line', 'area', 'combo'] as const).forEach((t) => fits.add(t))
    const shares = first.every((p) => typeof p.value === 'number' && Number.isFinite(p.value) && p.value >= 0)
    if (s.length === 1 && shares && first.length >= 2 && first.length <= PIE_MAX_SLICES && first.some((p) => (p.value as number) > 0)) {
      fits.add('pie')
      fits.add('donut')
    }
    if (s.length === 1 && first.length >= 2) fits.add('waterfall')
    if (s.length === 1 && first.length >= 2 && shares) fits.add('funnel')
    if (s.length >= 2 && first.length >= 2) fits.add('heatmap')
    if (s.length >= 1 && s.every((x) => x.data.length === 2 && x.data.every((p, i) => p.label === first[i]?.label))) fits.add('slope')
    if (s.length === 2 && first.length >= 1) fits.add('dumbbell')
  } else if ('points' in data) {
    fits.add('scatter')
    if (data.points.length && data.points.every((p) => typeof p.size === 'number' && Number.isFinite(p.size))) fits.add('bubble')
  } else if ('distributions' in data) {
    fits.add('histogram')
    fits.add('box')
  } else if ('nodes' in data) fits.add('sankey')
  else if ('items' in data) fits.add('treemap')
  else if ('kpi' in data) fits.add('kpi')
  else if ('bullets' in data) fits.add('bullet')
  else if ('geo' in data) fits.add(typeof data.geo[0]?.[0] === 'string' ? 'choropleth' : 'pointmap')
  return CHART_TYPES.filter((t) => fits.has(t))
}

// ---- chartDataSignature -------------------------------------------------------------------------------------------------------------------
const FNV_OFFSET = 0xcbf29ce484222325n
const FNV_PRIME = 0x100000001b3n
const MASK64 = 0xffffffffffffffffn

function fnv1a64(s: string): string {
  let h = FNV_OFFSET
  for (const byte of encoder.encode(s)) h = ((h ^ BigInt(byte)) * FNV_PRIME) & MASK64
  return h.toString(16).padStart(16, '0')
}

/**
 * FNV-1a 64 over the chart TYPE and the canonical data, sorted so the row and series order do not matter. The format is NOT part of it: the
 * same data and type with another title is the same chart (the dedupe in extractPrismBlocks); the same data in another type is not.
 */
export function chartDataSignature(spec: ChartSpec): string {
  const d = spec.data
  const t: string[] = []
  const row = (...cells: unknown[]) => t.push(JSON.stringify(cells))
  if ('ref' in d) row('r', d.ref)
  else if ('series' in d) for (const s of d.series) { row('s', s.name); for (const p of s.data) row('v', s.name, p.label, p.value) }
  else if ('points' in d) for (const p of d.points) row('p', p.x, p.y, p.size ?? null, p.label ?? '', p.group ?? '')
  else if ('distributions' in d) for (const s of d.distributions) row('d', s.name, [...s.values].sort((a, b) => a - b))
  else if ('nodes' in d) { for (const n of d.nodes) row('n', n.id, n.label ?? ''); for (const l of d.links) row('l', l.from, l.to, l.value) }
  else if ('items' in d) for (const i of d.items) row('i', i.label, i.value, i.parent ?? '')
  else if ('kpi' in d) row('k', d.kpi.value, d.kpi.label, d.kpi.previous ?? null, d.kpi.target ?? null, d.kpi.spark ?? [])
  else if ('bullets' in d) for (const b of d.bullets) row('b', b.label, b.value, b.target ?? null, b.ranges ?? [])
  else if ('geo' in d) for (const g of d.geo) row('g', ...g)
  t.sort()
  return fnv1a64(`${spec.type}\n${t.join('\n')}`)
}
