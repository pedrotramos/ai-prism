// The text side of a chart: the strings the renderer needs (passed in, so the client uses its catalogs and a server render uses a locale's),
// the text alternative (`describeChart`), the rows behind the chart (`chartRows`, the table view) and the CSV download (`chartToCsv`).
import type { ChartSpec, ChartType } from '../chartSpec.ts'
import type { Series } from '../chartValue.ts'
import { finiteNum, numberFormatter, plain } from './format.ts'

export interface ChartStrings {
  untitled: string
  category: string
  typeNames: Record<string, string>
  summary: string // {type} {title}
  seriesOne: string
  seriesMany: string // {n}
  categoriesOne: string
  categoriesMany: string // {n}
  pointsOne: string
  pointsMany: string // {n}
  highest: string // {label} {value}
  lowest: string // {label} {value}
  kpi: string // {label} {value}
  previous: string // {value}
  target: string // {value}
  flows: string // {nodes} {links}
  mean: string
  median: string
  total: string
  increase: string
  decrease: string
  value: string
  truncated: string // {dropped}: the note of a figure whose rows were cut
  mapBudget: string // {kept} {dropped}: the note under a map that did not fit the deck's room for maps and is its table
}

export const DEFAULT_CHART_STRINGS: ChartStrings = {
  untitled: 'Untitled chart',
  category: 'Category',
  typeNames: {
    bar: 'Bar', line: 'Line', area: 'Area', combo: 'Combo', scatter: 'Scatter', bubble: 'Bubble', histogram: 'Histogram', box: 'Box plot',
    heatmap: 'Heatmap', treemap: 'Treemap', waterfall: 'Waterfall', funnel: 'Funnel', sankey: 'Sankey', pie: 'Pie', donut: 'Donut', kpi: 'KPI',
    bullet: 'Bullet', slope: 'Slope', dumbbell: 'Dumbbell', choropleth: 'Map', pointmap: 'Map',
  },
  summary: '{type} chart: {title}.',
  seriesOne: '1 series',
  seriesMany: '{n} series',
  categoriesOne: '1 category',
  categoriesMany: '{n} categories',
  pointsOne: '1 point',
  pointsMany: '{n} points',
  highest: 'Highest: {label} ({value}).',
  lowest: 'Lowest: {label} ({value}).',
  kpi: '{label}: {value}.',
  previous: 'Previous: {value}.',
  target: 'Target: {value}.',
  flows: '{nodes} nodes, {links} flows.',
  mean: 'Mean',
  median: 'Median',
  total: 'Total',
  increase: 'Increase',
  decrease: 'Decrease',
  value: 'Value',
  truncated: 'Rows beyond the limit not drawn: {dropped}.',
  mapBudget: 'This deck has no more room for maps: the first {kept} rows are shown as a table. Rows not shown: {dropped}.',
}

/** Fills `{name}` placeholders. A replacement is inserted as text (never re-scanned for placeholders). */
export function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m))
}

const typeName = (t: ChartType, S: ChartStrings) => S.typeNames[t] ?? t

interface Point {
  label: string
  value: number
}
function valuePoints(spec: ChartSpec): Point[] {
  const d = spec.data
  const out: Point[] = []
  if ('series' in d) {
    for (const s of d.series) for (const p of s.data) if (finiteNum(p.value)) out.push({ label: p.label, value: p.value })
  } else if ('items' in d) {
    for (const i of d.items) out.push({ label: i.label, value: i.value })
  } else if ('bullets' in d) {
    for (const b of d.bullets) out.push({ label: b.label, value: b.value })
  }
  return out
}

/** The text alternative: the type, the title, the size, the highest and the lowest value. */
export function describeChart(spec: ChartSpec, locale: string, S: ChartStrings): string {
  const f = spec.format
  const loc = f?.locale || locale
  const fmt = numberFormatter(f?.numbers, loc)
  const title = plain(f?.title, 120) || S.untitled
  const parts = [fill(S.summary, { type: typeName(spec.type, S), title })]
  const d = spec.data
  const n = (one: string, many: string, k: number) => (k === 1 ? one : fill(many, { n: k }))
  if ('series' in d) {
    const labels = new Set<string>()
    for (const s of d.series) for (const p of s.data) labels.add(p.label)
    parts.push(`${n(S.seriesOne, S.seriesMany, d.series.length)}, ${n(S.categoriesOne, S.categoriesMany, labels.size)}.`)
  } else if ('points' in d) parts.push(`${n(S.pointsOne, S.pointsMany, d.points.length)}.`)
  else if ('distributions' in d) parts.push(`${n(S.seriesOne, S.seriesMany, d.distributions.length)}.`)
  else if ('nodes' in d) parts.push(fill(S.flows, { nodes: d.nodes.length, links: d.links.length }))
  else if ('items' in d) parts.push(`${n(S.categoriesOne, S.categoriesMany, d.items.length)}.`)
  else if ('bullets' in d) parts.push(`${n(S.categoriesOne, S.categoriesMany, d.bullets.length)}.`)
  else if ('kpi' in d) {
    parts.push(fill(S.kpi, { label: plain(d.kpi.label, 60), value: fmt(d.kpi.value) }))
    if (finiteNum(d.kpi.previous)) parts.push(fill(S.previous, { value: fmt(d.kpi.previous) }))
    if (finiteNum(d.kpi.target)) parts.push(fill(S.target, { value: fmt(d.kpi.target) }))
  }
  const pts = valuePoints(spec)
  if (pts.length > 1 && spec.type !== 'heatmap') {
    let hi = pts[0] as Point
    let lo = pts[0] as Point
    for (const p of pts) {
      if (p.value > hi.value) hi = p
      if (p.value < lo.value) lo = p
    }
    if (hi.value !== lo.value) {
      parts.push(fill(S.highest, { label: plain(hi.label, 60), value: fmt(hi.value) }))
      parts.push(fill(S.lowest, { label: plain(lo.label, 60), value: fmt(lo.value) }))
    }
  }
  return parts.join(' ')
}

export interface ChartRows {
  columns: string[]
  rows: Array<Array<string | number | null>>
}

function seriesRows(series: Series[], category: string): ChartRows {
  const labels: string[] = []
  const seen = new Set<string>()
  for (const s of series) for (const p of s.data) if (!seen.has(p.label)) (seen.add(p.label), labels.push(p.label))
  const maps = series.map((s) => {
    const m = new Map<string, number | null>()
    for (const p of s.data) if (!m.has(p.label)) m.set(p.label, p.value)
    return m
  })
  return { columns: [category, ...series.map((s, i) => s.name || `${i + 1}`)], rows: labels.map((l) => [l, ...maps.map((m) => m.get(l) ?? null)]) }
}

/** The rows behind a chart, as the table view and the CSV show them. Text stays text and numbers stay numbers. */
export function chartRows(spec: ChartSpec, category = 'Category'): ChartRows {
  const d = spec.data
  const ax = spec.format?.axes
  if ('series' in d) return seriesRows(d.series, category)
  if ('points' in d)
    return {
      columns: [typeof ax?.x?.title === 'string' ? ax.x.title : 'x', typeof ax?.y?.title === 'string' ? ax.y.title : 'y', 'group', 'label', 'size'],
      rows: d.points.map((p) => [p.x, p.y, p.group ?? null, p.label ?? null, p.size ?? null]),
    }
  if ('distributions' in d) return { columns: ['name', 'value'], rows: d.distributions.flatMap((s) => s.values.map((v) => [s.name, v] as Array<string | number | null>)) }
  if ('links' in d) {
    const name = new Map(d.nodes.map((n) => [n.id, n.label ?? n.id] as const))
    return { columns: ['from', 'to', 'value'], rows: d.links.map((l) => [name.get(l.from) ?? l.from, name.get(l.to) ?? l.to, l.value]) }
  }
  if ('items' in d) return { columns: ['label', 'value', 'parent'], rows: d.items.map((i) => [i.label, i.value, i.parent ?? null]) }
  if ('kpi' in d) return { columns: ['label', 'value', 'previous', 'target'], rows: [[d.kpi.label, d.kpi.value, d.kpi.previous ?? null, d.kpi.target ?? null]] }
  if ('bullets' in d) return { columns: ['label', 'value', 'target', 'ranges'], rows: d.bullets.map((b) => [b.label, b.value, b.target ?? null, b.ranges ? b.ranges.join(' ') : null]) }
  if ('geo' in d) {
    const pt = spec.type === 'pointmap' // [lat, lng, value, label?] rows; a choropleth's are [region, value]
    return { columns: pt ? ['lat', 'lng', 'value', 'label'] : ['region', 'value'], rows: (d.geo as Array<Array<string | number | undefined>>).map((r) => (pt ? [0, 1, 2, 3] : [0, 1]).map((i) => r[i] ?? null)) }
  }
  return { columns: [], rows: [] }
}

// a text cell that a spreadsheet would run as a formula is defused with a leading apostrophe; numbers are never text
const defuse = (s: string) => (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s)
function csvCell(v: string | number | null): string {
  if (v === null || v === undefined) return ''
  const s = typeof v === 'number' ? String(v) : defuse(plain(v, 400))
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** The chart's data as CSV (CRLF rows). */
export function chartToCsv(spec: ChartSpec): string {
  const { columns, rows } = chartRows(spec)
  return [columns.map((c) => csvCell(c)).join(','), ...rows.map((r) => r.map((c) => csvCell(c)).join(','))].join('\r\n')
}
