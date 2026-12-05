// compileECharts (design-charts.md §R.5): a validated ChartSpec -> an ECharts option. Pure: no DOM, no I/O, no clock. The option is data (plus
// our own formatter functions); it never changes the spec's type, never reorders data the model did not ask to sort, and never adds a mark the
// model did not ask for.
//
// Identity (charts-ch1b-keys.md §6, binding for this task):
//  - every series has `id: 's'+i` (scatter/bubble groups `'g'+i`, helper series `'h'+i`); ECharts merges by id, then name, then index;
//  - category data is POSITIONAL: `xAxis.data` plus arrays aligned to it. A heatmap cell is `[xIdx, yIdx, v]`. Never `[text, value]`;
//  - sankey links carry node indices; the treemap is built from its unique roots;
//  - every format reference (highlight, labels, annotations, axis bindings) is resolved ONCE to an index through a Map, and from then on only
//    indices are used. Nothing is looked up by cut display text, nothing is keyed in a plain object by model text, `legend.selected` is never set.
//
// Security: every model string is `plain()`ed; tooltip and label formatters are OUR functions (escaping HTML, formatting numbers with Intl); no
// model string ever reaches an ECharts formatter template. The toolbox dataView and registerMap are not used.
import type { EChartsCoreOption } from 'echarts/core'
import type { Annotation, ChartFormat, ChartSpec, ChartType, NumberFormat, SeriesFormat } from '../chartSpec.ts'
import { binValues, boxStats, percentStack, referenceStat, sortSeries, waterfallSteps } from '../chartDerive.ts'
import { heatColor, pivotMatrix, readableOn, type Series } from '../chartValue.ts'
import type { ChartTheme } from './theme.ts'
import { describeChart, fill, type ChartStrings } from './describe.ts'
import { escapeHtml, finiteNum, lastNum, numberFormatter, plain, safeColor } from './format.ts'
import { ECHARTS_TYPES, isEChartsType, zoomable } from './support.ts'

export { ECHARTS_TYPES, isEChartsType, zoomable }

export interface CompileContext {
  theme: ChartTheme
  width: number
  height: number
  locale: string
  mode: 'interactive' | 'static'
  reducedMotion: boolean
  strings: ChartStrings
  /** decal patterns under `prefers-contrast: more` */
  decal?: boolean
}

type Opt = Record<string, any>
type Num = number | null
const at = <T,>(a: readonly T[], i: number): T => a[i] as T
const firstIndex = (keys: readonly string[]): Map<string, number> => {
  const m = new Map<string, number>()
  keys.forEach((k, i) => {
    if (!m.has(k)) m.set(k, i)
  })
  return m
}

/**
 * `format.series` resolved ONCE to an array aligned with the series, so nothing downstream finds a series' format by its name. A name is a key the
 * model wrote; it resolves to the first series that carries it (the validator keeps names unique, K7), and the first format that names a series wins.
 */
function resolveSeriesFormats(list: readonly SeriesFormat[] | undefined, names: readonly string[]): Array<SeriesFormat | undefined> {
  const ix = firstIndex(names)
  const out: Array<SeriesFormat | undefined> = names.map(() => undefined)
  for (const sf of list ?? []) {
    const i = ix.get(plain(sf.name, 400))
    if (i !== undefined && out[i] === undefined) out[i] = sf
  }
  return out
}

interface Cx {
  spec: ChartSpec
  ctx: CompileContext
  th: ChartTheme
  S: ChartStrings
  f: ChartFormat
  locale: string
  interactive: boolean
  fmt: (n: number) => string
}

function mkCx(spec: ChartSpec, ctx: CompileContext): Cx {
  const f = spec.format ?? {}
  const locale = f.locale || ctx.locale
  return { spec, ctx, th: ctx.theme, S: ctx.strings, f, locale, interactive: ctx.mode === 'interactive', fmt: numberFormatter(f.numbers, locale) }
}

// ---- highlight: references resolved once to indices ---------------------------------------------------------------------------------------
interface Hl {
  mute: boolean // others are muted
  series: Set<number> // highlighted series indices
  points: Array<{ s: number | null; k: number }> // highlighted (series, category index) pairs
  any: boolean
}
function resolveHl(c: Cx, names: readonly string[], cats: readonly string[]): Hl {
  const h = c.f.highlight
  const nameIx = firstIndex(names)
  const catIx = firstIndex(cats)
  const series = new Set<number>()
  const points: Hl['points'] = []
  for (const n of h?.series ?? []) {
    const i = nameIx.get(plain(n, 400))
    if (i !== undefined) series.add(i)
  }
  for (const p of h?.points ?? []) {
    const k = catIx.get(plain(p.label, 400))
    if (k === undefined) continue
    if (p.series === undefined) points.push({ s: null, k })
    else {
      const s = nameIx.get(plain(p.series, 400))
      if (s !== undefined) points.push({ s, k })
    }
  }
  return { mute: (h?.others ?? 'muted') === 'muted', series, points, any: series.size > 0 || points.length > 0 }
}
const hit = (h: Hl, s: number, k: number): boolean => h.points.some((p) => p.k === k && (p.s === null || p.s === s))

// ---- shared pieces ----------------------------------------------------------------------------------------------------------------------
const FNV = (str: string): string => {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193) >>> 0
  return h.toString(16)
}

function tooltipBase(c: Cx, trigger: 'axis' | 'item', formatter: (p: any) => string, axisType: 'shadow' | 'line' | 'none' = 'line'): Opt {
  const t = c.th
  return {
    trigger,
    confine: true,
    renderMode: 'html',
    backgroundColor: t.surface,
    borderColor: t.axis,
    borderWidth: 1,
    padding: [8, 10],
    textStyle: { color: t.text, fontSize: 12, fontFamily: t.fontFamily },
    extraCssText: 'box-shadow:0 4px 14px rgba(0,0,0,.16);border-radius:8px;max-width:280px;white-space:normal;',
    ...(trigger === 'axis' ? { axisPointer: { type: axisType, shadowStyle: { color: t.grid, opacity: 0.5 }, lineStyle: { color: t.axis, type: 'dashed' }, label: { show: false } } } : {}),
    formatter,
  }
}

const dot = (color: unknown): string => {
  const col = safeColor(color)
  return col ? `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;background:${col}"></span>` : ''
}
const head = (s: unknown): string => `<div style="font-weight:600;margin-bottom:4px;word-break:break-word">${escapeHtml(plain(s, 120))}</div>`
const row = (color: unknown, name: unknown, value: string): string =>
  `<div style="display:flex;align-items:center;gap:6px;justify-content:space-between">${dot(color)}<span style="flex:1;word-break:break-word">${escapeHtml(plain(name, 80))}</span><b style="margin-left:12px;font-variant-numeric:tabular-nums">${escapeHtml(value)}</b></div>`

/** Axis-trigger tooltip for category charts: one row per visible series. Helper series (id h*) never show. */
function axisTooltip(c: Cx, fmt: (n: number) => string, type: 'shadow' | 'line' = 'line'): Opt {
  return tooltipBase(
    c,
    'axis',
    (params: any) => {
      const list: any[] = Array.isArray(params) ? params : [params]
      const rows = list.filter((p) => p && !String(p.seriesId ?? '').startsWith('h'))
      const first = rows[0] ?? list[0]
      if (!first) return ''
      const title = first.axisValueLabel ?? first.name ?? ''
      const body = rows
        .map((p) => {
          const v = lastNum(p.value)
          return v === null ? '' : row(p.color, p.seriesName, fmt(v))
        })
        .join('')
      return head(title) + body
    },
    type
  )
}

function itemTooltip(c: Cx, fmt: (n: number) => string, extra?: (p: any) => string | null): Opt {
  return tooltipBase(c, 'item', (p: any) => {
    const special = extra?.(p)
    if (special) return special
    const v = lastNum(p?.value)
    const pct = finiteNum(p?.percent) ? ` (${Number(p.percent).toFixed(1)}%)` : ''
    return head(p?.name || p?.seriesName || '') + (v === null ? '' : row(p?.color, p?.seriesName || '', fmt(v) + pct))
  })
}

function legendOpt(c: Cx, names: string[], count: number, auto: boolean): Opt | null {
  const pos = c.f.legend?.position ?? 'auto'
  if (pos === 'none' || pos === 'direct') return null
  if (pos === 'auto' && !(auto && count >= 2)) return null
  const where = pos === 'auto' || pos === 'top' ? { top: 0 } : pos === 'bottom' ? { bottom: 0 } : { right: 0, top: 'middle', orient: 'vertical' }
  return {
    show: true,
    type: 'scroll',
    ...where,
    itemWidth: 12,
    itemHeight: 8,
    icon: 'roundRect',
    selectedMode: c.interactive,
    textStyle: { color: c.th.textMuted, fontSize: 12, fontFamily: c.th.fontFamily },
    pageIconColor: c.th.textMuted,
    pageTextStyle: { color: c.th.textMuted },
    ...(names.length && names.length === new Set(names).size ? { data: names } : {}),
  }
}
const legendPlace = (c: Cx): 'top' | 'bottom' | 'right' | null => {
  const p = c.f.legend?.position ?? 'auto'
  return p === 'auto' || p === 'top' ? 'top' : p === 'bottom' ? 'bottom' : p === 'right' ? 'right' : null
}

function finish(c: Cx, body: Opt): EChartsCoreOption {
  const animate = c.interactive && !c.ctx.reducedMotion
  const o: Opt = {
    color: c.th.series,
    backgroundColor: 'transparent',
    textStyle: { fontFamily: c.th.fontFamily, color: c.th.text },
    animation: animate,
    ...(animate ? { animationDuration: 320, animationDurationUpdate: 240 } : {}),
    aria: { enabled: true, label: { description: describeChart(c.spec, c.locale, c.S) }, decal: { show: !!c.ctx.decal } },
    ...body,
  }
  if (!c.interactive) delete o.tooltip
  return o as EChartsCoreOption
}

function valueFmt(c: Cx, axisNf?: NumberFormat, percent = false): (n: number) => string {
  const nf = c.f.labels?.format ?? axisNf ?? c.f.numbers ?? (percent ? { style: 'percent', decimals: 0 } : undefined)
  return numberFormatter(nf, c.locale)
}

// ---- axes -------------------------------------------------------------------------------------------------------------------------------
function axisText(c: Cx): Opt {
  return { color: c.th.textMuted, fontSize: 11, fontFamily: c.th.fontFamily }
}
function categoryAxis(c: Cx, cats: string[], o: { horizontal: boolean; boundaryGap: boolean; fmt?: NumberFormat; which?: 'x' | 'y'; hideName?: boolean }): Opt {
  const af = c.f.axes?.[o.which ?? 'x']
  const title = af?.title
  return {
    type: 'category',
    data: cats.map((s) => plain(s, 60)),
    boundaryGap: o.boundaryGap,
    inverse: o.horizontal ? !af?.reverse : !!af?.reverse,
    show: af?.hidden !== true,
    axisLine: { lineStyle: { color: c.th.axis } },
    axisTick: { show: false },
    axisLabel: { ...axisText(c), hideOverlap: true, ...(o.horizontal ? { width: 120, overflow: 'truncate' } : { interval: 'auto' }) },
    splitLine: { show: af?.grid === true, lineStyle: { color: c.th.grid } },
    ...(typeof title === 'string' && title ? { name: plain(title, 60), nameLocation: o.horizontal ? 'end' : 'middle', nameGap: o.horizontal ? 8 : 28, nameTextStyle: axisText(c) } : {}),
  }
}
function valueAxis(c: Cx, which: 'x' | 'y' | 'y2', o: { zeroDefault: boolean; percent?: boolean; position?: 'left' | 'right'; noGrid?: boolean; pad?: number }): Opt {
  const af = c.f.axes?.[which]
  const log = af?.scale === 'log'
  const zero = af?.zero ?? (o.percent ? true : o.zeroDefault)
  const fmt = numberFormatter(af?.format ?? c.f.numbers ?? (o.percent ? { style: 'percent', decimals: 0 } : undefined), c.locale)
  const title = af?.title
  return {
    type: log ? 'log' : 'value',
    ...(log ? {} : { scale: !zero }),
    ...(af?.min !== undefined ? { min: af.min } : o.percent ? { min: 0 } : {}),
    ...(af?.max !== undefined ? { max: af.max } : o.percent ? { max: 1 } : {}),
    ...(af?.ticks !== undefined ? { splitNumber: af.ticks } : {}),
    ...(o.pad && !log && !zero ? { boundaryGap: [o.pad, o.pad] } : {}),
    inverse: !!af?.reverse,
    show: af?.hidden !== true,
    ...(o.position ? { position: o.position } : {}),
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { ...axisText(c), formatter: (v: number) => fmt(v) },
    splitLine: { show: af?.grid !== false && !o.noGrid, lineStyle: { color: c.th.grid } },
    ...(typeof title === 'string' && title ? { name: plain(title, 60), nameLocation: 'end', nameTextStyle: { ...axisText(c), align: which === 'y2' ? 'right' : 'left' } } : {}),
  }
}

interface Grid {
  left: number; right: number; top: number; bottom: number
}
function gridFor(c: Cx, o: { legend: boolean; xTitle?: boolean; yTitle?: boolean; slider?: boolean; sliderSide?: 'bottom' | 'right'; endLabelWidth?: number; y2?: boolean }): Opt {
  const g: Grid = { left: 8, right: 16, top: 14, bottom: 8 }
  const place = o.legend ? legendPlace(c) : null
  if (place === 'top') g.top += 30
  if (place === 'bottom') g.bottom += 30
  if (place === 'right') g.right += 110
  if (o.yTitle) g.top += 20
  if (o.xTitle) g.bottom += 24
  if (o.slider) g[o.sliderSide ?? 'bottom'] += o.sliderSide === 'right' ? 34 : 38
  if (o.endLabelWidth) g.right += o.endLabelWidth
  return { ...g, containLabel: true }
}
function zoomOpt(c: Cx, horizontal: boolean): Opt | null {
  if (!c.interactive || !zoomable(c.spec)) return null
  const axis = horizontal ? { yAxisIndex: 0 } : { xAxisIndex: 0 }
  return {
    dataZoom: [
      { type: 'inside', ...axis, filterMode: 'filter' },
      {
        type: 'slider', ...axis, filterMode: 'filter', height: horizontal ? undefined : 18, width: horizontal ? 18 : undefined, ...(horizontal ? { right: 6, orient: 'vertical' } : { bottom: 6 }),
        borderColor: c.th.grid, fillerColor: `${heatColor(c.th.surface, c.th.series[0] ?? c.th.accent, 0.25)}`, backgroundColor: c.th.grid, handleSize: 14,
        textStyle: { color: c.th.textMuted, fontSize: 10 }, dataBackground: { lineStyle: { color: c.th.axis }, areaStyle: { color: c.th.grid } },
      },
    ],
  }
}

// ---- labels ---------------------------------------------------------------------------------------------------------------------------
type LabelShow = NonNullable<ChartFormat['labels']>['show']
function pickIdx(show: LabelShow, vals: Num[], hlIdx: Set<number>): Set<number> {
  const ok = vals.flatMap((v, i) => (v === null ? [] : [i]))
  const out = new Set<number>()
  if (!ok.length) return out
  const arg = (cmp: (a: number, b: number) => boolean): number => ok.reduce((b, i) => (cmp(vals[i] as number, vals[b] as number) ? i : b), ok[0] as number)
  switch (show) {
    case 'last': out.add(ok[ok.length - 1] as number); break
    case 'ends': out.add(ok[0] as number); out.add(ok[ok.length - 1] as number); break
    case 'max': out.add(arg((a, b) => a > b)); break
    case 'min': out.add(arg((a, b) => a < b)); break
    case 'extremes': out.add(arg((a, b) => a > b)); out.add(arg((a, b) => a < b)); break
    case 'highlighted': hlIdx.forEach((i) => vals[i] !== null && out.add(i)); break
    default: break
  }
  return out
}

// ---- annotations: resolved to indices, attached to one series -------------------------------------------------------------------------
interface AnnoCtx {
  cats: string[] // category axis labels (empty for value x)
  names: string[]
  vals: Num[][] // per series, aligned to cats (or the y values of a scatter)
  horizontal: boolean
  axisOf: (s: number) => 'y' | 'y2'
  xs?: number[] // scatter x values
  /** scatter: a point reference `(series?, label)` resolved through per-group point tables; s = the group (the series that carries the note) */
  pointRef?: (series: string | undefined, label: string) => { s: number; xy: [number, number] } | null
}
const TONE = (c: Cx, tone: string | undefined): string => (tone === 'alert' ? c.th.negative : tone === 'target' ? c.th.accent : c.th.textMuted)

function annotationMarks(c: Cx, a: AnnoCtx): { target: number; marks: Opt }[] {
  const list: Annotation[] = c.f.annotations ?? []
  if (!list.length) return []
  const catIx = firstIndex(a.cats)
  const nameIx = firstIndex(a.names)
  const out = new Map<number, { markLine: Opt[]; markArea: Opt[][]; markPoint: Opt[] }>()
  const slot = (s: number) => {
    let e = out.get(s)
    if (!e) out.set(s, (e = { markLine: [], markArea: [], markPoint: [] }))
    return e
  }
  // a line or band on a value axis rides the first series bound to THAT axis (a combo's series 0 may be on y2)
  const onAxis = (axis: 'y' | 'y2'): number => Math.max(0, a.names.findIndex((_, s) => a.axisOf(s) === axis))
  const valueKey = a.horizontal ? 'xAxis' : 'yAxis'
  const catKey = a.horizontal ? 'yAxis' : 'xAxis'
  const isScatter = !!a.xs
  const statOf = (axis: 'y' | 'y2' | 'x', stat: 'mean' | 'median'): number | null => {
    if (axis === 'x') return a.xs ? referenceStat(a.xs, stat) : null
    const vs: number[] = []
    a.vals.forEach((v, s) => {
      if (isScatter || a.axisOf(s) === axis) for (const x of v) if (x !== null) vs.push(x)
    })
    return referenceStat(vs, stat)
  }
  const catRef = (v: number | string): number | null => {
    const k = catIx.get(plain(v, 400))
    return k === undefined ? null : k
  }
  const numOr = (axis: 'x' | 'y' | 'y2', v: number | string): number | null => {
    if (v === 'mean' || v === 'median') return statOf(axis, v)
    return typeof v === 'number' && finiteNum(v) ? v : null
  }
  for (const an of list) {
    if (an.kind === 'line') {
      const label = an.label ? plain(an.label, 60) : null
      const color = TONE(c, an.tone)
      let datum: Opt | null = null
      let text = label
      if (an.axis === 'x' && !isScatter) {
        const k = catRef(an.value)
        if (k !== null) datum = { [catKey]: k }
      } else {
        const v = numOr(an.axis, an.value)
        if (v !== null) {
          datum = { [isScatter && an.axis === 'x' ? 'xAxis' : isScatter ? 'yAxis' : valueKey]: v }
          if (an.value === 'mean' || an.value === 'median') text = text ?? `${an.value === 'mean' ? c.S.mean : c.S.median}: ${c.fmt(v)}`
        }
      }
      if (!datum) continue
      const target = an.axis === 'y2' ? onAxis('y2') : an.axis === 'y' ? onAxis('y') : 0
      slot(target).markLine.push({ ...datum, lineStyle: { color, type: an.tone === 'target' ? 'solid' : 'dashed', width: 1.5 }, label: { show: !!text, formatter: () => text ?? '', position: 'insideEndTop', color, fontSize: 11, fontFamily: c.th.fontFamily } })
    } else if (an.kind === 'band') {
      const color = an.tone === 'alert' ? c.th.negative : c.th.axis
      const text = an.label ? plain(an.label, 60) : null
      let pair: [Opt, Opt] | null = null
      if (an.axis === 'x' && !isScatter) {
        const k0 = catRef(an.from)
        const k1 = catRef(an.to)
        if (k0 !== null && k1 !== null) pair = [{ [catKey]: Math.min(k0, k1) }, { [catKey]: Math.max(k0, k1) }]
      } else {
        const v0 = numOr('y', an.from)
        const v1 = numOr('y', an.to)
        const key = isScatter && an.axis === 'x' ? 'xAxis' : isScatter ? 'yAxis' : valueKey
        if (v0 !== null && v1 !== null) pair = [{ [key]: Math.min(v0, v1) }, { [key]: Math.max(v0, v1) }]
      }
      if (!pair) continue
      pair[0] = { ...pair[0], itemStyle: { color, opacity: an.tone === 'alert' ? 0.12 : 0.35 }, label: { show: !!text, formatter: () => text ?? '', position: 'insideTopLeft', color: c.th.textMuted, fontSize: 11 } }
      slot(an.axis === 'y' ? onAxis('y') : 0).markArea.push(pair)
    } else {
      const text = plain(an.text, 80)
      let coord: [number, number] | null = null
      let target = 0 // the series the note rides: its own axis and scale
      if ('label' in an.at) {
        if (isScatter) {
          const r = a.pointRef?.(an.at.series, plain(an.at.label, 400))
          if (r) {
            coord = r.xy
            target = r.s
          }
        } else {
          const k = catIx.get(plain(an.at.label, 400))
          const sIdx = an.at.series === undefined ? 0 : nameIx.get(plain(an.at.series, 400))
          const v = k !== undefined && sIdx !== undefined ? a.vals[sIdx]?.[k] : null
          if (k !== undefined && sIdx !== undefined && v !== null && v !== undefined) {
            coord = a.horizontal ? [v, k] : [k, v]
            target = sIdx
          }
        }
      } else if (finiteNum(an.at.x) && finiteNum(an.at.y)) coord = [an.at.x, an.at.y]
      if (!coord) continue
      slot(target).markPoint.push({ coord, symbol: 'circle', symbolSize: 9, itemStyle: { color: c.th.accent, borderColor: c.th.surface, borderWidth: 2 }, label: { show: true, formatter: () => text, position: 'top', distance: 10, color: c.th.text, backgroundColor: c.th.surface, borderColor: c.th.axis, borderWidth: 1, borderRadius: 4, padding: [3, 6], fontSize: 11, fontFamily: c.th.fontFamily } })
    }
  }
  return [...out.entries()].map(([target, e]) => ({
    target,
    marks: {
      ...(e.markLine.length ? { markLine: { silent: true, symbol: 'none', animation: false, data: e.markLine } } : {}),
      ...(e.markArea.length ? { markArea: { silent: true, animation: false, data: e.markArea } } : {}),
      ...(e.markPoint.length ? { markPoint: { silent: true, animation: false, data: e.markPoint } } : {}),
    },
  }))
}

// ---- the series charts: bar, line, area, combo, histogram -------------------------------------------------------------------------------
function categories(series: readonly Series[]): { cats: string[]; vals: Num[][] } {
  const ix = new Map<string, number>()
  const cats: string[] = []
  for (const s of series)
    for (const p of s.data)
      if (!ix.has(p.label)) {
        ix.set(p.label, cats.length)
        cats.push(p.label)
      }
  const vals = series.map((s) => {
    const v: Num[] = cats.map(() => null)
    const seen = new Set<number>()
    for (const p of s.data) {
      const k = ix.get(p.label) as number
      if (seen.has(k)) continue
      seen.add(k)
      v[k] = finiteNum(p.value) ? p.value : null
    }
    return v
  })
  return { cats, vals }
}

function cartesian(c: Cx): EChartsCoreOption {
  const { spec, f, th } = c
  const d = spec.data as { series?: Series[]; distributions?: Array<{ name: string; values: number[] }> }
  let series: Series[]
  if (d.series) series = sortSeries(d.series, f.sort, c.locale)
  else {
    // a histogram of raw values: bin them here, the model never computes derived numbers
    const first = d.distributions?.[0]
    series = first ? [{ name: first.name, data: binValues(first.values, f.bins).map((b) => ({ label: b.label, value: b.value })) }] : []
  }
  const percent = f.stack === 'percent' && (spec.type === 'bar' || spec.type === 'area')
  if (percent) series = percentStack(series)
  const { cats, vals } = categories(series)
  const names = series.map((s) => s.name)
  const horizontal = spec.type === 'bar' && f.orientation === 'horizontal'
  const hl = resolveHl(c, names, cats)
  const sfOf = resolveSeriesFormats(f.series, names)
  const stacked = (f.stack === 'stacked' || percent) && (spec.type === 'bar' || spec.type === 'area')
  const kindOf = (i: number): 'bar' | 'line' | 'area' => {
    const sf = sfOf[i]
    if (spec.type === 'combo') return sf?.mark ?? (i === 0 ? 'bar' : 'line')
    return spec.type === 'area' ? 'area' : spec.type === 'line' ? 'line' : 'bar'
  }
  const axisOf = (i: number): 'y' | 'y2' => (spec.type === 'combo' && sfOf[i]?.axis === 'y2' ? 'y2' : 'y')
  const hasY2 = names.some((_, i) => axisOf(i) === 'y2')
  const hist = spec.type === 'histogram'
  const fmt = valueFmt(c, f.axes?.y?.format, percent)
  const show = f.labels?.show ?? 'none'
  const pos = f.labels?.position ?? 'auto'
  const direct = f.legend?.position === 'direct'
  const multi = series.length > 1
  const lineLike = series.map((_, i) => kindOf(i) !== 'bar')
  const mixed = lineLike.some(Boolean) && lineLike.some((x) => !x) // bars and lines in one chart (a combo)
  const endW = direct && lineLike.some(Boolean) ? Math.min(140, 18 + Math.max(...names.map((n) => Math.min(plain(n, 24).length, 24))) * 6.5) : 0
  const showSymbols = (n: number) => (f.markers === 'all' ? true : f.markers === 'none' ? false : n <= 24)

  const serColor = (i: number): string => (hl.series.size && hl.mute && !hl.series.has(i) ? th.muted : at(th.series, i % th.series.length))
  const built: Opt[] = series.map((s, i) => {
    const kind = kindOf(i)
    const sf = sfOf[i]
    const color = serColor(i)
    const v = at(vals, i)
    const lab = (position: string, extra: Opt = {}): Opt => ({ show: true, position, color: th.text, fontSize: 11, fontFamily: th.fontFamily, formatter: (p: any) => fmt(lastNum(p.value) ?? NaN), ...extra })
    // in a combo the bars' labels sit inside them, so they never meet the labels of a line drawn over them; a line label sits on a small surface-coloured pill to read over any fill (an SVG text stroke would blur the glyphs)
    const barPos = pos === 'inside' || (pos === 'auto' && (stacked || mixed)) ? 'inside' : horizontal ? 'right' : 'top'
    const position = kind === 'bar' ? barPos : 'top'
    const labelColor = kind === 'bar' && position === 'inside' ? readableOn(color, [th.text, th.surface]) : th.text
    const pill: Opt = kind === 'bar' ? {} : { backgroundColor: th.surface, borderRadius: 3, padding: [1, 4] }
    const hlIdx = new Set<number>()
    cats.forEach((_, k) => (hit(hl, i, k) || (hl.series.has(i) && show === 'highlighted')) && hlIdx.add(k))
    const chosen = show === 'all' || show === 'none' ? null : pickIdx(show, v, hlIdx)
    const directBar = direct && kind === 'bar' && show === 'none'
    const lastIdx = v.reduce<number>((b, x, k) => (x === null ? b : k), -1)
    const hasPointHl = hl.points.some((p) => p.s === null || p.s === i)
    const data = v.map((x, k) => {
      const o: Opt = { value: x }
      let need = false
      const isHit = hit(hl, i, k)
      if (hl.points.length && hl.mute && kind === 'bar') {
        need = true
        if (series.length === 1) o.itemStyle = { color: isHit ? th.accent : th.muted }
        else o.itemStyle = { color, opacity: isHit ? 1 : 0.35 }
      } else if (isHit && kind !== 'bar') {
        need = true
        Object.assign(o, { symbol: 'circle', symbolSize: 9, itemStyle: { color: th.accent, borderColor: th.surface, borderWidth: 2 } })
      } else if (hasPointHl && kind !== 'bar') {
        need = true
        o.symbolSize = 0
      }
      if (chosen?.has(k)) {
        need = true
        o.label = lab(position, { color: labelColor, ...pill })
      } else if (directBar && k === lastIdx) {
        need = true
        o.label = lab(position, { formatter: () => plain(at(names, i), 40) })
      }
      return need ? o : x
    })
    const base: Opt = {
      id: `s${i}`,
      name: plain(s.name, 60),
      data,
      emphasis: { focus: 'series' },
      label: show === 'all' ? lab(position, { color: labelColor, ...pill }) : { show: false },
      ...(axisOf(i) === 'y2' ? { yAxisIndex: 1 } : {}),
    }
    if (kind === 'bar') {
      return {
        ...base, type: 'bar', barMaxWidth: hist ? undefined : 48, ...(hist ? { barCategoryGap: 0 } : { barCategoryGap: '38%' }), itemStyle: { color, ...(hist ? { borderColor: th.surface, borderWidth: 1 } : { borderRadius: stacked ? 0 : horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0] }) },
        ...(stacked ? { stack: 'total' } : {}),
      }
    }
    const role = sf?.role
    const dashed = sf?.dashed || role === 'forecast' || role === 'target' || role === 'benchmark'
    const lineColor = role === 'benchmark' ? th.textMuted : color
    return {
      ...base,
      type: 'line',
      smooth: false,
      step: f.curve === 'step' ? 'end' : false,
      showSymbol: role === 'target' ? false : showSymbols(cats.length) || hasPointHl,
      symbol: role === 'forecast' ? 'emptyCircle' : 'circle',
      symbolSize: 6,
      connectNulls: false,
      lineStyle: { color: lineColor, width: role === 'target' ? 1.5 : 2.5, ...(dashed ? { type: 'dashed' } : {}) },
      itemStyle: { color: lineColor },
      ...(kind === 'area' ? { areaStyle: { color: lineColor, opacity: stacked ? 0.55 : 0.2 } } : {}),
      ...(stacked && kind === 'area' ? { stack: 'total' } : {}),
      ...(direct ? { endLabel: { show: true, formatter: () => plain(at(names, i), 24), color: lineColor, distance: 6, fontSize: 11, fontFamily: th.fontFamily } } : {}),
    }
  })

  const marks = annotationMarks(c, { cats, names, vals, horizontal, axisOf })
  for (const m of marks) if (built[m.target]) Object.assign(built[m.target] as Opt, m.marks)

  const zoom = zoomOpt(c, horizontal)
  const catAx = categoryAxis(c, cats, { horizontal, boundaryGap: !lineLike.every(Boolean) || hist })
  const valAx = valueAxis(c, 'y', { zeroDefault: built.some((b) => b.type === 'bar') || spec.type === 'area', percent })
  const axes: Opt = horizontal ? { yAxis: catAx, xAxis: valAx } : { xAxis: catAx, yAxis: hasY2 ? [valAx, valueAxis(c, 'y2', { zeroDefault: false, position: 'right', noGrid: true })] : valAx }
  const leg = legendOpt(c, names, series.length, true)
  return finish(c, {
    ...axes,
    grid: gridFor(c, { legend: !!leg, xTitle: !horizontal && !!f.axes?.x?.title, yTitle: !!(horizontal ? f.axes?.x?.title : f.axes?.y?.title), slider: !!zoom, sliderSide: horizontal ? 'right' : 'bottom', endLabelWidth: endW }),
    ...(leg ? { legend: leg } : {}),
    ...(zoom ?? {}),
    tooltip: axisTooltip(c, fmt, hist || spec.type === 'bar' ? 'shadow' : 'line'),
    series: built,
  })
  void multi
}

// ---- scatter and bubble --------------------------------------------------------------------------------------------------------------
function scatter(c: Cx): EChartsCoreOption {
  const { spec, f, th } = c
  const pts = (spec.data as { points: Array<{ x: number; y: number; size?: number; label?: string; group?: string }> }).points
  const groups: string[] = []
  const gix = new Map<string, number>()
  for (const p of pts) {
    const g = p.group ?? ''
    if (!gix.has(g)) (gix.set(g, groups.length), groups.push(g))
  }
  // points -> groups and labels -> points, resolved once to indices. A reference `(series?, label)` is looked up in that group's table (or, without a
  // series, in every group's), never in one chart-wide label map: two groups may both have a point called 'shared'.
  const groupOf = pts.map((p) => gix.get(p.group ?? '') as number)
  const idxsByGroup: number[][] = groups.map(() => [])
  groupOf.forEach((g, i) => idxsByGroup[g]?.push(i))
  const labelsByGroup: Array<Map<string, number[]>> = groups.map(() => new Map())
  const labelsAny = new Map<string, number[]>()
  pts.forEach((p, i) => {
    if (p.label === undefined) return
    const m = labelsByGroup[groupOf[i] as number] as Map<string, number[]>
    m.set(p.label, [...(m.get(p.label) ?? []), i])
    labelsAny.set(p.label, [...(labelsAny.get(p.label) ?? []), i])
  })
  const groupIx = firstIndex(groups)
  const pointsOf = (series: string | undefined, label: string): number[] => {
    if (series === undefined) return labelsAny.get(label) ?? []
    const g = groupIx.get(plain(series, 400))
    return g === undefined ? [] : (labelsByGroup[g]?.get(label) ?? [])
  }
  const hl = resolveHl(c, groups, [])
  const hlPts = new Set<number>()
  for (const r of f.highlight?.points ?? []) for (const i of pointsOf(r.series, plain(r.label, 400))) hlPts.add(i)
  const bubble = spec.type === 'bubble'
  const maxSize = Math.max(1e-9, ...pts.map((p) => (finiteNum(p.size) ? p.size : 0)))
  const show = f.labels?.show ?? 'none'
  const fmtX = numberFormatter(f.axes?.x?.format ?? f.numbers, c.locale)
  const fmtY = numberFormatter(f.axes?.y?.format ?? f.numbers, c.locale)
  const diam = bubble ? Math.max(28, Math.min(56, c.ctx.width / 11)) : 9
  const built: Opt[] = groups.map((g, gi) => {
    const idxs = idxsByGroup[gi] as number[]
    const hitSeries = hl.series.size && hl.mute && !hl.series.has(gi)
    const color = hitSeries ? th.muted : at(th.series, gi % th.series.length)
    const data = idxs.map((i) => {
      const p = at(pts, i)
      const isHit = hlPts.has(i)
      const labelOn = show === 'all' || (show === 'highlighted' && isHit)
      const dim = hlPts.size > 0 && hl.mute && !isHit
      return {
        name: p.label ?? '',
        value: bubble ? [p.x, p.y, p.size ?? 0] : [p.x, p.y],
        itemStyle: { color: isHit ? th.accent : dim ? th.muted : color, opacity: bubble ? 0.75 : 1, borderColor: th.surface, borderWidth: 1 },
        label: { show: labelOn && !!p.label, position: 'top', formatter: () => plain(p.label, 40), color: th.text, fontSize: 11 },
      }
    })
    return {
      id: `g${gi}`, name: plain(g, 60), type: 'scatter', data, emphasis: { focus: 'series' },
      symbolSize: bubble ? (v: number[]) => Math.max(0, diam * Math.sqrt((v[2] ?? 0) / maxSize)) : diam,
      ...(spec.type === 'scatter' ? { symbol: ['circle', 'rect', 'triangle', 'diamond'][gi % 4] } : {}),
    }
  })
  const pointRef = (series: string | undefined, label: string) => {
    const i = pointsOf(series, label)[0]
    return i === undefined ? null : { s: groupOf[i] as number, xy: [at(pts, i).x, at(pts, i).y] as [number, number] }
  }
  const marks = annotationMarks(c, { cats: [], names: groups, vals: idxsByGroup.map((ix) => ix.map((i) => at(pts, i).y)), horizontal: false, axisOf: () => 'y', xs: pts.map((p) => p.x), pointRef })
  for (const m of marks) if (built[m.target]) Object.assign(built[m.target] as Opt, m.marks)
  const leg = legendOpt(c, groups, groups.length, true)
  return finish(c, {
    // padded, so a marker (a bubble) at the extreme of an axis is not cut off and its label does not meet the axis labels
    xAxis: valueAxis(c, 'x', { zeroDefault: false, pad: bubble ? 0.12 : 0.06 }),
    yAxis: valueAxis(c, 'y', { zeroDefault: false, pad: bubble ? 0.12 : 0.06 }),
    grid: gridFor(c, { legend: !!leg, xTitle: !!f.axes?.x?.title, yTitle: !!f.axes?.y?.title }),
    ...(leg ? { legend: leg } : {}),
    tooltip: tooltipBase(c, 'item', (p: any) => {
      const v: unknown[] = Array.isArray(p?.value) ? p.value : []
      const lines = [row(p?.color, 'x', fmtX(Number(v[0]))), row(p?.color, 'y', fmtY(Number(v[1])))]
      if (bubble && finiteNum(v[2])) lines.push(row(p?.color, c.S.value, c.fmt(v[2])))
      return head(p?.name || p?.seriesName || '') + lines.join('')
    }),
    series: built,
  })
}

// ---- box ------------------------------------------------------------------------------------------------------------------------------
function box(c: Cx): EChartsCoreOption {
  const { f, th } = c
  const dists = (c.spec.data as { distributions: Array<{ name: string; values: number[] }> }).distributions
  const names = dists.map((x) => x.name)
  const stats = dists.map((x) => boxStats(x.values))
  const horizontal = f.orientation === 'horizontal'
  const hl = resolveHl(c, names, names)
  const fill0 = heatColor(th.surface, at(th.series, 0), 0.22)
  const pt = (k: number, v: number): number[] => (horizontal ? [v, k] : [k, v])
  const data = stats.map((s, k) => {
    const dim = (hl.series.size || hl.points.length) && hl.mute && !hl.series.has(k) && !hit(hl, k, k) && !hl.points.some((p) => p.k === k)
    return { value: s ? [s.low, s.q1, s.median, s.q3, s.high] : [], itemStyle: { color: dim ? th.grid : fill0, borderColor: dim ? th.muted : at(th.series, 0), borderWidth: 1.5 } }
  })
  const out: number[][] = []
  stats.forEach((s, k) => s?.outliers.forEach((v) => out.push(pt(k, v))))
  const fmt = valueFmt(c, f.axes?.y?.format)
  const cat = categoryAxis(c, names, { horizontal, boundaryGap: true })
  const val = valueAxis(c, 'y', { zeroDefault: false })
  const marks = annotationMarks(c, { cats: names, names, vals: [stats.map((s) => (s ? s.median : null))], horizontal, axisOf: () => 'y' })
  const series: Opt[] = [
    { id: 's0', name: '', type: 'boxplot', layout: horizontal ? 'vertical' : 'horizontal', data, boxWidth: [10, 56], emphasis: { focus: 'series' } },
    ...(out.length ? [{ id: 'h0', type: 'scatter', data: out, symbolSize: 6, itemStyle: { color: at(th.series, 0), opacity: 0.8 }, silent: false }] : []),
  ]
  for (const m of marks) Object.assign(series[0] as Opt, m.marks)
  return finish(c, {
    ...(horizontal ? { yAxis: cat, xAxis: val } : { xAxis: cat, yAxis: val }),
    grid: gridFor(c, { legend: false, yTitle: !!f.axes?.y?.title }),
    tooltip: tooltipBase(c, 'item', (p: any) => {
      if (p?.seriesType === 'boxplot') {
        const s = stats[p.dataIndex]
        if (!s) return ''
        const L = [['max', s.high], ['Q3', s.q3], ['median', s.median], ['Q1', s.q1], ['min', s.low]] as const
        return head(names[p.dataIndex]) + L.map(([n, v]) => row(null, n, fmt(v))).join('')
      }
      const v = Array.isArray(p?.value) ? Number(p.value[horizontal ? 0 : 1]) : NaN
      return head(names[Array.isArray(p?.value) ? Number(p.value[horizontal ? 1 : 0]) : -1] ?? '') + row(null, c.S.value, fmt(v))
    }),
    series,
  })
}

// ---- heatmap ---------------------------------------------------------------------------------------------------------------------------
function heatmap(c: Cx): EChartsCoreOption {
  const { f, th } = c
  const m = pivotMatrix((c.spec.data as { series: Series[] }).series)
  const cells: Array<{ value: number[]; itemStyle: Opt; label: Opt }> = []
  const lo = m.min ?? 0
  const hi = m.max ?? 1
  const span = hi > lo ? hi - lo : 1
  const fmt = valueFmt(c, undefined)
  const hlLabels = new Set((f.highlight?.points ?? []).map((p) => plain(p.label, 400)))
  const dimOn = hlLabels.size > 0 && (f.highlight?.others ?? 'muted') === 'muted'
  const showLabel = f.labels?.show === undefined ? m.rowLabels.length * m.colLabels.length <= 80 : f.labels.show !== 'none'
  m.cells.forEach((r, ri) => r.forEach((v, ci) => {
    if (v === null) return
    const fillc = heatColor(th.seqLow, th.seqHigh, (v - lo) / span)
    const dim = dimOn && !hlLabels.has(at(m.rowLabels, ri)) && !hlLabels.has(at(m.colLabels, ci))
    cells.push({ value: [ci, ri, v], itemStyle: { opacity: dim ? 0.25 : 1 }, label: { show: showLabel, color: readableOn(fillc, [th.text, th.surface]), formatter: () => fmt(v), fontSize: 11 } })
  }))
  const tip = tooltipBase(c, 'item', (p: any) => {
    const v: unknown[] = Array.isArray(p?.value) ? p.value : []
    return head(`${plain(m.rowLabels[Number(v[1])] ?? '', 60)} × ${plain(m.colLabels[Number(v[0])] ?? '', 60)}`) + row(null, f.valueLabel ?? c.S.value, finiteNum(v[2]) ? fmt(v[2]) : '—')
  })
  return finish(c, {
    xAxis: { ...categoryAxis(c, m.colLabels, { horizontal: false, boundaryGap: true }), splitArea: { show: false } },
    yAxis: { ...categoryAxis(c, m.rowLabels, { horizontal: true, boundaryGap: true, which: 'y' }), inverse: true },
    grid: { left: 8, right: 16, top: 12, bottom: 56, containLabel: true },
    visualMap: { type: 'continuous', min: lo, max: hi, orient: 'horizontal', left: 'center', bottom: 6, calculable: false, itemWidth: 12, itemHeight: 140, inRange: { color: [th.seqLow, th.seqHigh] }, textStyle: { color: th.textMuted, fontSize: 11 }, formatter: (v: number) => fmt(v), text: [fmt(hi), fmt(lo)] },
    tooltip: tip,
    series: [{ id: 's0', type: 'heatmap', data: cells, itemStyle: { borderColor: th.surface, borderWidth: 2, borderRadius: 3 }, emphasis: { itemStyle: { borderColor: th.text, borderWidth: 1 } } }],
  })
}

// ---- part-to-whole: pie, donut, funnel, treemap -----------------------------------------------------------------------------------------
function pieLike(c: Cx): EChartsCoreOption {
  const { spec, f, th } = c
  const donut = spec.type === 'donut'
  const s = sortSeries((spec.data as { series: Series[] }).series, f.sort, c.locale)[0]
  const pts = (s?.data ?? []).filter((p) => finiteNum(p.value))
  const cats = pts.map((p) => p.label)
  const hl = resolveHl(c, [s?.name ?? ''], cats)
  const total = pts.reduce((a, p) => a + (p.value as number), 0)
  const show = f.labels?.show ?? (pts.length <= 8 ? 'all' : 'none')
  const fmt = valueFmt(c, undefined)
  const data = pts.map((p, k) => {
    const isHit = hit(hl, 0, k) || hl.series.has(0)
    const dim = hl.points.length > 0 && hl.mute && !isHit
    return {
      id: `d${k}`, name: plain(p.label, 60), value: p.value,
      itemStyle: { color: at(th.series, k % th.series.length), borderColor: th.surface, borderWidth: 2, opacity: dim ? 0.3 : 1 },
      ...(isHit && hl.points.length ? { selected: true } : {}),
      label: { show: show === 'all' || (show === 'highlighted' && isHit) },
    }
  })
  const leg = legendOpt(c, [], pts.length, false)
  const forced = f.legend?.position && f.legend.position !== 'auto' && f.legend.position !== 'none' && f.legend.position !== 'direct'
  return finish(c, {
    ...(leg && forced ? { legend: leg } : {}),
    tooltip: itemTooltip(c, fmt),
    ...(donut ? { title: { text: fmt(total), subtext: c.S.total, left: 'center', top: '40%', textStyle: { color: th.text, fontSize: 20, fontWeight: 600, fontFamily: th.fontFamily }, subtextStyle: { color: th.textMuted, fontSize: 11, fontFamily: th.fontFamily } } } : {}),
    series: [{
      id: 's0', type: 'pie', radius: donut ? ['44%', '68%'] : [0, '68%'], center: ['50%', '52%'], sort: 'none', selectedMode: false, selectedOffset: 8, startAngle: 90,
      avoidLabelOverlap: true, data, emphasis: { focus: 'self', scaleSize: 6 },
      label: { color: th.text, fontSize: 11, fontFamily: th.fontFamily, formatter: (p: any) => `${plain(p.name, 24)} ${fmt(Number(p.value))}` },
      labelLine: { lineStyle: { color: th.axis } },
    }],
  })
}

function funnel(c: Cx): EChartsCoreOption {
  const { f, th } = c
  const s = sortSeries((c.spec.data as { series: Series[] }).series, f.sort, c.locale)[0]
  const pts = (s?.data ?? []).filter((p) => finiteNum(p.value))
  const hl = resolveHl(c, [s?.name ?? ''], pts.map((p) => p.label))
  const fmt = valueFmt(c, undefined)
  const show = f.labels?.show ?? 'all'
  const n = pts.length
  const data = pts.map((p, k) => {
    const fillc = heatColor(th.accent, th.seqLow, n > 1 ? (k / (n - 1)) * 0.7 : 0)
    const isHit = hit(hl, 0, k)
    const dim = hl.points.length > 0 && hl.mute && !isHit
    return { id: `d${k}`, name: plain(p.label, 60), value: p.value, itemStyle: { color: fillc, borderColor: th.surface, borderWidth: 2, opacity: dim ? 0.3 : 1 }, label: { show: show === 'all' || (show === 'highlighted' && isHit), color: readableOn(dim ? heatColor(fillc, th.surface, 0.7) : fillc, [th.text, th.surface]) } }
  })
  return finish(c, {
    tooltip: itemTooltip(c, fmt),
    series: [{ id: 's0', type: 'funnel', sort: 'none', left: '8%', right: '8%', top: 8, bottom: 8, gap: 3, minSize: '12%', data, label: { position: 'inside', fontSize: 12, fontFamily: th.fontFamily, formatter: (p: any) => `${plain(p.name, 24)}  ${fmt(Number(p.value))}` }, emphasis: { focus: 'self' } }],
  })
}

function treemap(c: Cx): EChartsCoreOption {
  const { f, th } = c
  let items = (c.spec.data as { items: Array<{ label: string; value: number; parent?: string }> }).items
  if (f.sort && f.sort.by !== 'given') {
    const sign = (f.sort.order ?? (f.sort.by === 'value' ? 'desc' : 'asc')) === 'desc' ? -1 : 1
    items = items.map((x, i) => ({ x, i })).sort((a, b) => (f.sort?.by === 'value' ? sign * (a.x.value - b.x.value) : sign * a.x.label.localeCompare(b.x.label, c.locale, { numeric: true })) || a.i - b.i).map((e) => e.x)
  }
  const labelIx = firstIndex(items.map((i) => i.label))
  const kids = new Map<string, number[]>()
  items.forEach((it, i) => {
    if (it.parent !== undefined) kids.set(it.parent, [...(kids.get(it.parent) ?? []), i])
  })
  const hl = resolveHl(c, [''], items.map((i) => i.label))
  const hlSet = new Set(hl.points.map((p) => p.k))
  const fmt = valueFmt(c, undefined)
  const roots: number[] = []
  const rootKeys: string[] = [] // a parent label that has no item of its own is a synthetic root
  items.forEach((it, i) => {
    if (it.parent === undefined || !labelIx.has(it.parent)) roots.push(i)
  })
  const seenRoot = new Set<string>()
  const seen = new Set<number>()
  const node = (i: number, color: string, depth: number): Opt => {
    seen.add(i)
    const it = at(items, i)
    const sub = depth < 2 ? (kids.get(it.label) ?? []).filter((j) => !seen.has(j)) : []
    const dim = hl.points.length > 0 && hl.mute && !hlSet.has(i)
    // a treemap ignores itemStyle.opacity, so a dimmed tile is its colour blended into the surface; the label reads on the fill it really has
    const fillc = dim ? heatColor(color, th.surface, 0.72) : color
    return { id: `t${i}`, name: plain(it.label, 60), ...(sub.length ? {} : { value: it.value }), itemStyle: { color: fillc }, label: { color: readableOn(fillc, [th.text, th.surface]) }, upperLabel: { color: th.text }, ...(sub.length ? { children: sub.map((j) => node(j, color, depth + 1)) } : {}) }
  }
  const data: Opt[] = []
  roots.forEach((i, r) => {
    const it = at(items, i)
    rootKeys.push(it.label)
    seenRoot.add(it.label)
    data.push(node(i, at(th.series, r % th.series.length), 1))
  })
  // children whose parent is not an item of its own: group them under a synthetic root, in first-appearance order
  const orphanParents: string[] = []
  items.forEach((it) => {
    if (it.parent !== undefined && !labelIx.has(it.parent) && !orphanParents.includes(it.parent)) orphanParents.push(it.parent)
  })
  orphanParents.forEach((p, n) => {
    const color = at(th.series, (roots.length + n) % th.series.length)
    const members = (kids.get(p) ?? []).filter((j) => !seen.has(j))
    data.push({ id: `p${n}`, name: plain(p, 60), itemStyle: { color }, children: members.map((j) => node(j, color, 2)) })
  })
  return finish(c, {
    tooltip: itemTooltip(c, fmt, (p: any) => head(p?.name ?? '') + row(null, c.S.value, finiteNum(Number(p?.value)) ? fmt(Number(p.value)) : '—')),
    series: [{
      id: 's0', type: 'treemap', roam: false, nodeClick: false, breadcrumb: { show: false }, left: 0, right: 0, top: 0, bottom: 0, data,
      label: { show: true, color: th.text, fontSize: 12, fontFamily: th.fontFamily, formatter: (p: any) => `${plain(p.name, 28)}\n${fmt(Number(p.value))}` },
      upperLabel: { show: true, height: 22, color: th.text, fontSize: 12, fontFamily: th.fontFamily },
      itemStyle: { borderColor: th.surface, borderWidth: 2, gapWidth: 2 },
      levels: [{ itemStyle: { borderColor: th.surface, borderWidth: 0, gapWidth: 4 } }, { itemStyle: { borderColor: th.surface, borderWidth: 2, gapWidth: 2 } }],
    }],
  })
}

// ---- waterfall ---------------------------------------------------------------------------------------------------------------------------
function waterfall(c: Cx): EChartsCoreOption {
  const { f, th } = c
  const s = sortSeries((c.spec.data as { series: Series[] }).series, f.sort, c.locale)[0]
  const pts = s?.data ?? []
  const cats = pts.map((p) => p.label)
  const steps = waterfallSteps(pts, f.totals ?? [])
  const hl = resolveHl(c, [s?.name ?? ''], cats)
  const fmt = valueFmt(c, f.axes?.y?.format)
  const show = f.labels?.show ?? 'all'
  const assist: number[] = []
  const main: Num[] = []
  const cross: Num[] = []
  steps.forEach((st) => {
    const lo = Math.min(st.start, st.end)
    const hi = Math.max(st.start, st.end)
    if (lo >= 0) (assist.push(lo), main.push(hi - lo), cross.push(null))
    else if (hi <= 0) (assist.push(hi), main.push(lo - hi), cross.push(null))
    else (assist.push(0), main.push(hi), cross.push(lo))
  })
  const colorOf = (k: number): string => {
    const st = at(steps, k)
    return st.kind === 'total' ? at(th.series, 0) : st.value >= 0 ? th.positive : th.negative
  }
  const signed = (n: number) => (n > 0 ? '+' : '') + fmt(n)
  const mainData = main.map((v, k) => {
    const st = at(steps, k)
    const isHit = hit(hl, 0, k)
    const dim = hl.points.length > 0 && hl.mute && !isHit
    const labelOn = show === 'all' || (show === 'highlighted' && isHit) || (show === 'last' && k === steps.length - 1)
    return { value: v, itemStyle: { color: dim ? th.muted : colorOf(k) }, label: { show: labelOn, position: 'top', color: th.text, fontSize: 11, formatter: () => (st.kind === 'total' ? fmt(st.value) : signed(st.value)) } }
  })
  const crossData = cross.map((v, k) => ({ value: v, itemStyle: { color: colorOf(k) } }))
  const marks = annotationMarks(c, { cats, names: [s?.name ?? ''], vals: [steps.map((st) => st.end)], horizontal: false, axisOf: () => 'y' })
  const series: Opt[] = [
    { id: 'h0', type: 'bar', stack: 'wf', silent: true, itemStyle: { color: 'transparent' }, emphasis: { disabled: true }, data: assist, barCategoryGap: '38%' },
    { id: 's0', name: plain(s?.name ?? '', 60), type: 'bar', stack: 'wf', data: mainData, barMaxWidth: 56, itemStyle: { borderRadius: 2 } },
    { id: 'h1', type: 'bar', stack: 'wf', silent: true, data: crossData, barMaxWidth: 56 },
  ]
  for (const m of marks) Object.assign(series[1] as Opt, m.marks)
  return finish(c, {
    xAxis: categoryAxis(c, cats, { horizontal: false, boundaryGap: true }),
    yAxis: valueAxis(c, 'y', { zeroDefault: true }),
    grid: gridFor(c, { legend: false, xTitle: !!f.axes?.x?.title, yTitle: !!f.axes?.y?.title }),
    tooltip: tooltipBase(c, 'axis', (params: any) => {
      const p = (Array.isArray(params) ? params : [params]).find((x: any) => x && x.seriesId === 's0')
      if (!p) return ''
      const st = steps[p.dataIndex]
      return st ? head(cats[p.dataIndex] ?? '') + row(colorOf(p.dataIndex), st.kind === 'total' ? c.S.total : st.value >= 0 ? c.S.increase : c.S.decrease, st.kind === 'total' ? fmt(st.value) : signed(st.value)) : ''
    }, 'shadow'),
    series,
  })
}

// ---- sankey --------------------------------------------------------------------------------------------------------------------------
function sankey(c: Cx): EChartsCoreOption {
  const { th } = c
  const d = c.spec.data as { nodes: Array<{ id: string; label?: string }>; links: Array<{ from: string; to: string; value: number }> }
  const ix = firstIndex(d.nodes.map((n) => n.id))
  const labelOf = new Map(d.nodes.map((n) => [n.id, plain(n.label ?? n.id, 40)] as const))
  const hl = resolveHl(c, [''], d.nodes.map((n) => n.label ?? n.id))
  const hlSet = new Set(hl.points.map((p) => p.k))
  const fmt = valueFmt(c, undefined)
  const data = d.nodes.map((n, i) => ({ id: `n${i}`, name: n.id, itemStyle: { color: at(th.series, i % th.series.length), opacity: hl.points.length && hl.mute && !hlSet.has(i) ? 0.3 : 1, borderColor: th.surface } }))
  const links = d.links.flatMap((l) => {
    const s = ix.get(l.from)
    const t = ix.get(l.to)
    return s === undefined || t === undefined ? [] : [{ source: s, target: t, value: l.value }]
  })
  return finish(c, {
    tooltip: tooltipBase(c, 'item', (p: any) => {
      if (p?.dataType === 'edge') {
        const s = d.nodes[Number(p.data?.source)]
        const t = d.nodes[Number(p.data?.target)]
        return head(`${labelOf.get(s?.id ?? '') ?? ''} → ${labelOf.get(t?.id ?? '') ?? ''}`) + row(null, c.S.value, fmt(Number(p.value)))
      }
      return head(labelOf.get(p?.name) ?? '') + row(null, c.S.value, fmt(Number(p?.value)))
    }),
    series: [{
      id: 's0', type: 'sankey', data, links, left: 8, right: 96, top: 12, bottom: 12, nodeWidth: 14, nodeGap: 12, draggable: false, emphasis: { focus: 'adjacency' },
      lineStyle: { color: 'gradient', opacity: 0.4, curveness: 0.5 },
      label: { color: th.text, fontSize: 12, fontFamily: th.fontFamily, textBorderColor: th.surface, textBorderWidth: 3, formatter: (p: any) => labelOf.get(p?.name) ?? '' },
    }],
  })
}

// ---- kpi (the sparkline; the tile itself is HTML in chat) --------------------------------------------------------------------------
export interface KpiFacts {
  label: string
  valueText: string
  deltaText: string | null
  deltaTone: 'positive' | 'negative' | 'neutral'
  previousText: string | null
  targetText: string | null
  progress: number | null // value / target, 0..1+
}
export function kpiFacts(spec: ChartSpec, locale: string, S: ChartStrings): KpiFacts {
  const k = (spec.data as { kpi: { value: number; label: string; previous?: number; target?: number } }).kpi
  const fmt = numberFormatter(spec.format?.numbers, spec.format?.locale || locale)
  const pct = numberFormatter({ style: 'percent', decimals: 1 }, spec.format?.locale || locale)
  const hasPrev = finiteNum(k.previous) && k.previous !== 0
  const change = hasPrev ? (k.value - (k.previous as number)) / Math.abs(k.previous as number) : null
  return {
    label: plain(k.label, 60),
    valueText: fmt(k.value),
    deltaText: change === null ? null : `${change > 0 ? '+' : change < 0 ? '−' : ''}${pct(Math.abs(change))}`,
    deltaTone: change === null || change === 0 ? 'neutral' : change > 0 ? 'positive' : 'negative',
    previousText: finiteNum(k.previous) ? fill(S.previous, { value: fmt(k.previous) }) : null,
    targetText: finiteNum(k.target) ? fill(S.target, { value: fmt(k.target) }) : null,
    progress: finiteNum(k.target) && k.target !== 0 ? k.value / k.target : null,
  }
}
function kpi(c: Cx): EChartsCoreOption {
  const { th } = c
  const k = (c.spec.data as { kpi: { spark?: number[] } }).kpi
  const spark = (k.spark ?? []).filter(finiteNum)
  const facts = kpiFacts(c.spec, c.locale, c.S)
  const staticMode = !c.interactive
  const text = (t: string, left: number, top: number, size: number, weight: number, fillc: string): Opt => ({ type: 'text', left, top, style: { text: t, fontSize: size, fontWeight: weight, fill: fillc, fontFamily: th.fontFamily } })
  const graphic = staticMode
    ? [
        text(facts.label, 4, 4, 13, 400, th.textMuted),
        text(facts.valueText, 4, 24, 34, 600, th.text),
        ...(facts.deltaText ? [text(facts.deltaText, 4, 66, 14, 600, facts.deltaTone === 'positive' ? th.positive : facts.deltaTone === 'negative' ? th.negative : th.textMuted)] : []),
        ...(facts.targetText ? [text(facts.targetText, 4, 86, 12, 400, th.textMuted)] : []),
      ]
    : []
  return finish(c, {
    grid: { left: 0, right: 0, top: staticMode ? '62%' : 4, bottom: 4 },
    xAxis: { type: 'category', show: false, data: spark.map((_, i) => String(i + 1)), boundaryGap: false },
    yAxis: { type: 'value', show: false, scale: true },
    ...(graphic.length ? { graphic } : {}),
    series: [{ id: 's0', type: 'line', data: spark, showSymbol: false, smooth: 0.2, silent: true, lineStyle: { color: at(th.series, 0), width: 2 }, areaStyle: { color: at(th.series, 0), opacity: 0.12 } }],
  })
}

// ---- bullet -------------------------------------------------------------------------------------------------------------------------
function bullet(c: Cx): EChartsCoreOption {
  const { f, th } = c
  let bs = (c.spec.data as { bullets: Array<{ label: string; value: number; target?: number; ranges?: number[] }> }).bullets
  if (f.sort && f.sort.by === 'value') {
    const sign = (f.sort.order ?? 'desc') === 'desc' ? -1 : 1
    bs = bs.map((b, i) => ({ b, i })).sort((a, z) => sign * (a.b.value - z.b.value) || a.i - z.i).map((e) => e.b)
  }
  const cats = bs.map((b) => b.label)
  const hl = resolveHl(c, [''], cats)
  const fmt = valueFmt(c, f.axes?.y?.format)
  const R = Math.max(0, ...bs.map((b) => b.ranges?.length ?? 0))
  const tint = (r: number) => heatColor(th.grid, th.axis, R > 1 ? r / (R - 1) : 0.5)
  const series: Opt[] = []
  for (let r = R - 1; r >= 0; r--) {
    series.push({ id: `h${R - 1 - r}`, type: 'bar', silent: true, barWidth: '62%', barGap: '-100%', z: 1 + (R - r), itemStyle: { color: tint(r) }, data: bs.map((b) => (b.ranges ? (b.ranges[Math.min(r, b.ranges.length - 1)] ?? null) : null)) })
  }
  const valData = bs.map((b, k) => ({ value: b.value, itemStyle: { color: hl.points.length && hl.mute && !hit(hl, 0, k) ? th.muted : at(th.series, 0) }, label: { show: (f.labels?.show ?? 'none') === 'all', position: 'right', color: th.text, fontSize: 11, formatter: () => fmt(b.value) } }))
  series.push({ id: 's0', name: c.S.value, type: 'bar', barWidth: '24%', barGap: '-100%', z: 10, data: valData })
  const targets = bs.flatMap((b, k) => (finiteNum(b.target) ? [[b.target, k]] : []))
  if (targets.length) series.push({ id: 's1', name: c.S.target.replace(/:?\s*\{value\}.*/, '').trim() || 'Target', type: 'scatter', z: 11, symbol: 'rect', symbolSize: [3, 26], itemStyle: { color: th.text }, data: targets })
  return finish(c, {
    yAxis: categoryAxis(c, cats, { horizontal: true, boundaryGap: true, which: 'y' }),
    xAxis: valueAxis(c, 'x', { zeroDefault: true }),
    grid: { left: 8, right: 24, top: 12, bottom: 8, containLabel: true },
    tooltip: tooltipBase(c, 'item', (p: any) => {
      const b = bs[p?.seriesType === 'scatter' ? Number(p.value?.[1]) : Number(p?.dataIndex)]
      if (!b) return ''
      return head(b.label) + row(null, c.S.value, fmt(b.value)) + (finiteNum(b.target) ? row(null, c.S.target.replace(/:?\s*\{value\}.*/, '').trim(), fmt(b.target)) : '')
    }),
    series,
  })
}

// ---- slope and dumbbell ------------------------------------------------------------------------------------------------------------------
function slope(c: Cx): EChartsCoreOption {
  const { f, th } = c
  const series = sortSeries((c.spec.data as { series: Series[] }).series, f.sort, c.locale)
  const { cats, vals } = categories(series)
  const names = series.map((s) => s.name)
  const hl = resolveHl(c, names, cats)
  const fmt = valueFmt(c, f.axes?.y?.format)
  const showLabels = f.labels?.show !== 'none'
  const built: Opt[] = series.map((s, i) => {
    const color = hl.series.size && hl.mute && !hl.series.has(i) ? th.muted : at(th.series, i % th.series.length)
    const v = at(vals, i)
    const nm = plain(s.name, 24)
    return {
      id: `s${i}`, name: plain(s.name, 60), type: 'line', symbol: 'circle', symbolSize: 8, lineStyle: { color, width: 2.5 }, itemStyle: { color }, emphasis: { focus: 'series' },
      data: v.map((x, k) => ({ value: x, label: { show: showLabels && x !== null, position: k === 0 ? 'left' : 'right', color: th.text, fontSize: 11, fontFamily: th.fontFamily, formatter: () => (k === 0 ? `${nm}  ${fmt(x as number)}` : `${fmt(x as number)}  ${nm}`) } })),
    }
  })
  const marks = annotationMarks(c, { cats, names, vals, horizontal: false, axisOf: () => 'y' })
  for (const m of marks) if (built[m.target]) Object.assign(built[m.target] as Opt, m.marks)
  const pad = Math.min(170, 24 + Math.max(0, ...names.map((n) => Math.min(plain(n, 24).length, 24))) * 6.5 + 40)
  const leg = legendOpt(c, names, series.length, false)
  return finish(c, {
    xAxis: { ...categoryAxis(c, cats, { horizontal: false, boundaryGap: true }), position: 'top', axisLabel: { ...axisText(c), fontSize: 12, fontWeight: 600 } },
    yAxis: { ...valueAxis(c, 'y', { zeroDefault: false }), show: c.f.axes?.y?.hidden === false, splitLine: { show: c.f.axes?.y?.grid === true, lineStyle: { color: th.grid } } },
    grid: { left: pad, right: pad, top: 34, bottom: 12, containLabel: false },
    ...(leg ? { legend: leg } : {}),
    tooltip: axisTooltip(c, fmt),
    series: built,
  })
}

function dumbbell(c: Cx): EChartsCoreOption {
  const { f, th } = c
  const series = (c.spec.data as { series: Series[] }).series
  const { cats, vals } = categories(series)
  const order = (() => {
    const idx = cats.map((_, k) => k)
    if (f.sort && f.sort.by !== 'given') {
      const sign = (f.sort.order ?? (f.sort.by === 'value' ? 'desc' : 'asc')) === 'desc' ? -1 : 1
      const gap = (k: number) => Math.abs(((vals[1]?.[k] ?? 0) as number) - ((vals[0]?.[k] ?? 0) as number))
      idx.sort((a, b) => (f.sort?.by === 'value' ? sign * (gap(a) - gap(b)) : sign * at(cats, a).localeCompare(at(cats, b), c.locale, { numeric: true })) || a - b)
    }
    return idx
  })()
  const catsO = order.map((k) => at(cats, k))
  const A = order.map((k) => at(vals, 0)[k] ?? null)
  const B = order.map((k) => at(vals, 1)[k] ?? null)
  const names = series.map((s) => s.name)
  const hl = resolveHl(c, names, catsO)
  const horizontal = f.orientation !== 'vertical'
  const fmt = valueFmt(c, f.axes?.y?.format)
  const show = f.labels?.show ?? 'none'
  const colorOf = (i: number) => (hl.series.size && hl.mute && !hl.series.has(i) ? th.muted : at(th.series, i % th.series.length))
  const pair = (a: number, k: number): number[] => (horizontal ? [a, k] : [k, a])
  const dots = (vs: Num[], i: number, other: Num[]): Opt => ({
    id: `s${i}`, name: plain(at(names, i), 60), type: 'scatter', symbolSize: 12, itemStyle: { color: colorOf(i), borderColor: th.surface, borderWidth: 2 }, z: 5, emphasis: { focus: 'series' },
    data: vs.flatMap((v, k) => {
      if (v === null) return []
      const o = other[k]
      const outer = o === null || o === undefined ? 'right' : v >= o ? 'right' : 'left'
      const pos = horizontal ? outer : outer === 'right' ? 'top' : 'bottom'
      return [{ value: pair(v, k), label: { show: show === 'all' || (show === 'highlighted' && hit(hl, i, k)), position: pos, color: th.text, fontSize: 11, formatter: () => fmt(v) } }]
    }),
  })
  const segs = A.flatMap((a, k) => (a !== null && B[k] !== null && B[k] !== undefined ? [[a, B[k] as number, k]] : []))
  const segment: Opt = {
    id: 'h0', type: 'custom', silent: true, z: 1, data: segs, encode: horizontal ? { x: [0, 1], y: 2 } : { x: 2, y: [0, 1] },
    renderItem: (_p: unknown, api: any) => {
      const p1 = horizontal ? api.coord([api.value(0), api.value(2)]) : api.coord([api.value(2), api.value(0)])
      const p2 = horizontal ? api.coord([api.value(1), api.value(2)]) : api.coord([api.value(2), api.value(1)])
      return { type: 'line', shape: { x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1] }, style: { stroke: th.axis, lineWidth: 3 } }
    },
  }
  const cat = categoryAxis(c, catsO, { horizontal, boundaryGap: true, which: horizontal ? 'y' : 'x' })
  const val = valueAxis(c, horizontal ? 'x' : 'y', { zeroDefault: false, pad: 0.08 })
  const leg = legendOpt(c, names, series.length, true)
  const marks = annotationMarks(c, { cats: catsO, names, vals: [A, B], horizontal, axisOf: () => 'y' })
  const built = [segment, dots(A, 0, B), dots(B, 1, A)]
  for (const m of marks) Object.assign(built[1] as Opt, m.marks)
  return finish(c, {
    ...(horizontal ? { yAxis: cat, xAxis: val } : { xAxis: cat, yAxis: val }),
    grid: gridFor(c, { legend: !!leg, yTitle: !!f.axes?.y?.title }),
    ...(leg ? { legend: leg } : {}),
    tooltip: tooltipBase(c, 'item', (p: any) => {
      const k = Array.isArray(p?.value) ? Number(p.value[horizontal ? 1 : 0]) : -1
      if (k < 0) return ''
      return head(catsO[k] ?? '') + [0, 1].map((i) => row(colorOf(i), at(names, i), (i === 0 ? A : B)[k] === null ? '—' : fmt((i === 0 ? A : B)[k] as number))).join('')
    }),
    series: built,
  })
}

// ---- entry ---------------------------------------------------------------------------------------------------------------------------
export function compileECharts(spec: ChartSpec, ctx: CompileContext): EChartsCoreOption {
  const c = mkCx(spec, ctx)
  const t: ChartType = spec.type
  switch (t) {
    case 'bar': case 'line': case 'area': case 'combo': case 'histogram': return cartesian(c)
    case 'scatter': case 'bubble': return scatter(c)
    case 'box': return box(c)
    case 'heatmap': return heatmap(c)
    case 'treemap': return treemap(c)
    case 'waterfall': return waterfall(c)
    case 'funnel': return funnel(c)
    case 'sankey': return sankey(c)
    case 'pie': case 'donut': return pieLike(c)
    case 'kpi': return kpi(c)
    case 'bullet': return bullet(c)
    case 'slope': return slope(c)
    case 'dumbbell': return dumbbell(c)
    default: throw new Error('compileECharts: this type is not drawn by ECharts')
  }
}

// ---- memo: one compile per (spec, context) -------------------------------------------------------------------------------------------------
const MEMO_MAX = 32
const memo = new Map<string, EChartsCoreOption>()
export const compileStats = {
  compiles: 0,
  reset(): void {
    this.compiles = 0
    memo.clear()
  },
}
export function memoCompileECharts(spec: ChartSpec, ctx: CompileContext): EChartsCoreOption {
  const key = FNV(JSON.stringify([spec, ctx.theme, ctx.width, ctx.height, ctx.locale, ctx.mode, ctx.reducedMotion, !!ctx.decal, ctx.strings]))
  const hitO = memo.get(key)
  if (hitO) {
    memo.delete(key)
    memo.set(key, hitO)
    return hitO
  }
  const o = compileECharts(spec, ctx)
  compileStats.compiles++
  memo.set(key, o)
  if (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value as string)
  return o
}
