// The rows of a spec that cannot be drawn: whatever data shape it had, as bounded label/value series, and the HTML table a deck shows instead.
// Pure; reads raw (unvalidated) model data, so every value is type-checked and capped. Never throws.
import { chartRows } from './chart/describe.ts'
import type { ChartSpec } from './chartSpec.ts'

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v)

const TABLE_SERIES = 12
const TABLE_POINTS = 60
const text = (v: unknown): string => String(v ?? '').slice(0, 60)
const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** The rows of whatever data shape the fatal spec had, as bounded label/value series (what the shell's table view reads). Null: nothing to show. */
export function fatalTableSeries(data: unknown): Array<{ name: string; data: Array<{ label: string; value: number | null }> }> | null {
  if (!isRec(data)) return null
  const one = (name: string, rows: unknown[], label: (r: Rec) => unknown, value: (r: Rec) => unknown) => ({
    name,
    data: rows.filter(isRec).slice(0, TABLE_POINTS).map((r) => ({ label: text(label(r)), value: finite(value(r)) })),
  })
  let out: Array<{ name: string; data: Array<{ label: string; value: number | null }> }> = []
  if (Array.isArray(data.series)) {
    out = data.series.filter(isRec).slice(0, TABLE_SERIES).map((s, i) => one(text(s.name) || `Série ${i + 1}`, Array.isArray(s.data) ? s.data : [], (p) => p.label, (p) => p.value))
  } else if (Array.isArray(data.items)) out = [one('valor', data.items, (r) => r.label, (r) => r.value)]
  else if (Array.isArray(data.bullets)) out = [one('valor', data.bullets, (r) => r.label, (r) => r.value)]
  else if (Array.isArray(data.points)) out = [one('y', data.points, (r) => r.label ?? r.x, (r) => r.y)]
  else if (Array.isArray(data.links)) out = [one('valor', data.links, (r) => `${text(r.from)} → ${text(r.to)}`, (r) => r.value)]
  else if (isRec(data.kpi)) out = [one('valor', [data.kpi], (r) => r.label, (r) => r.value)]
  else if (Array.isArray(data.geo)) {
    out = [{ name: 'valor', data: data.geo.filter(Array.isArray).slice(0, TABLE_POINTS).map((r) => (typeof r[0] === 'string' ? { label: text(r[0]), value: finite(r[1]) } : { label: `${text(r[0])}, ${text(r[1])}`, value: finite(r[2]) })) }]
  }
  out = out.filter((s) => s.data.length)
  return out.length ? out : null
}


const esc = (v: unknown): string => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

/** The table a fatal deck chart becomes: plain markup (an ordinary slide table, so it exports as one), no script, every cell escaped. Null: nothing to show. */
export function fatalTableHtml(data: unknown, title?: string): string | null {
  const series = fatalTableSeries(data)
  if (!series) return null
  const { columns, rows } = chartRows({ v: 2, type: 'bar', data: { series } } as ChartSpec)
  const cell = (tag: string, v: unknown) => `<${tag} style="text-align:${tag === 'th' || typeof v !== 'number' ? 'left' : 'right'};padding:6px 12px;border-bottom:1px solid rgba(127,127,127,.35)">${esc(v)}</${tag}>`
  const cap = title ? `<caption style="text-align:left;font-weight:600;padding:0 0 8px">${esc(title.slice(0, 120))}</caption>` : ''
  return (
    `<table data-prism-chart-table style="width:100%;border-collapse:collapse;font-size:16px">${cap}<thead><tr>${columns.map((c) => cell('th', c)).join('')}</tr></thead>` +
    `<tbody>${rows.map((r) => `<tr>${r.map((c) => cell('td', c)).join('')}</tr>`).join('')}</tbody></table>`
  )
}
