// The OOXML chart compiler for .xlsx (design-charts §R.13, ADR-C11, CH7): a chart spec v2 becomes a NATIVE Excel chart part that the user can edit.
//
//   exportPlan(spec, 'xlsx')  what the workbook gets for this spec: a native chart, or the table alone (`table_image`, the seam CH8 fills with a PNG), the
//                             order a sort asks for, the constant reference series, and the caption lines for what Excel cannot draw (notes, bands, ...)
//   chartSpaceXml(...)        the `c:chartSpace` of a plan, bound to cell ranges (a table, or the hidden `_prism_charts` helper range)
//   numFmtCode(nf, locale)    a NumberFormat as an Excel format code
//   sheetChartSpec(...)       the spec of a SHEET chart: the model's binding (table block, columns) plus its format, read over the table's cells
//
// Nothing here chooses or substitutes: the type and the format are the model's (validated upstream). An intent-bearing mark is never silently dropped:
// it is drawn natively or it goes to the caption. Pure: no I/O, no clock.
import { stripXmlInvalid } from '../shared/xmlText.ts'
import type { AxisFormat, ChartFormat, ChartSpec, ChartType, NumberFormat, SeriesFormat } from '../shared/chartSpec.ts'
import { sortSeries, referenceStat, waterfallSteps } from '../shared/chartDerive.ts'
import { toChartNumber, type Series, type ValuePoint } from '../shared/chartValue.ts'
import type { ChartTheme } from '../shared/chart/theme.ts'

export type ExportMode = 'native' | 'table_image'

/** A constant reference series (a target line): one value repeated along the categories. */
export interface ExtraSeries {
  name: string
  value: number
  axis: 'y' | 'y2'
  tone: 'neutral' | 'target' | 'alert'
}
export interface ExportPlan {
  mode: ExportMode
  reasons: string[]
  /** After a sort: `order[k]` = the table position of the k-th plotted label; null when the table's own order is already the plotted order (no helper needed). */
  order: number[] | null
  extras: ExtraSeries[]
  /** waterfall: the helper range carries the assist, increase, decrease and total columns */
  waterfall: boolean
  /** lines under the chart for what Excel cannot draw (annotations, step curves, lines that cannot be drawn) */
  caption: string[]
}

// What Excel can draw natively. Every other type is the table plus a note today (`table_image`; CH8 adds the PNG).
const NATIVE: ReadonlySet<ChartType> = new Set(['bar', 'line', 'area', 'combo', 'scatter', 'bubble', 'histogram', 'waterfall', 'pie', 'donut', 'slope', 'heatmap', 'choropleth'])
const SORTABLE: ReadonlySet<ChartType> = new Set(['bar', 'line', 'area', 'combo', 'waterfall', 'histogram', 'pie', 'donut'])

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v)

interface Words { notes: string; mean: string; median: string; target: string; step: string; band: string; line: string; at: string }
const WORDS: Record<string, Words> = {
  pt: { notes: 'Notas', mean: 'Média', median: 'Mediana', target: 'Meta', step: 'linha em degraus exibida como linha reta', band: 'faixa', line: 'linha', at: 'em' },
  en: { notes: 'Notes', mean: 'Mean', median: 'Median', target: 'Target', step: 'step line drawn as a straight line', band: 'band', line: 'line', at: 'at' },
  es: { notes: 'Notas', mean: 'Media', median: 'Mediana', target: 'Meta', step: 'línea en escalones dibujada como línea recta', band: 'banda', line: 'línea', at: 'en' },
}
const words = (locale: string): Words => WORDS[(locale || 'pt').slice(0, 2).toLowerCase()] ?? (WORDS.pt as Words)

const seriesOf = (spec: ChartSpec): Series[] => ('series' in spec.data && Array.isArray(spec.data.series) ? spec.data.series : [])
const clean = (s: unknown, max = 80): string => stripXmlInvalid(String(s ?? '')).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)

// ---------------------------------------------------------------------------------------------------------------------------------------
// numFmtCode
// ---------------------------------------------------------------------------------------------------------------------------------------
const CURRENCY: Record<string, string> = { BRL: '"R$"\\ ', USD: '"$"', EUR: '"€"\\ ', GBP: '"£"', JPY: '"¥"', MXN: '"MX$"\\ ', ARS: '"AR$"\\ ', CLP: '"CLP"\\ ', COP: '"COP"\\ ' }
const zeros = (d: number): string => (d > 0 ? '.' + '0'.repeat(d) : '')

/** An Excel format code. Excel's own locale supplies the separators, so the code is always written with `.` and `,`. */
export function numFmtCode(nf: NumberFormat | undefined, locale = 'pt'): string {
  const style = nf?.style ?? 'number'
  const d = Number.isInteger(nf?.decimals) ? Math.min(10, Math.max(0, nf!.decimals as number)) : undefined
  const unit = nf?.unit ? ` "${clean(nf.unit, 8).replace(/["\\;]/g, '')}"` : ''
  if (style === 'percent') return `0${zeros(d ?? 1)}%`
  if (style === 'currency') {
    const iso = typeof nf?.currency === 'string' ? nf.currency.toUpperCase() : ''
    const prefix = CURRENCY[iso] ?? (/^[A-Z]{3}$/.test(iso) ? `"${iso}"\\ ` : '')
    const dec = d ?? (iso === 'JPY' || iso === 'CLP' ? 0 : 2)
    return `${prefix}#,##0${zeros(dec)}`
  }
  if (style === 'compact') {
    const w = (locale || 'pt').slice(0, 2).toLowerCase()
    const [k, m] = w === 'pt' ? ['mil', 'mi'] : w === 'es' ? ['mil', 'M'] : ['k', 'M']
    const dec = zeros(d ?? 1)
    return `[>=1000000]#,##0${dec},, "${m}";[>=1000]#,##0${dec}, "${k}";#,##0`
  }
  if (nf?.unit === '%') return `#,##0${zeros(d ?? 1)}"%"`
  return d === undefined ? (unit ? `General${unit}` : 'General') : `#,##0${zeros(d)}${unit}`
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// exportPlan
// ---------------------------------------------------------------------------------------------------------------------------------------
const numeric = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** The values of series `i`, aligned to the labels, null where missing. */
const valuesOf = (s: Series | undefined): Array<number | null> => (s ? s.data.map((p) => (numeric(p.value) ? p.value : null)) : [])

export function exportPlan(spec: ChartSpec, target: 'xlsx' = 'xlsx'): ExportPlan {
  void target
  const f: ChartFormat = spec.format ?? {}
  const w = words(f.locale ?? 'pt')
  const plan: ExportPlan = { mode: 'native', reasons: [], order: null, extras: [], waterfall: spec.type === 'waterfall', caption: [] }
  if (!NATIVE.has(spec.type)) {
    plan.mode = 'table_image'
    plan.reasons.push(`type_not_native:${spec.type}`)
    return plan
  }
  if (spec.type === 'heatmap' || spec.type === 'choropleth') {
    plan.reasons.push('color_scale')
    return plan
  }
  const series = seriesOf(spec)
  const labels = series[0]?.data.map((p) => p.label) ?? []

  // sort: the plotted order is the model's; a table in another order is plotted from the helper range
  if (f.sort && f.sort.by !== 'given' && SORTABLE.has(spec.type) && series.length) {
    const sorted = sortSeries(series, f.sort, f.locale ?? 'pt')
    const sortedLabels = sorted[0]?.data.map((p) => p.label) ?? []
    const taken = new Set<number>()
    const order = sortedLabels.map((l) => {
      const at = labels.findIndex((x, i) => x === l && !taken.has(i))
      taken.add(at)
      return at
    })
    if (order.every((o) => o >= 0) && order.some((o, i) => o !== i)) {
      plan.order = order
      plan.reasons.push('sorted_helper_range')
    }
  }

  if (spec.type === 'waterfall' && series[0]) {
    const base = series[0].data
    const pts = plan.order ? plan.order.map((i) => base[i] as ValuePoint) : base
    const crosses = waterfallSteps(pts, f.totals ?? []).some((st) => Math.min(st.start, st.end) < 0 && Math.max(st.start, st.end) > 0)
    if (crosses) {
      plan.mode = 'table_image'
      plan.reasons.push('waterfall_crosses_zero')
      return plan
    }
  }
  const horizontal = f.orientation === 'horizontal' && (spec.type === 'bar' || spec.type === 'histogram' || spec.type === 'waterfall')
  const lineable = (spec.type === 'bar' || spec.type === 'line' || spec.type === 'area' || spec.type === 'combo' || spec.type === 'slope') && !horizontal
  const refNote = (text: string) => plan.caption.push(text)
  const notes: string[] = []

  if (spec.type === 'line' && f.curve === 'step') notes.push(w.step)

  for (const a of f.annotations ?? []) {
    if (!isRec(a)) continue
    const label = clean((a as { label?: unknown }).label, 60)
    if (a.kind === 'line' && (a.axis === 'y' || a.axis === 'y2')) {
      let value: number | null = null
      if (numeric(a.value)) value = a.value
      else if (a.value === 'mean' || a.value === 'median') {
        const si = a.axis === 'y2' ? Math.max(0, (f.series ?? []).findIndex((s) => s.axis === 'y2')) : 0
        value = referenceStat(valuesOf(series[si]).filter(numeric), a.value)
      }
      if (value !== null && lineable) {
        const name = label || (a.value === 'mean' ? w.mean : a.value === 'median' ? w.median : w.target)
        plan.extras.push({ name, value, axis: a.axis, tone: a.tone ?? 'target' })
      } else if (value !== null) notes.push(`${label || (a.tone === 'alert' ? w.line : w.target)} ${value}`)
      continue
    }
    if (a.kind === 'line') {
      notes.push(`${label || w.line} ${w.at} ${clean(a.value, 40)}`)
    } else if (a.kind === 'band') {
      notes.push(`${label || w.band}: ${clean(a.from, 30)} – ${clean(a.to, 30)}`)
    } else if (a.kind === 'note' && isRec(a)) {
      const text = clean((a as { text?: unknown }).text, 80)
      if (text) {
        const at = (a as { at?: unknown }).at
        const where = isRec(at) && typeof at.label === 'string' ? clean(at.label, 40) : ''
        notes.push(where ? `${where}: ${text}` : text)
      }
    }
  }
  if (notes.length) refNote(`${w.notes}: ${notes.join(' · ')}`)
  return plan
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// chartSpaceXml
// ---------------------------------------------------------------------------------------------------------------------------------------
/** One plotted series bound to cells. Values are the cache Excel shows before it recalculates. */
export interface OoxmlSeriesRef {
  name: string
  nameRef?: string // the header cell, when the name is a cell
  valRef: string
  values: Array<number | null>
  xRef?: string // scatter and bubble
  xValues?: Array<number | null>
  sizeRef?: string // bubble
  sizeValues?: Array<number | null>
  /** how the series is drawn: its plot; `assist` is the invisible base of a waterfall; `extra` a constant reference line */
  role?: 'data' | 'extra' | 'assist' | 'up' | 'down' | 'total'
  tone?: 'neutral' | 'target' | 'alert'
  axis?: 'y' | 'y2' // an extra series: the value axis it is drawn against
}
export interface OoxmlRefs {
  cat: string // the category range
  catValues: string[]
  series: OoxmlSeriesRef[]
}

const NS =
  `xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
  `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"`
const esc = (s: unknown): string => stripXmlInvalid(String(s ?? '')).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const hex6 = (c: string | undefined, fallback = '777777'): string => {
  const m = /^#?([0-9a-f]{6})$/i.exec((c ?? '').trim())
  return m ? (m[1] as string).toUpperCase() : fallback
}
const fill = (color: string, alpha?: number): string => `<a:solidFill><a:srgbClr val="${hex6(color)}">${alpha !== undefined ? `<a:alpha val="${Math.round(alpha * 100000)}"/>` : ''}</a:srgbClr></a:solidFill>`
const AX = { cat: 500000001, val: 500000002, cat2: 500000003, val2: 500000004 }

const strCache = (vals: string[]): string => `<c:strCache><c:ptCount val="${vals.length}"/>${vals.map((v, i) => `<c:pt idx="${i}"><c:v>${esc(v)}</c:v></c:pt>`).join('')}</c:strCache>`
const numCache = (vals: Array<number | null>, code = 'General'): string =>
  `<c:numCache><c:formatCode>${esc(code)}</c:formatCode><c:ptCount val="${vals.length}"/>${vals.map((v, i) => (v === null ? '' : `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`)).join('')}</c:numCache>`
const strRef = (f: string, vals: string[]): string => `<c:strRef><c:f>${esc(f)}</c:f>${strCache(vals)}</c:strRef>`
const numRef = (f: string, vals: Array<number | null>, code?: string): string => `<c:numRef><c:f>${esc(f)}</c:f>${numCache(vals, code)}</c:numRef>`
const txPr = (color: string, size: number, bold = false): string =>
  `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${size}" b="${bold ? 1 : 0}">${fill(color)}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`
const richTitle = (text: string, color: string, size: number, bold: boolean): string =>
  `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${size}" b="${bold ? 1 : 0}">${fill(color)}</a:defRPr></a:pPr><a:r><a:rPr lang="en-US" sz="${size}" b="${bold ? 1 : 0}">${fill(color)}</a:rPr><a:t>${esc(text)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`

type Mark = 'bar' | 'line' | 'area'
interface Ctx {
  spec: ChartSpec
  f: ChartFormat
  refs: OoxmlRefs
  palette: string[]
  th: ChartTheme
  locale: string
  horizontal: boolean
  stack: 'none' | 'stacked' | 'percent'
}
const colorAt = (c: Ctx, i: number): string => hex6(c.palette[i % Math.max(1, c.palette.length)] ?? c.th.series[0])

function seriesFormat(c: Ctx, name: string): SeriesFormat | undefined {
  return (c.f.series ?? []).find((s) => s.name === name)
}

/** The mark of a data series: only a combo mixes marks (per-series `mark`, bars by default), the others are what their type says. */
function markOf(c: Ctx, name: string): Mark {
  const t = c.spec.type
  if (t === 'combo') return seriesFormat(c, name)?.mark ?? 'bar'
  if (t === 'line' || t === 'slope') return 'line'
  if (t === 'area') return 'area'
  return 'bar'
}

/** The format code of a label or axis: the model's own format, else the table's number format. */
function codeOf(nf: NumberFormat | undefined, c: Ctx): string | null {
  return nf ? numFmtCode(nf, c.locale) : null
}

// ---- highlight / labels -----------------------------------------------------------------------------------------------------------------
interface Hl {
  mute: boolean
  series: Set<string>
  points: Array<{ series?: string; k: number }>
}
function resolveHl(c: Ctx): Hl {
  const h = c.f.highlight
  const cats = c.refs.catValues
  const points: Hl['points'] = []
  for (const p of h?.points ?? []) {
    const k = cats.indexOf(p.label)
    if (k >= 0) points.push({ ...(p.series !== undefined ? { series: p.series } : {}), k })
  }
  return { mute: (h?.others ?? 'muted') === 'muted', series: new Set(h?.series ?? []), points }
}
const hitPoint = (h: Hl, name: string, k: number): boolean => h.points.some((p) => p.k === k && (p.series === undefined || p.series === name))

/** The indices a `labels.show` rule labels (the same rules as the chat renderer). */
function labelIndices(show: NonNullable<ChartFormat['labels']>['show'], vals: Array<number | null>, hl: number[]): Set<number> | 'all' | 'none' {
  if (show === 'all') return 'all'
  const ok = vals.flatMap((v, i) => (v === null ? [] : [i]))
  const out = new Set<number>()
  if (!ok.length || show === 'none') return 'none'
  const arg = (cmp: (a: number, b: number) => boolean): number => ok.reduce((b, i) => (cmp(vals[i] as number, vals[b] as number) ? i : b), ok[0] as number)
  if (show === 'last') out.add(ok[ok.length - 1] as number)
  else if (show === 'ends') (out.add(ok[0] as number), out.add(ok[ok.length - 1] as number))
  else if (show === 'max') out.add(arg((a, b) => a > b))
  else if (show === 'min') out.add(arg((a, b) => a < b))
  else if (show === 'extremes') (out.add(arg((a, b) => a > b)), out.add(arg((a, b) => a < b)))
  else if (show === 'highlighted') hl.forEach((i) => vals[i] !== null && out.add(i))
  return out.size ? out : 'none'
}

const SHOW_NONE = '<c:showLegendKey val="0"/><c:showVal val="0"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/>'
const showVal = (o: { val?: boolean; ser?: boolean; cat?: boolean; pct?: boolean }): string =>
  `<c:showLegendKey val="0"/><c:showVal val="${o.val ? 1 : 0}"/><c:showCatName val="${o.cat ? 1 : 0}"/><c:showSerName val="${o.ser ? 1 : 0}"/><c:showPercent val="${o.pct ? 1 : 0}"/><c:showBubbleSize val="0"/>`

/** `c:dLbls`: all points, selected points (per-point `c:dLbl`), or none. `pos` must be valid for the plot (an invalid one makes Excel repair the file). */
function dLbls(c: Ctx, vals: Array<number | null>, name: string, k0: { hl: number[]; pos?: string; labelColor?: string; direct?: boolean; pct?: boolean; code?: string | null }): string {
  const lab = c.f.labels
  const code = k0.code ?? codeOf(lab?.format, c) ?? codeOf(c.f.numbers, c) ?? null
  const fmt = code ? `<c:numFmt formatCode="${esc(code)}" sourceLinked="0"/>` : ''
  const sp = `<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>${txPr(k0.labelColor ?? c.th.text, 900)}`
  const pos = k0.pos ? `<c:dLblPos val="${k0.pos}"/>` : ''
  const direct = k0.direct ? vals.reduce<number>((b, v, i) => (v === null ? b : i), -1) : -1
  const sel = lab ? labelIndices(lab.show, vals, k0.hl) : 'none'
  if (sel === 'none' && direct < 0) return ''
  if (sel === 'all') return `<c:dLbls>${fmt}${sp}${pos}${showVal({ val: !k0.pct, pct: k0.pct })}</c:dLbls>`
  const items: string[] = []
  const idxs = new Set<number>(sel === 'none' ? [] : sel)
  if (direct >= 0) idxs.add(direct)
  for (const i of [...idxs].sort((a, b) => a - b)) {
    const withName = i === direct
    const withVal = sel !== 'none' && sel.has(i)
    items.push(`<c:dLbl><c:idx val="${i}"/>${fmt}${sp}${pos}${showVal({ val: withVal, ser: withName })}${withName && withVal ? '<c:separator>, </c:separator>' : ''}</c:dLbl>`)
  }
  return `<c:dLbls>${items.join('')}${fmt}${sp}${SHOW_NONE}</c:dLbls>`
}

// ---- series -----------------------------------------------------------------------------------------------------------------------------
function dPts(c: Ctx, s: OoxmlSeriesRef, base: string, hl: Hl, mark: Mark, single: boolean): string {
  if (!hl.points.length || mark !== 'bar') return ''
  const out: string[] = []
  for (let k = 0; k < c.refs.catValues.length; k++) {
    const hit = hitPoint(hl, s.name, k)
    if (hit) out.push(`<c:dPt><c:idx val="${k}"/><c:invertIfNegative val="0"/><c:bubble3D val="0"/><c:spPr>${fill(single ? c.th.accent : base)}</c:spPr></c:dPt>`)
    else if (hl.mute) out.push(`<c:dPt><c:idx val="${k}"/><c:invertIfNegative val="0"/><c:bubble3D val="0"/><c:spPr>${single ? fill(c.th.muted) : fill(base, 0.35)}</c:spPr></c:dPt>`)
  }
  return out.join('')
}

interface SerOut {
  xml: string
  mark: Mark
  axis: 'y' | 'y2'
}

function nameXml(s: OoxmlSeriesRef): string {
  return `<c:tx>${s.nameRef ? strRef(s.nameRef, [s.name]) : `<c:v>${esc(s.name)}</c:v>`}</c:tx>`
}

function serXml(c: Ctx, s: OoxmlSeriesRef, idx: number, dataIdx: number, hl: Hl, nSeries: number): SerOut {
  const sf = seriesFormat(c, s.name)
  const axis: 'y' | 'y2' = sf?.axis === 'y2' ? 'y2' : 'y'
  const catXml = `<c:cat>${strRef(c.refs.cat, c.refs.catValues)}</c:cat>`
  const valXml = `<c:val>${numRef(s.valRef, s.values)}</c:val>`
  const head = `<c:idx val="${idx}"/><c:order val="${idx}"/>${nameXml(s)}`
  const anyHl = hl.series.size > 0
  const muted = anyHl && hl.mute && !hl.series.has(s.name)
  let color = muted ? hex6(c.th.muted) : colorAt(c, dataIdx)
  const valsOnly = s.values
  const hlIdx = hl.points.filter((p) => p.series === undefined || p.series === s.name).map((p) => p.k)
  const lab = (pos: string | undefined, direct = false, extra: { labelColor?: string; code?: string | null } = {}) => dLbls(c, valsOnly, s.name, { hl: hlIdx, ...(pos ? { pos } : {}), direct, ...extra })

  if (s.role === 'extra') {
    const tone = s.tone === 'alert' ? c.th.negative : s.tone === 'neutral' ? c.th.textMuted : c.th.accent
    color = hex6(tone)
    const last = s.values.reduce<number>((b, v, i) => (v === null ? b : i), -1)
    const label = last >= 0 ? `<c:dLbls><c:dLbl><c:idx val="${last}"/><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>${txPr(tone, 900, true)}<c:dLblPos val="t"/>${showVal({ ser: true })}</c:dLbl><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>${SHOW_NONE}</c:dLbls>` : ''
    return {
      mark: 'line',
      axis: s.axis === 'y2' ? 'y2' : 'y',
      xml: `<c:ser>${head}<c:spPr><a:ln w="19050" cap="rnd">${fill(color)}<a:prstDash val="dash"/><a:round/></a:ln></c:spPr><c:marker><c:symbol val="none"/></c:marker>${label}${catXml}${valXml}<c:smooth val="0"/></c:ser>`,
    }
  }
  if (s.role === 'assist') return { mark: 'bar', axis: 'y', xml: `<c:ser>${head}<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr><c:invertIfNegative val="0"/>${catXml}${valXml}</c:ser>` }
  if (s.role === 'up' || s.role === 'down' || s.role === 'total') {
    const col = s.role === 'up' ? c.th.positive : s.role === 'down' ? c.th.negative : (c.palette[0] ?? c.th.series[0] ?? '#777777')
    const wf = dLbls(c, valsOnly, s.name, { hl: hlIdx, pos: 'ctr', labelColor: c.th.surface, code: `${codeOf(c.f.labels?.format, c) ?? codeOf(c.f.numbers, c) ?? 'General'};-${codeOf(c.f.labels?.format, c) ?? codeOf(c.f.numbers, c) ?? 'General'};` })
    return { mark: 'bar', axis: 'y', xml: `<c:ser>${head}<c:spPr>${fill(col)}</c:spPr><c:invertIfNegative val="0"/>${wf}${catXml}${valXml}</c:ser>` }
  }

  const mark = markOf(c, s.name)
  const dashed = sf?.dashed || sf?.role === 'target' || sf?.role === 'benchmark' || sf?.role === 'forecast'
  const dash = dashed ? '<a:prstDash val="dash"/>' : ''
  const stacked = c.stack !== 'none'
  if (mark === 'bar') {
    const single = nSeries === 1
    const barPos = c.f.labels?.position === 'inside' ? (stacked ? 'ctr' : 'inEnd') : stacked ? 'ctr' : 'outEnd'
    const pos = c.f.labels?.position === 'auto' || c.f.labels?.position === undefined ? (stacked ? 'ctr' : 'outEnd') : barPos
    const inside = pos === 'ctr' || pos === 'inEnd'
    const sp = `<c:spPr>${fill(color)}</c:spPr><c:invertIfNegative val="0"/>`
    return { mark, axis, xml: `<c:ser>${head}${sp}${dPts(c, s, color, hl, mark, single)}${lab(pos, false, inside ? { labelColor: readable(color, c.th) } : {})}${catXml}${valXml}</c:ser>` }
  }
  if (mark === 'area') {
    return { mark, axis, xml: `<c:ser>${head}<c:spPr>${fill(color, stacked ? undefined : 0.55)}<a:ln w="19050">${fill(color)}</a:ln></c:spPr>${lab(undefined)}${catXml}${valXml}</c:ser>` }
  }
  // line: markers per `markers`; a highlighted point is a visible marker
  const markers = c.f.markers ?? 'auto'
  const showMarkers = markers === 'all' || (markers === 'auto' && s.values.length <= 24)
  const marker = showMarkers
    ? `<c:marker><c:symbol val="circle"/><c:size val="5"/><c:spPr>${fill(color)}<a:ln w="9525">${fill(c.th.surface)}</a:ln></c:spPr></c:marker>`
    : '<c:marker><c:symbol val="none"/></c:marker>'
  const hitMarks = !showMarkers && hl.points.length
    ? hl.points.filter((p) => p.series === undefined || p.series === s.name).map((p) => `<c:dPt><c:idx val="${p.k}"/><c:marker><c:symbol val="circle"/><c:size val="8"/><c:spPr>${fill(c.th.accent)}<a:ln w="12700">${fill(c.th.surface)}</a:ln></c:spPr></c:marker><c:bubble3D val="0"/></c:dPt>`).join('')
    : ''
  const direct = c.f.legend?.position === 'direct'
  return {
    mark, axis,
    xml: `<c:ser>${head}<c:spPr><a:ln w="28575" cap="rnd">${fill(color)}${dash}<a:round/></a:ln></c:spPr>${marker}${hitMarks}${lab('t', direct)}${catXml}${valXml}<c:smooth val="0"/></c:ser>`,
  }
}

function readable(bg: string, th: ChartTheme): string {
  const lum = (h: string): number => {
    const v = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4))
    return 0.2126 * (v[0] as number) + 0.7152 * (v[1] as number) + 0.0722 * (v[2] as number)
  }
  const l = lum(hex6(bg))
  const dark = hex6(th.text)
  const light = hex6(th.surface)
  const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  return ratio(l, lum(dark)) >= ratio(l, lum(light)) ? `#${dark}` : `#${light}`
}

// ---- axes -------------------------------------------------------------------------------------------------------------------------------
function valAx(c: Ctx, id: number, crossId: number, pos: 'l' | 'r' | 'b', ax: AxisFormat | undefined, opts: { secondary?: boolean; grid?: boolean; scatterX?: boolean; crossMax?: boolean }): string {
  const log = ax?.scale === 'log'
  const min = numeric(ax?.min) ? ax!.min : !log && ax?.zero === true ? 0 : undefined
  const scaling = `<c:scaling>${log ? '<c:logBase val="10"/>' : ''}<c:orientation val="${ax?.reverse ? 'maxMin' : 'minMax'}"/>${numeric(ax?.max) ? `<c:max val="${ax!.max}"/>` : ''}${min !== undefined ? `<c:min val="${min}"/>` : ''}</c:scaling>`
  const grid = opts.grid && ax?.grid !== false ? `<c:majorGridlines><c:spPr><a:ln w="6350">${fill(c.th.grid)}</a:ln></c:spPr></c:majorGridlines>` : ''
  const title = ax?.title ? richTitle(clean(ax.title, 60), c.th.textMuted, 900, false) : ''
  // a 100% stack plots shares (0..1): its axis reads 0%-100% unless the model's own format says otherwise
  const code = codeOf(ax?.format, c) ?? codeOf(c.f.numbers, c) ?? (c.stack === 'percent' && !opts.secondary && (c.spec.type === 'bar' || c.spec.type === 'area') ? '0%' : 'General')
  const tick = numeric(ax?.ticks) && ax!.ticks! > 1 && numeric(ax?.min) && numeric(ax?.max) && !log ? `<c:majorUnit val="${(ax!.max! - ax!.min!) / (ax!.ticks! - 1)}"/>` : ''
  return (
    `<c:valAx><c:axId val="${id}"/>${scaling}<c:delete val="${ax?.hidden ? 1 : 0}"/><c:axPos val="${pos}"/>${grid}${title}` +
    `<c:numFmt formatCode="${esc(code)}" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/>` +
    `<c:spPr><a:ln><a:noFill/></a:ln></c:spPr>${txPr(c.th.textMuted, 900)}<c:crossAx val="${crossId}"/><c:crosses val="${opts.crossMax ? 'max' : 'autoZero'}"/><c:crossBetween val="${opts.scatterX ? 'midCat' : 'between'}"/>${tick}</c:valAx>`
  )
}
function catAx(c: Ctx, id: number, crossId: number, pos: 'l' | 'b', ax: AxisFormat | undefined, opts: { deleted?: boolean; reverse?: boolean }): string {
  const title = ax?.title ? richTitle(clean(ax.title, 60), c.th.textMuted, 900, false) : ''
  return (
    `<c:catAx><c:axId val="${id}"/><c:scaling><c:orientation val="${opts.reverse || ax?.reverse ? 'maxMin' : 'minMax'}"/></c:scaling><c:delete val="${opts.deleted || ax?.hidden ? 1 : 0}"/><c:axPos val="${pos}"/>${title}` +
    `<c:numFmt formatCode="General" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/>` +
    `<c:spPr><a:ln w="9525">${fill(c.th.axis)}</a:ln></c:spPr>${txPr(c.th.textMuted, 900)}<c:crossAx val="${crossId}"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>`
  )
}

// ---- the chart part ---------------------------------------------------------------------------------------------------------------------
/**
 * The `c:chartSpace` of a plan. `refs` binds each plotted series to cells (the table's, or the helper range's after a sort or for reference series).
 * `palette` are the series colours as hex without `#` (the design system's chart tokens), `theme` the rest of the tokens (ink, grid, positive/negative).
 */
export function chartSpaceXml(spec: ChartSpec, refs: OoxmlRefs, palette: string[], theme: ChartTheme): string {
  const f: ChartFormat = spec.format ?? {}
  const locale = f.locale ?? 'pt'
  const horizontal = f.orientation === 'horizontal' && (spec.type === 'bar' || spec.type === 'histogram' || spec.type === 'waterfall')
  const stack = spec.type === 'waterfall' ? 'stacked' : f.stack ?? 'none'
  const c: Ctx = { spec, f, refs, palette: palette.length ? palette : theme.series, th: theme, locale, horizontal, stack }
  const hl = resolveHl(c)
  const t = spec.type

  const title = f.title ? richTitle(clean(f.title, 120), theme.text, 1300, true) + '<c:autoTitleDeleted val="0"/>' : '<c:autoTitleDeleted val="1"/>'
  const dataSeries = refs.series.filter((s) => !s.role || s.role === 'data')
  const nData = dataSeries.length

  let plot: string
  let axes: string
  const hasY2 = t === 'combo' && refs.series.some((s) => (s.role ?? 'data') === 'data' && seriesFormat(c, s.name)?.axis === 'y2')
  const wantsY2 = (s: OoxmlSeriesRef): boolean => (s.role === 'extra' ? s.axis === 'y2' : seriesFormat(c, s.name)?.axis === 'y2')

  if (t === 'pie' || t === 'donut') {
    const s = refs.series[0] as OoxmlSeriesRef
    const pts = refs.catValues
      .map((_, k) => {
        const hit = hitPoint(hl, s.name, k)
        const col = hl.points.length && hl.mute && !hit ? theme.muted : (c.palette[k % c.palette.length] ?? theme.series[0])
        return `<c:dPt><c:idx val="${k}"/><c:bubble3D val="0"/><c:spPr>${fill(col as string)}<a:ln w="12700">${fill(theme.surface)}</a:ln></c:spPr></c:dPt>`
      })
      .join('')
    const lab = f.labels?.show === 'all' ? `<c:dLbls>${codeOf(f.labels.format, c) ? `<c:numFmt formatCode="${esc(codeOf(f.labels.format, c))}" sourceLinked="0"/>` : ''}<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>${txPr(theme.text, 900)}${showVal({ val: !(f.numbers?.style === 'percent'), pct: false })}<c:showLeaderLines val="0"/></c:dLbls>` : ''
    const ser = `<c:ser><c:idx val="0"/><c:order val="0"/>${nameXml(s)}${pts}${lab}<c:cat>${strRef(refs.cat, refs.catValues)}</c:cat><c:val>${numRef(s.valRef, s.values)}</c:val></c:ser>`
    plot = t === 'pie' ? `<c:pieChart><c:varyColors val="1"/>${ser}<c:firstSliceAng val="0"/></c:pieChart>` : `<c:doughnutChart><c:varyColors val="1"/>${ser}<c:firstSliceAng val="0"/><c:holeSize val="58"/></c:doughnutChart>`
    axes = ''
  } else if (t === 'scatter' || t === 'bubble') {
    const sers = dataSeries.map((s, i) => {
      const color = colorAt(c, i)
      const muted = hl.series.size > 0 && hl.mute && !hl.series.has(s.name)
      const col = muted ? hex6(theme.muted) : color
      const head = `<c:idx val="${i}"/><c:order val="${i}"/>${nameXml(s)}`
      const x = `<c:xVal>${numRef(s.xRef as string, s.xValues ?? [])}</c:xVal>`
      const y = `<c:yVal>${numRef(s.valRef, s.values)}</c:yVal>`
      const hlIdx = hl.points.filter((p) => p.series === undefined || p.series === s.name).map((p) => p.k)
      const lab = dLbls(c, s.values, s.name, { hl: hlIdx, pos: t === 'scatter' ? 't' : undefined })
      if (t === 'bubble') return `<c:ser>${head}<c:spPr>${fill(col, 0.7)}<a:ln w="9525">${fill(theme.surface)}</a:ln></c:spPr><c:invertIfNegative val="0"/>${lab}${x}${y}<c:bubbleSize>${numRef(s.sizeRef as string, s.sizeValues ?? [])}</c:bubbleSize><c:bubble3D val="0"/></c:ser>`
      return `<c:ser>${head}<c:spPr><a:ln w="19050"><a:noFill/></a:ln></c:spPr><c:marker><c:symbol val="circle"/><c:size val="7"/><c:spPr>${fill(col)}<a:ln w="9525">${fill(theme.surface)}</a:ln></c:spPr></c:marker>${lab}${x}${y}<c:smooth val="0"/></c:ser>`
    })
    const ids = `<c:axId val="${AX.cat}"/><c:axId val="${AX.val}"/>`
    plot = t === 'scatter' ? `<c:scatterChart><c:scatterStyle val="lineMarker"/><c:varyColors val="0"/>${sers.join('')}${ids}</c:scatterChart>` : `<c:bubbleChart><c:varyColors val="0"/>${sers.join('')}<c:bubbleScale val="100"/><c:showNegBubbles val="0"/>${ids}</c:bubbleChart>`
    axes = valAx(c, AX.cat, AX.val, 'b', f.axes?.x, { grid: false, scatterX: true }) + valAx(c, AX.val, AX.cat, 'l', f.axes?.y, { grid: true, scatterX: true })
  } else {
    // bar, line, area, combo, histogram, waterfall, slope: plots of one category axis; a combo may add a second value axis
    let dataI = 0
    const outs = refs.series.map((s, idx) => {
      const di = !s.role || s.role === 'data' ? dataI++ : 0
      return { s, o: serXml(c, s, idx, di, hl, nData) }
    })
    const groups = (axis: 'y' | 'y2'): string => {
      const mine = outs.filter(({ s, o }) => (s.role === 'extra' ? (wantsY2(s) ? 'y2' : 'y') : o.axis) === axis)
      const ids = axis === 'y' ? `<c:axId val="${AX.cat}"/><c:axId val="${AX.val}"/>` : `<c:axId val="${AX.cat2}"/><c:axId val="${AX.val2}"/>`
      const pick = (m: Mark) => mine.filter(({ o }) => o.mark === m).map(({ o }) => o.xml).join('')
      const parts: string[] = []
      const bars = pick('bar')
      const grouping = (stk: boolean) => (stk ? (stack === 'percent' ? 'percentStacked' : 'stacked') : 'standard')
      if (bars) {
        const gap = t === 'histogram' ? 0 : 60
        const clustered = stack === 'none' && t !== 'waterfall'
        parts.push(`<c:barChart><c:barDir val="${horizontal ? 'bar' : 'col'}"/><c:grouping val="${clustered ? 'clustered' : stack === 'percent' ? 'percentStacked' : 'stacked'}"/><c:varyColors val="0"/>${bars}<c:gapWidth val="${gap}"/>${clustered ? '' : '<c:overlap val="100"/>'}${ids}</c:barChart>`)
      }
      const areas = pick('area')
      if (areas) parts.push(`<c:areaChart><c:grouping val="${grouping(stack !== 'none')}"/><c:varyColors val="0"/>${areas}${ids}</c:areaChart>`)
      const lines = pick('line')
      if (lines) parts.push(`<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${lines}<c:marker val="1"/>${ids}</c:lineChart>`)
      return parts.join('')
    }
    plot = groups('y') + (hasY2 || outs.some(({ s }) => s.role === 'extra' && wantsY2(s)) ? groups('y2') : '')
    const secondary = hasY2 || outs.some(({ s }) => s.role === 'extra' && wantsY2(s))
    const catPos = horizontal ? 'l' : 'b'
    const valPos = horizontal ? 'b' : 'l'
    axes =
      catAx(c, AX.cat, AX.val, catPos, f.axes?.x, { reverse: horizontal }) +
      valAx(c, AX.val, AX.cat, valPos, f.axes?.y, { grid: true, crossMax: horizontal }) +
      (secondary ? catAx(c, AX.cat2, AX.val2, 'b', undefined, { deleted: true }) + valAx(c, AX.val2, AX.cat2, 'r', f.axes?.y2, { grid: false, crossMax: true }) : '')
  }

  // legend: a direct label replaces it where there is a line end to carry the name; otherwise the series list sits where the model asked
  const pos = f.legend?.position ?? 'auto'
  const multi = refs.series.filter((s) => !s.role || s.role === 'data' || s.role === 'extra').length > 1 || t === 'pie' || t === 'donut'
  const directOk = pos === 'direct' && (t === 'line' || t === 'area' || t === 'slope' || t === 'combo')
  const legendPos = pos === 'none' || directOk || t === 'waterfall' ? null : pos === 'top' ? 't' : pos === 'right' || pos === 'direct' ? 'r' : pos === 'bottom' ? 'b' : multi ? 'b' : null
  const legend = legendPos ? `<c:legend><c:legendPos val="${legendPos}"/><c:overlay val="0"/>${txPr(theme.textMuted, 900)}</c:legend>` : ''
  const plotFill = '<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>'
  const font = (theme.fontFamily.split(',')[0] ?? '').replace(/['"<>&]/g, '').trim()
  const rootTx = `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900">${fill(theme.text)}${font ? `<a:latin typeface="${esc(font)}"/>` : ''}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<c:chartSpace ${NS}><c:roundedCorners val="0"/>` +
    `<c:chart>${title}<c:plotArea><c:layout/>${plot}${axes}${plotFill}</c:plotArea>${legend}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart>` +
    `<c:spPr>${fill(theme.surface)}<a:ln><a:noFill/></a:ln></c:spPr>${rootTx}</c:chartSpace>`
  )
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// the spec of a sheet chart
// ---------------------------------------------------------------------------------------------------------------------------------------
interface SheetTable {
  columns?: Array<{ header?: unknown }>
  rows?: unknown[]
}
interface SheetChartBinding {
  kind?: string
  title?: string
  categoryColumn?: number | null
  valueColumns?: number[]
  format?: unknown
}

/** A table cell's value: a scalar, or the `v` of `{v, ...}`; a formula is unknown to the server (Excel computes it), so it reads as null. */
export function cellValue(cell: unknown): string | number | boolean | null {
  const raw = isRec(cell) ? cell.v : cell
  if (typeof raw === 'string') return raw.startsWith('=') ? null : raw
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (typeof raw === 'boolean') return raw
  return null
}
/** A table cell as a number: a number, or numeric text; a formula (unknown here) and anything else is null. */
export function cellNumber(cell: unknown): number | null {
  const v = cellValue(cell)
  return typeof v === 'number' ? v : typeof v === 'string' ? toChartNumber(v) : null
}
export const isFormulaCell = (cell: unknown): boolean => {
  const raw = isRec(cell) ? cell.v : cell
  return typeof raw === 'string' && raw.startsWith('=')
}

/** how many table rows a sheet chart's spec left out because they were incomplete (a sankey edge with no destination or no amount) */
const SKIPPED_ROWS = new WeakMap<object, number>()
export const skippedRows = (spec: object | null | undefined): number => (spec ? SKIPPED_ROWS.get(spec) ?? 0 : 0)

/**
 * The spec of a sheet chart: the model's type (`kind`) and format over the DATA OF THE TABLE it points at. The data is read from the cells and is never
 * part of what the model sends for a chart, so a restyle cannot change it. Null when the binding does not fit the table.
 */
export function sheetChartSpec(table: SheetTable, chart: SheetChartBinding): ChartSpec | null {
  const rows = Array.isArray(table.rows) ? (table.rows as unknown[][]) : []
  const cols = Array.isArray(table.columns) ? table.columns : []
  const cat = chart.categoryColumn
  const vals = Array.isArray(chart.valueColumns) ? chart.valueColumns : []
  if (typeof cat !== 'number' || cat < 0 || cat >= cols.length || !vals.length || !rows.length) return null
  const nameOf = (c: number): string => clean(cols[c]?.header, 60) || `Col ${c + 1}`
  const labelOf = (r: unknown[], i: number): string => {
    const v = cellValue(r?.[cat])
    return v === null ? String(i + 1) : clean(v, 60)
  }
  if (typeof chart.kind !== 'string') return null // the type is the model's: there is no default to draw instead
  const type = chart.kind as ChartType
  const numOf = (r: unknown[], c: number): number | null => cellNumber(r?.[c])
  const format = isRec(chart.format) ? (chart.format as ChartFormat) : undefined
  const withFormat = (data: ChartSpec['data']): ChartSpec => ({ v: 2, type, data, ...(format ? { format } : {}) })
  if (type === 'scatter' || type === 'bubble') {
    const points: Array<{ x: number; y: number; size?: number; group?: string }> = []
    vals.forEach((c, si) => {
      rows.forEach((r) => {
        const x = numOf(r, cat)
        const y = numOf(r, c)
        const size = type === 'bubble' && si === 0 && vals[1] !== undefined ? numOf(r, vals[1]) : null
        if (x === null || y === null) return
        points.push({ x, y, ...(size !== null ? { size } : {}), group: nameOf(c) })
      })
    })
    return withFormat({ points })
  }
  // the shapes a table does not carry as series (CH8): each type reads the same cells in the way that type means
  const first = vals[0] as number
  if (type === 'funnel') {
    // one measure down the stages: the first value column
    return withFormat({ series: [{ name: nameOf(first), data: rows.map((r, i): ValuePoint => ({ label: labelOf(r, i), value: numOf(r, first) })) }] })
  }
  if (type === 'treemap') {
    const items = rows.flatMap((r, i) => {
      const v = numOf(r, first)
      return v === null || v <= 0 ? [] : [{ label: labelOf(r, i), value: v }]
    })
    return withFormat({ items })
  }
  if (type === 'bullet') {
    // value from the first value column, the target from the second when there is one
    const tcol = vals[1]
    const bullets = rows.flatMap((r, i) => {
      const v = numOf(r, first)
      if (v === null) return []
      const t = tcol === undefined ? null : numOf(r, tcol)
      return [{ label: labelOf(r, i), value: v, ...(t !== null ? { target: t } : {}) }]
    })
    return withFormat({ bullets })
  }
  if (type === 'box') {
    // a category that repeats groups its rows (one box per category, and per measure when there are several); one row per category means one box per measure
    const labels = rows.map((r, i) => labelOf(r, i))
    const repeats = new Set(labels).size < labels.length
    const distributions: Array<{ name: string; values: number[] }> = []
    if (repeats) {
      for (const c of vals) {
        const by = new Map<string, number[]>()
        rows.forEach((r, i) => {
          const v = numOf(r, c)
          if (v !== null) by.set(labels[i] as string, [...(by.get(labels[i] as string) ?? []), v])
        })
        for (const [k, values] of by) distributions.push({ name: vals.length > 1 ? clean(`${k} · ${nameOf(c)}`, 60) : k, values })
      }
    } else {
      for (const c of vals) distributions.push({ name: nameOf(c), values: rows.flatMap((r) => numOf(r, c) ?? []) })
    }
    return withFormat({ distributions: distributions.filter((d) => d.values.length) })
  }
  if (type === 'sankey') {
    // flows from the category (source) to a target: when the first value column is text it names the target and the next column is the amount;
    // otherwise the table is a flow matrix: each value column's header is a target and each cell the amount. Sources and targets are distinct nodes (no cycle).
    // edge list vs matrix is decided by the SHAPE of the table, never by whether one cell parses as a number (a destination is a label even when it
    // looks numeric, "123"): the first value column holds text cells (a real number there is a measure) and the next one holds the amounts. A column
    // of text that is all numeric-looking is a destination column only when the amount column has real numbers (a matrix of numbers pasted as text
    // has none). A missing destination is then an incomplete row, skipped and counted.
    const isText = (r: unknown[], c: number): boolean => {
      const v = cellValue(r?.[c])
      return typeof v === 'string' && v.trim() !== ''
    }
    const amountIsNumeric = vals[1] !== undefined && rows.some((r) => typeof cellValue(r?.[vals[1] as number]) === 'number')
    const textual = vals[1] !== undefined && rows.some((r) => isText(r, first) && (numOf(r, first) === null || amountIsNumeric))
    let skipped = 0
    const nodes = new Map<string, { id: string; label: string }>()
    const links: Array<{ from: string; to: string; value: number }> = []
    const node = (id: string, label: string): string => (nodes.has(id) || nodes.set(id, { id, label }), id)
    if (textual && vals[1] !== undefined) {
      const amount = vals[1]
      rows.forEach((r, i) => {
        const v = numOf(r, amount)
        const to = cellValue(r?.[first])
        if (v === null || v <= 0 || to === null || !String(to).trim()) {
          if (v !== null || to !== null) skipped++
          return
        }
        links.push({ from: node(`s:${labelOf(r, i)}`, labelOf(r, i)), to: node(`t:${clean(to, 60)}`, clean(to, 60)), value: v })
      })
    } else {
      rows.forEach((r, i) => {
        for (const c of vals) {
          const v = numOf(r, c)
          if (v === null || v <= 0) continue
          links.push({ from: node(`s:${labelOf(r, i)}`, labelOf(r, i)), to: node(`t:${nameOf(c)}`, nameOf(c)), value: v })
        }
      })
    }
    const out = withFormat({ nodes: [...nodes.values()], links })
    if (skipped) SKIPPED_ROWS.set(out, skipped)
    return out
  }
  const series: Series[] = vals.map((c) => ({ name: nameOf(c), data: rows.map((r, i): ValuePoint => ({ label: labelOf(r, i), value: numOf(r, c) })) }))
  return withFormat({ series })
}

export { waterfallSteps }
