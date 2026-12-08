// validateChartSpec (design-charts.md §R.5, ADR-C9): the host checks that a model-authored spec is RENDERABLE and SAFE, and nothing else.
//
//   remove what cannot render, never substitute: the type, the data order and the marks the model asked for are never changed. A part that cannot
//   render is removed and reported as an issue; a spec that cannot render at all is `fatal` (the caller shows a table with a footnote).
//   issues carry a code and a structural path (`format.highlight.series[1]`), NEVER a label, a value or a key the model chose: that text is
//   data, and an issue is logged.
//
// Pure: no I/O, no clock, never throws (a bug in here is reported as a fatal shape_mismatch, not an exception in the turn).
import {
  CHART_LIMITS, CHART_TYPES, MAX_ANNOTATIONS, MAX_RAW_BYTES, MAX_RAW_VALUES, MAX_SANKEY_NODES, maxSpecBytes, TEXT_MAX,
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
  /** `too_many_points` of a map: how many rows were cut (a count, never a label) */
  dropped?: number
}
/** How many map rows a spec lost to its row cap (0 when none): what the figure's note says. */
export const droppedRows = (issues: readonly ChartIssue[]): number => issues.reduce((n, i) => (i.code === 'too_many_points' && i.dropped ? n + i.dropped : n), 0)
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
  add(code: ChartIssueCode, path: string, dropped?: number): void {
    if (this.issues.length < MAX_ISSUES) this.issues.push(dropped ? { code, path, dropped } : { code, path })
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
 * Identity keys (D44, charts-ch1b-keys.md K0-K7). A key is any model string that something else finds by text. It is matched on its FULL cleaned
 * text (`plain`: nothing else, no trim, no folding) and truncated only in the output:
 *   - the first claim of an output text wins; a later DIFFERENT full key that cuts to it is a collision and its element is removed and reported;
 *   - the same full key again is a repeat: `member` namespaces treat it as the same entity, `unique` ones remove the later element like a collision;
 *   - a reference resolves only when `plain(ref)` is exactly an admitted full key, and is emitted as that key's output text.
 * Nothing is ever retargeted, merged or summed. Admission runs before the series/point slices and the exactly-N checks, so a removed element
 * takes no slot. Downstream code (chartDerive, the pivot, the renderers) may rely on: distinct outputs in a unique namespace, one-to-one
 * output<->full, and every surviving reference equal to a surviving output.
 */
type Admit = { out: string } | 'collision' | 'repeat'
class KeyTable {
  private readonly byFull = new Map<string, string>()
  private readonly byOut = new Map<string, string>()
  readonly cap: number
  readonly repeat: 'unique' | 'member'
  constructor(cap: number, repeat: 'unique' | 'member') {
    this.cap = cap
    this.repeat = repeat
  }
  /** What admit() would answer, without claiming. */
  peek(full: string): Admit {
    const known = this.byFull.get(full)
    if (known !== undefined) return this.repeat === 'unique' ? 'repeat' : { out: known }
    const out = truncate(full, this.cap)
    return this.byOut.has(out) ? 'collision' : { out }
  }
  admit(full: string): Admit {
    const r = this.peek(full)
    if (typeof r !== 'string' && !this.byFull.has(full)) {
      this.byFull.set(full, r.out)
      this.byOut.set(r.out, full)
    }
    return r
  }
  /** The output of the key `ref` names EXACTLY (never its cut text), or undefined. */
  resolve(ref: unknown): string | undefined {
    return typeof ref === 'string' ? this.byFull.get(plain(ref)) : undefined
  }
  has(out: string): boolean {
    return this.byOut.has(out)
  }
  get outs(): string[] {
    return [...this.byOut.keys()]
  }
  /** The same table keeping only the keys whose output is in `outs` (what survived the slices and the removals). */
  subset(outs: Iterable<string>): KeyTable {
    const t = new KeyTable(this.cap, this.repeat)
    for (const out of new Set(outs)) {
      const full = this.byOut.get(out)
      if (full !== undefined) t.admit(full)
    }
    return t
  }
}
/** The surviving key tables of validated data, which every format reference is checked against. */
interface Keys {
  names?: KeyTable // series names, scatter groups, distribution names
  labels?: KeyTable // what a label ref may name: categories, point labels, items, bullets, node ids, geo keys
  labelsOf?: Map<string, KeyTable> // series (or group) output name -> the labels of that series
}
const EMPTY_KEYS: Keys = {}

/** K1: a string is a key; where `numeric`, a finite number is too (String(n)). Anything else is not a key. Two raws that differ only in stripped characters are one key. */
function keyOf(raw: unknown, numeric = false): string | undefined {
  const s = typeof raw === 'string' ? raw : numeric && typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : undefined
  return s === undefined ? undefined : plain(s)
}
/** Reports a text_too_long for `full` over the cap (the check text() makes on a field). */
function overCap(R: Run, full: string, max: number, path: string): void {
  if (full.length > max) R.add('text_too_long', path)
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

/** What every sanitizer returns: the data that survived, and the key tables of what survived (format references resolve against them). */
interface Sanitized {
  data: ChartData
  keys: Keys
}
interface SeriesIn {
  name: string // the output name (cut)
  full: string // the key
  list: unknown[]
  index: number
}

function seriesList(R: Run, raw: unknown, path: string): SeriesIn[] {
  if (!Array.isArray(raw)) return fatal('shape_mismatch', path)
  const out: SeriesIn[] = []
  raw.forEach((s, index) => {
    const name = isRec(s) ? text(R, s.name, TEXT_MAX.name, `${path}[${index}].name`) : undefined
    if (!isRec(s) || name === undefined || !Array.isArray(s.data)) R.add('unknown_key', `${path}[${index}]`)
    else {
      unknownKeys(R, s, ['name', 'data'], `${path}[${index}]`)
      out.push({ name, full: plain(s.name as string), list: s.data, index })
    }
  })
  return out
}

/** K-04: a category label is admitted chart-wide (a different key that cuts alike is a collision) and once per series (an exact repeat has no second slot). */
function admitLabel(R: Run, chart: KeyTable, local: KeyTable, full: string, path: string): string | undefined {
  const c = chart.peek(full)
  if (c === 'collision' || local.peek(full) === 'repeat' || typeof c === 'string') {
    R.add('unknown_key', path)
    return undefined
  }
  chart.admit(full)
  local.admit(full)
  return c.out
}

interface Cleaned extends Series {
  index: number
  local: KeyTable
}
/** The key tables of the series family, cut down to the series and points that survived. */
function seriesKeys(names: KeyTable, cats: KeyTable, out: Array<{ name: string; data: ValuePoint[]; local: KeyTable }>): Keys {
  return {
    names: names.subset(out.map((s) => s.name)),
    labels: cats.subset(out.flatMap((s) => s.data.map((p) => p.label))),
    labelsOf: new Map(out.map((s) => [s.name, s.local.subset(s.data.map((p) => p.label))] as const)),
  }
}

function sanitizeSeries(R: Run, type: ChartType, d: Rec): Sanitized {
  const lim = CHART_LIMITS[type]
  if (type === 'heatmap') return sanitizeMatrix(R, d, lim)
  const list = seriesList(R, d.series, 'data.series')
  const names = new KeyTable(TEXT_MAX.name, 'unique')
  const cats = new KeyTable(TEXT_MAX.label, 'member')
  const cleaned: Cleaned[] = []
  for (const s of list) {
    if (typeof names.peek(s.full) === 'string') { // a colliding or repeated name: the series goes with its points, before anything counts it
      R.add('unknown_key', `data.series[${s.index}]`)
      continue
    }
    const local = new KeyTable(TEXT_MAX.label, 'unique')
    const data: ValuePoint[] = []
    s.list.forEach((p, j) => {
      const pp = `data.series[${s.index}].data[${j}]`
      if (!isRec(p)) return R.add('non_finite', pp)
      unknownKeys(R, p, ['label', 'value'], pp)
      const full = keyOf(p.label === undefined ? '' : p.label, true) // absent is the empty key; an explicit null is not a key
      if (full === undefined) return R.add('unknown_key', pp) // a label that is not a key removes the point
      const value = num(p.value)
      const gap = p.value === null && GAP_TYPES.includes(type)
      if (value === null && !gap) return dropNum(R, p, pp, ['value'])
      overCap(R, full, TEXT_MAX.label, `${pp}.label`)
      const label = admitLabel(R, cats, local, full, pp)
      if (label !== undefined) data.push({ label, value })
    })
    if (!data.length) R.add('non_finite', `data.series[${s.index}]`)
    else {
      names.admit(s.full)
      cleaned.push({ name: s.name, data, index: s.index, local })
    }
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
  return { data: { series: out.map(({ name, data }) => ({ name, data })) }, keys: seriesKeys(names, cats, out) }
}

// the pivot rule of v1 (a repeated cell is summed, a missing one stays null) is kept by delegating to sanitizeChartSeries. A column and a row are
// both `member` keys: the SAME full key is one column/row (summed), a DIFFERENT full key that cuts alike is removed (column: the whole series; row: the cell)
function sanitizeMatrix(R: Run, d: Rec, lim: { series: number; points: number }): Sanitized {
  const list = seriesList(R, d.series, 'data.series')
  const cols = new KeyTable(TEXT_MAX.name, 'member')
  const rows = new KeyTable(TEXT_MAX.label, 'member')
  const clean: Array<{ name: string; data: ValuePoint[] }> = []
  for (const s of list) {
    if (cols.peek(s.full) === 'collision') {
      R.add('unknown_key', `data.series[${s.index}]`)
      continue
    }
    const data = s.list.flatMap((p, j): ValuePoint[] => {
      if (!isRec(p)) return []
      const cp = `data.series[${s.index}].data[${j}]`
      unknownKeys(R, p, ['label', 'value'], cp)
      const full = keyOf(p.label === undefined ? '' : p.label, true) // absent is the empty key; an explicit null is not a key
      if (full === undefined) {
        R.add('unknown_key', cp)
        return []
      }
      overCap(R, full, TEXT_MAX.label, `${cp}.label`)
      const row = rows.admit(full)
      if (typeof row === 'string') {
        R.add('unknown_key', cp)
        return []
      }
      if (typeof p.value === 'string') R.add('unknown_key', `${cp}.value`)
      return [{ label: row.out, value: num(p.value) }]
    })
    cols.admit(s.full)
    clean.push({ name: s.name, data })
  }
  if (cols.outs.length > lim.series) R.add('too_many_series', 'data.series')
  if (rows.outs.length > lim.points) R.add('too_many_points', `data.series[${list[0]?.index ?? 0}].data`)
  const out = sanitizeChartSeries('heatmap', clean)
  if (!out) return fatal('shape_mismatch', 'data.series')
  return {
    data: { series: out as Series[] },
    keys: {
      names: cols.subset(out.map((s) => s.name)),
      labels: rows.subset(out.flatMap((s) => s.data.map((p) => p.label))),
      labelsOf: new Map(out.map((s) => [s.name, rows.subset(s.data.map((p) => p.label))] as const)), // the pivot gives every column every row
    },
  }
}

function sanitizePoints(R: Run, type: ChartType, d: Rec): Sanitized {
  if (!Array.isArray(d.points)) return fatal('shape_mismatch', 'data.points')
  const lim = CHART_LIMITS[type]
  const groupsT = new KeyTable(TEXT_MAX.name, 'member')
  const labelsT = new KeyTable(TEXT_MAX.label, 'member')
  interface Kept { pt: ScatterPoint; gfull?: string; lfull?: string }
  let points: Kept[] = []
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
    // K-06: a group is a key; "" is the same as an absent group. A different key that cuts to a taken group removes the POINT (it cannot join another group)
    const gfull = p.group === undefined ? undefined : keyOf(p.group)
    if (p.group !== undefined && gfull === undefined) return R.add('unknown_key', `${pp}.group`)
    if (gfull) {
      overCap(R, gfull, TEXT_MAX.name, `${pp}.group`)
      const g = groupsT.peek(gfull)
      if (typeof g === 'string') return R.add('unknown_key', pp)
      pt.group = g.out
    }
    // K-07: a point label is a key too (a reference targets it); a collision drops only the LABEL, the point stays
    let lfull: string | undefined
    const lraw = p.label === undefined ? undefined : keyOf(p.label)
    if (p.label !== undefined && lraw === undefined) R.add('unknown_key', `${pp}.label`)
    else if (lraw !== undefined) { // '' is a key too
      overCap(R, lraw, TEXT_MAX.label, `${pp}.label`)
      const l = labelsT.peek(lraw)
      if (typeof l === 'string') R.add('unknown_key', `${pp}.label`)
      else {
        pt.label = l.out
        lfull = lraw
        labelsT.admit(lraw)
      }
    }
    if (gfull) groupsT.admit(gfull)
    points.push({ pt, ...(gfull ? { gfull } : {}), ...(lfull !== undefined ? { lfull } : {}) })
  })
  const groups: string[] = []
  for (const { pt } of points) if (!groups.includes(pt.group ?? '')) groups.push(pt.group ?? '')
  if (groups.length > lim.series) {
    R.add('too_many_series', 'data.points')
    const keep = new Set(groups.slice(0, lim.series))
    points = points.filter(({ pt }) => keep.has(pt.group ?? ''))
  }
  if (points.length > lim.points) {
    R.add('too_many_points', 'data.points')
    points = points.slice(0, lim.points)
  }
  if (!points.length) return fatal('shape_mismatch', 'data.points')
  const labelsOf = new Map<string, KeyTable>()
  for (const { pt, gfull, lfull } of points) {
    if (gfull === undefined || pt.group === undefined) continue
    const t = labelsOf.get(pt.group) ?? new KeyTable(TEXT_MAX.label, 'member') // a group without labelled points still owns an (empty) table
    if (lfull !== undefined) t.admit(lfull)
    labelsOf.set(pt.group, t)
  }
  return {
    data: { points: points.map(({ pt }) => pt) },
    keys: {
      names: groupsT.subset(points.flatMap(({ pt }) => (pt.group === undefined ? [] : [pt.group]))),
      labels: labelsT.subset(points.flatMap(({ pt }) => (pt.label === undefined ? [] : [pt.label]))),
      labelsOf,
    },
  }
}

function sanitizeDistributions(R: Run, type: ChartType, d: Rec): Sanitized {
  if (!Array.isArray(d.distributions)) return fatal('shape_mismatch', 'data.distributions')
  const lim = CHART_LIMITS[type]
  const cap = type === 'histogram' ? MAX_RAW_VALUES : lim.points
  const names = new KeyTable(TEXT_MAX.name, 'unique') // K-08: a distribution name is its category, so it is unique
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
    if (!values.length) return
    if (typeof names.admit(plain(s.name as string)) === 'string') return R.add('unknown_key', `data.distributions[${i}]`)
    out.push({ name, values })
  })
  if (!out.length) return fatal('shape_mismatch', 'data.distributions')
  if (out.length > lim.series) {
    R.add('too_many_series', 'data.distributions')
    out = out.slice(0, lim.series)
  }
  const kept = names.subset(out.map((s) => s.name))
  return { data: { distributions: out }, keys: { names: kept, labels: kept } }
}

function sanitizeSankey(R: Run, d: Rec): Sanitized {
  if (!Array.isArray(d.nodes) || !Array.isArray(d.links)) return fatal('shape_mismatch', 'data')
  // K-09: a node id is unique; links resolve against the FULL ids, so a link can never end up on another node
  const ids = new KeyTable(TEXT_MAX.name, 'unique')
  let nodes: Array<{ id: string; label?: string }> = []
  d.nodes.forEach((n, i) => {
    const id = isRec(n) ? text(R, n.id, TEXT_MAX.name, `data.nodes[${i}].id`) : undefined
    if (!isRec(n) || !id || typeof n.id !== 'string') return R.add('unknown_key', `data.nodes[${i}]`)
    if (typeof ids.admit(plain(n.id)) === 'string') return R.add('unknown_key', `data.nodes[${i}]`)
    unknownKeys(R, n, ['id', 'label'], `data.nodes[${i}]`)
    const label = text(R, n.label, TEXT_MAX.label, `data.nodes[${i}].label`)
    nodes.push(label === undefined ? { id } : { id, label })
  })
  if (nodes.length > MAX_SANKEY_NODES) {
    R.add('too_many_points', 'data.nodes')
    nodes = nodes.slice(0, MAX_SANKEY_NODES)
  }
  const live = ids.subset(nodes.map((n) => n.id))
  let links: Array<{ from: string; to: string; value: number }> = []
  d.links.forEach((l, i) => {
    const lp = `data.links[${i}]`
    if (!isRec(l) || typeof l.from !== 'string' || typeof l.to !== 'string') return R.add('unknown_key', lp)
    unknownKeys(R, l, ['from', 'to', 'value'], lp)
    const value = num(l.value)
    if (value === null) return dropNum(R, l, lp, ['value'])
    if (value <= 0) return R.add('non_finite', lp)
    const from = live.resolve(l.from)
    const to = live.resolve(l.to)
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
  // K-10: a reference names a node by its ID; a node label is display text and is never a reference target
  return { data: { nodes: nodes.map(({ id, label }) => (label === undefined ? { id } : { id, label })), links }, keys: { labels: live } }
}

function sanitizeItems(R: Run, d: Rec): Sanitized {
  if (!Array.isArray(d.items)) return fatal('shape_mismatch', 'data.items')
  const lim = CHART_LIMITS.treemap
  // K-11: every label is one chart-wide namespace (a different key that cuts alike is removed); a ROOT is unique; a child is unique under its parent
  // (the same child label under two parents is two items); a parent resolves against the ROOTS, on the full label
  const all = new KeyTable(TEXT_MAX.label, 'member')
  const roots = new KeyTable(TEXT_MAX.label, 'unique')
  interface Adm { i: number; label: string; full: string; value: number; pfull?: string }
  let adm: Adm[] = []
  d.items.forEach((it, i) => {
    const ip = `data.items[${i}]`
    const full = isRec(it) ? keyOf(it.label, true) : undefined
    if (!isRec(it) || !full) return R.add('unknown_key', ip)
    overCap(R, full, TEXT_MAX.label, `${ip}.label`)
    unknownKeys(R, it, ['label', 'value', 'parent'], ip)
    const value = num(it.value)
    if (value === null) return dropNum(R, it, ip, ['value'])
    if (value < 0) return fatal('shape_mismatch', ip)
    const a = all.peek(full)
    if (a === 'collision') return R.add('unknown_key', ip)
    const pfull = it.parent === undefined ? undefined : keyOf(it.parent, true)
    if (it.parent !== undefined && pfull === undefined) return R.add('unknown_key', `${ip}.parent`) // a parent that is not a key removes the item
    if (pfull !== undefined) overCap(R, pfull, TEXT_MAX.label, `${ip}.parent`)
    if (pfull === undefined) {
      if (typeof roots.admit(full) === 'string') return R.add('unknown_key', ip)
    }
    all.admit(full)
    adm.push({ i, label: (a as { out: string }).out, full, value, ...(pfull === undefined ? {} : { pfull }) })
  })
  if (adm.length > lim.points) {
    R.add('too_many_points', 'data.items')
    adm = adm.slice(0, lim.points)
  }
  if (!adm.length) return fatal('shape_mismatch', 'data.items')
  const live = roots.subset(adm.filter((x) => x.pfull === undefined).map((x) => x.label))
  const declaredChildren = new Set(adm.filter((x) => x.pfull !== undefined).map((x) => x.full))
  const children = new Map<string, KeyTable>() // parent output -> its children
  const demoted = new Set<string>() // a child whose parent did not resolve is kept top-level (as before); it must still be unique among the top level
  const out: Array<{ label: string; value: number; parent?: string }> = []
  for (const it of adm) {
    if (it.pfull === undefined) {
      out.push({ label: it.label, value: it.value })
      continue
    }
    const parent = it.pfull === it.full ? undefined : live.resolve(it.pfull)
    if (parent === undefined) {
      if (it.pfull !== it.full && declaredChildren.has(it.pfull)) return fatal('shape_mismatch', 'data.items') // depth > 2: the parent is itself a child
      R.add('unknown_label_ref', `data.items[${it.i}].parent`)
      if (live.peek(it.full) === 'repeat' || demoted.has(it.full)) {
        R.add('unknown_key', `data.items[${it.i}]`)
        continue
      }
      demoted.add(it.full)
      out.push({ label: it.label, value: it.value })
      continue
    }
    const siblings = children.get(parent) ?? new KeyTable(TEXT_MAX.label, 'unique')
    if (typeof siblings.admit(it.full) === 'string') {
      R.add('unknown_key', `data.items[${it.i}]`)
      continue
    }
    children.set(parent, siblings)
    out.push({ label: it.label, value: it.value, parent })
  }
  return { data: { items: out }, keys: { labels: all.subset(out.map((x) => x.label)) } }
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

function sanitizeBullets(R: Run, d: Rec): Sanitized {
  if (!Array.isArray(d.bullets)) return fatal('shape_mismatch', 'data.bullets')
  const labels = new KeyTable(TEXT_MAX.label, 'unique') // K-14: a bullet label is its category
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
    if (typeof labels.admit(keyOf(b.label, true) as string) === 'string') return R.add('unknown_key', bp)
    bullets.push(out)
  })
  if (bullets.length > CHART_LIMITS.bullet.points) {
    R.add('too_many_points', 'data.bullets')
    bullets = bullets.slice(0, CHART_LIMITS.bullet.points)
  }
  if (!bullets.length) return fatal('shape_mismatch', 'data.bullets')
  return { data: { bullets }, keys: { labels: labels.subset(bullets.map((x) => x.label)) } }
}

function sanitizeGeo(R: Run, type: ChartType, d: Rec): Sanitized {
  if (!Array.isArray(d.geo)) return fatal('shape_mismatch', 'data.geo')
  const lim = CHART_LIMITS[type]
  const pairs = type === 'choropleth'
  const rows: unknown[] = []
  const regions = new KeyTable(TEXT_MAX.label, 'unique') // K-12: one row per region key
  d.geo.forEach((row, i) => {
    const rp = `data.geo[${i}]`
    if (!Array.isArray(row)) return R.add('non_finite', rp)
    if (pairs) {
      const full = keyOf(row[0])
      if (!full) return R.add('unknown_key', rp) // not a key (or an empty one): a region needs a name
      overCap(R, full, TEXT_MAX.label, `${rp}[0]`)
      const value = num(row[1])
      if (value === null || row.length !== 2) return dropNum(R, row, rp, [0, 1])
      const key = regions.admit(full)
      if (typeof key === 'string') return R.add('unknown_key', rp)
      rows.push([key.out, value])
    } else {
      const [lat, lon, value] = [num(row[0]), num(row[1]), num(row[2])]
      if (lat === null || lon === null || value === null || lat < -90 || lat > 90 || lon < -180 || lon > 180 || row.length > 4) return dropNum(R, row, rp, [0, 1, 2])
      const label = typeof row[3] === 'string' ? truncate(plain(row[3]), TEXT_MAX.label) : undefined // a display label, not a key
      rows.push(label === undefined ? [lat, lon, value] : [lat, lon, value, label])
    }
  })
  if (rows.length > lim.points) {
    R.add('too_many_points', 'data.geo', rows.length - lim.points) // never silent: the count reaches the figure (server/chartBlock.ts, server/deckCharts.ts)
    rows.length = lim.points
  }
  if (!rows.length) return fatal('shape_mismatch', 'data.geo')
  const keys: Keys = pairs ? { labels: regions.subset((rows as Array<[string, number]>).map((r) => r[0])) } : EMPTY_KEYS
  return { data: { geo: rows as GeoRows }, keys }
}

const DATA_KEYS: Partial<Record<ChartType, readonly string[]>> = {
  scatter: ['points'], bubble: ['points'], box: ['distributions'], histogram: ['distributions', 'series'], treemap: ['items'],
  sankey: ['nodes', 'links'], kpi: ['kpi'], bullet: ['bullets'], choropleth: ['geo'], pointmap: ['geo'],
}

function sanitizeData(R: Run, type: ChartType, d: Rec): Sanitized {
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
    case 'kpi': return { data: sanitizeKpi(R, d), keys: EMPTY_KEYS }
    case 'bullet': return sanitizeBullets(R, d)
    case 'choropleth': case 'pointmap': return sanitizeGeo(R, type, d)
    default: return sanitizeSeries(R, type, d)
  }
}

// a pre-binned histogram (the v1 shape): one series of label/value bars
function sanitizeHistogramSeries(R: Run, d: Rec): Sanitized {
  const lim = CHART_LIMITS.histogram
  const list = seriesList(R, d.series, 'data.series')
  const names = new KeyTable(TEXT_MAX.name, 'unique')
  const cats = new KeyTable(TEXT_MAX.label, 'member')
  let out: Array<{ name: string; data: ValuePoint[]; local: KeyTable }> = []
  for (const s of list) {
    if (typeof names.peek(s.full) === 'string') {
      R.add('unknown_key', `data.series[${s.index}]`)
      continue
    }
    const local = new KeyTable(TEXT_MAX.label, 'unique')
    const data: ValuePoint[] = []
    s.list.forEach((p, j) => {
      const pp = `data.series[${s.index}].data[${j}]`
      if (!isRec(p)) return R.add('non_finite', pp)
      unknownKeys(R, p, ['label', 'value'], pp)
      const full = keyOf(p.label === undefined ? '' : p.label, true) // absent is the empty key; an explicit null is not a key
      if (full === undefined) return R.add('unknown_key', pp) // a label that is not a key removes the point
      const value = num(p.value)
      if (value === null) return dropNum(R, p, pp, ['value'])
      overCap(R, full, TEXT_MAX.label, `${pp}.label`)
      const label = admitLabel(R, cats, local, full, pp)
      if (label !== undefined) data.push({ label, value })
    })
    if (data.length > lim.points) {
      R.add('too_many_points', `data.series[${s.index}].data`)
      data.length = lim.points
    }
    if (data.length) {
      names.admit(s.full)
      out.push({ name: s.name, data, local })
    }
  }
  if (!out.length) return fatal('shape_mismatch', 'data.series')
  if (out.length > lim.series) {
    R.add('too_many_series', 'data.series')
    out = out.slice(0, lim.series)
  }
  return { data: { series: out.map(({ name, data }) => ({ name, data })) }, keys: seriesKeys(names, cats, out) }
}

// ---- format -------------------------------------------------------------------------------------------------------------------------------
interface Facts {
  keys: Keys // the surviving key tables: every reference resolves against them (K4), never against output text
  values: { x: number[]; y: number[]; y2: (names: Set<string>) => number[] }
}

/** The numbers the log-scale check needs. The identities come from `keys` (built by the sanitizers), not from the truncated output strings. */
function factsOf(data: ChartData, keys: Keys): Facts {
  const x: number[] = []
  const y: number[] = []
  const byName: Array<[string, number[]]> = [] // keyed by the output name, which is unique (K-01)
  if ('series' in data) {
    for (const s of data.series) {
      const vals = s.data.map((p) => p.value).filter((v): v is number => typeof v === 'number')
      y.push(...vals)
      byName.push([s.name, vals])
    }
  } else if ('points' in data) {
    for (const p of data.points) {
      x.push(p.x)
      y.push(p.y)
    }
  } else if ('distributions' in data) {
    for (const s of data.distributions) y.push(...s.values)
  } else if ('items' in data) {
    for (const i of data.items) y.push(i.value)
  } else if ('bullets' in data) {
    for (const b of data.bullets) y.push(b.value, ...(b.target === undefined ? [] : [b.target]))
  } else if ('nodes' in data) {
    y.push(...data.links.map((l) => l.value))
  } else if ('kpi' in data) {
    y.push(data.kpi.value)
  }
  return { keys, values: { x, y, y2: (on) => byName.filter(([n]) => on.has(n)).flatMap(([, v]) => v) } }
}

type Pair = { series?: string; label: string } | 'unknown_label_ref' | 'unknown_series_ref'
/** A `{series?, label}` reference (highlight.points, note.at): both resolve on full keys, and with a series the label must exist in THAT series. */
function resolvePair(k: Keys, label: unknown, series: unknown): Pair {
  const l = k.labels?.resolve(label)
  if (l === undefined) return 'unknown_label_ref'
  if (series === undefined) return { label: l }
  const s = k.names?.resolve(series)
  if (s === undefined) return 'unknown_series_ref'
  const inSeries = k.labelsOf?.get(s) // a series without a label table owns no labels: the scoped label is unresolved
  if (inSeries === undefined || inSeries.resolve(label) === undefined) return 'unknown_label_ref'
  return { series: s, label: l }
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
    if (kind === 'line') {
      unknownKeys(R, a, ['kind', 'axis', 'value', 'label', 'tone'], p)
      const axis = oneOf(R, a.axis, ['x', 'y', 'y2'] as const, `${p}.axis`)
      if (!axis) return
      const stat = a.value === 'mean' || a.value === 'median'
      const n = num(a.value)
      if (typeof a.value === 'string' && !stat && axis !== 'x') return R.add('unknown_key', `${p}.value`)
      const ref = typeof a.value === 'string' && !stat ? f.keys.labels?.resolve(a.value) : undefined // R-07: the full label, emitted as its output
      if (typeof a.value === 'string' && !stat && ref === undefined && n === null) return R.add('unknown_label_ref', p)
      const value: number | string | null | undefined = stat ? (a.value as string) : n !== null && axis !== 'x' ? n : typeof a.value === 'string' ? ref : n
      if (value === null || value === undefined) return R.add('non_finite', `${p}.value`)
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
      if (ends.some((v) => typeof v === 'string') && axis === 'y') return R.add('unknown_key', p)
      const resolved = ends.map((v) => (typeof v === 'string' ? f.keys.labels?.resolve(v) : (num(v) as number))) // R-08: both ends on full labels
      if (resolved.some((v) => v === undefined)) return R.add('unknown_label_ref', p)
      const [from, to] = resolved as [string | number, string | number]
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
        const target = resolvePair(f.keys, at.label, at.series) // R-09
        if (typeof target === 'string') return R.add(target, p)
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

function sanitizeFormat(R: Run, raw: unknown, data: ChartData, keys: Keys, ctx: ValidateContext): ChartFormat | undefined {
  if (raw === undefined) return undefined
  if (!isRec(raw)) {
    R.add('unknown_key', 'format')
    return undefined
  }
  unknownKeys(R, raw, FORMAT_KEYS, 'format')
  const f = factsOf(data, keys)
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
        const styled = new Set<string>() // one SeriesFormat per series
        list.forEach((e, i) => {
          const ep = `${p}[${i}]`
          if (!isRec(e)) return R.add('unknown_key', ep)
          unknownKeys(R, e, ['name', 'mark', 'axis', 'role', 'dashed'], ep)
          if (typeof e.name !== 'string') return R.add('unknown_key', ep)
          const name = f.keys.names?.resolve(e.name) // R-02: the full series name, emitted as its output
          if (name === undefined) return R.add('unknown_series_ref', ep)
          if (styled.has(name)) return R.add('unknown_key', ep)
          styled.add(name)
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
        if (onY2.size > 0 && (f.keys.names?.outs ?? []).every((n) => onY2.has(n))) {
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
          if (typeof v.series !== 'string') R.add('unknown_key', `${p}.series`)
          else {
            const s = f.keys.names?.resolve(v.series) // R-04
            if (s === undefined) R.add('unknown_series_ref', `${p}.series`)
            else series = s
          }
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
            if (typeof s !== 'string') return R.add('unknown_key', `${p}.series[${i}]`)
            const name = f.keys.names?.resolve(s) // R-05: the full name; the list is a set, so a repeat collapses
            if (name === undefined) R.add('unknown_series_ref', `${p}.series[${i}]`)
            else if (!kept.includes(name)) kept.push(name)
          })
          if (kept.length) h.series = kept
        }
        const pl = strList(R, v.points, `${p}.points`)
        if (pl) {
          const kept: Array<{ series?: string; label: string }> = []
          pl.forEach((e, i) => {
            const ep = `${p}.points[${i}]`
            if (!isRec(e) || typeof e.label !== 'string') return R.add('unknown_key', ep)
            const target = resolvePair(f.keys, e.label, e.series) // R-06
            if (typeof target === 'string') return R.add(target, ep)
            kept.push(target)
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
          if (typeof t !== 'string') return R.add('unknown_key', `${p}[${i}]`)
          const label = f.keys.labels?.resolve(t) // R-10: the full label, emitted as its output
          if (label === undefined) R.add('unknown_label_ref', `${p}[${i}]`)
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
    const { data, keys } = sanitizeData(R, t, d)
    const format = sanitizeFormat(R, raw.format, data, keys, ctx)
    if (format?.stack === 'percent' && STACKABLE.includes(t) && 'series' in data && data.series.some((s) => s.data.some((p) => typeof p.value === 'number' && p.value < 0))) {
      return fail(R, 'percent_negative', 'format.stack')
    }
    if ((t === 'choropleth' || t === 'pointmap') && ctx.matchGeo && 'geo' in data) {
      const m = ctx.matchGeo(t, data.geo)
      if (!(m.total > 0) || m.matched / m.total < GEO_MIN_SHARE) return fail(R, 'geo_unmatched', 'data.geo')
    }
    const spec: ChartSpec = { v: 2, type: t, data, ...(format ? { format } : {}) }
    if (encoder.encode(JSON.stringify(spec)).length > maxSpecBytes(spec.type)) return fail(R, 'too_large', '')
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
 * It hashes the OUTPUT keys: two inputs that differ only after the 60th unit render identically, so treating them as one chart is correct.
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
