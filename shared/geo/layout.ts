// layoutMap / mapToSvg (charts C4, design-charts §5.2): ONE pure layout serves the chat block, the deck, the thumbnail and the PNG export.
//
// layoutMap colours regions (choropleth) or places and sizes points (pointmap) against a committed GeoLayerFile and a palette of RESOLVED
// colours (never var(): memory feedback_validate_deck_visually, an SVG var() turns black). mapToSvg serializes a layout to one
// self-contained SVG string: no external reference, no script, no style sheet. No I/O, no clock, no random: the same input is the same bytes.
import { geoConicEqualArea, geoEqualEarth } from 'd3-geo'
import { formatChartValue, heatColor, parseColor, type Series, type ValuePoint } from '../chartValue.ts'
import type { GeoLayer, GeoLayerFile } from './types.ts'

export interface MapPalette {
  seqLow: string
  seqHigh: string
  neg: string
  neutral: string
  /** the quiet ground of a region with no data (near the surface); the hatch lines and outline are `hatch` */
  noData: string
  hatch: string
  base: string
  stroke: string
  ring: string
  /** the group colours of a point map (used for 2 or 3 groups only); text colour of the SVG */
  categorical?: string[]
  ink?: string
}
export interface GeoPoint {
  label: string
  lat: number
  lng: number
  value: number | null
}
export interface MapLegendStop {
  label: string
  fill?: string
  /** drawn with the no-data hatch (never by colour alone) */
  pattern?: boolean
  r?: number
}
export interface MapLayout {
  viewBox: [number, number]
  regions: Array<{ k: string; n: string; d: string; fill: string; value: number | null; /** no data: painted with the hatch */ pattern?: boolean }>
  points: Array<{ cx: number; cy: number; r: number; fill: string; label: string; value: number | null; group: string }>
  legend: { kind: 'sequential' | 'diverging' | 'size' | 'categorical'; stops: MapLegendStop[] }
  /** the palette actually used (every colour parseable, so the SVG never carries a var()) */
  palette: MapPalette
}

const FALLBACK: Required<Omit<MapPalette, 'categorical'>> = {
  seqLow: '#e6eef8', seqHigh: '#1f4e8c', neg: '#b3261e', neutral: '#f2f2f2', noData: '#f4f4f4', hatch: '#9a9a9a', base: '#eeeeee', stroke: '#ffffff', ring: '#ffffff', ink: '#1a1a1a',
}
const NO_DATA: Record<string, string> = { pt: 'Sem dados', en: 'No data', es: 'Sin datos' }
const CLASSES = 5
const DIVERGING_STEPS = 3
const R_MIN = 3
const R_MAX = 18
const MAX_COLOR_GROUPS = 3

const color = (c: unknown, fallback: string): string => (typeof c === 'string' && parseColor(c) ? c.trim() : fallback)

function safePalette(p: MapPalette): MapPalette {
  const out: MapPalette = { ...FALLBACK }
  for (const k of Object.keys(FALLBACK) as Array<keyof typeof FALLBACK>) out[k] = color(p[k], FALLBACK[k])
  const cat = (p.categorical ?? []).filter((c) => !!parseColor(c)).map((c) => c.trim())
  if (cat.length) out.categorical = cat
  return out
}

const noDataLabel = (locale: string) => NO_DATA[locale.slice(0, 2).toLowerCase()] ?? NO_DATA.en!
const fmt = (v: number, locale: string) => formatChartValue(Math.round(v * 100) / 100, locale)
const range = (lo: number, hi: number, locale: string) => (lo === hi ? fmt(lo, locale) : `${fmt(lo, locale)} – ${fmt(hi, locale)}`)

/** Class index of each value: ranks (ties share the lowest rank) cut into `n` equal-count classes. */
function quantileClasses(values: number[], n: number): number[] {
  const sorted = [...values].sort((a, b) => a - b)
  const first = new Map<number, number>()
  sorted.forEach((v, i) => first.has(v) || first.set(v, i))
  return values.map((v) => Math.min(n - 1, Math.floor(((first.get(v) as number) * n) / sorted.length)))
}

function choropleth(file: GeoLayerFile, series: Series<ValuePoint>[], pal: MapPalette, locale: string): MapLayout {
  const byKey = new Map<string, number>()
  for (const p of series[0]?.data ?? []) if (typeof p.value === 'number' && Number.isFinite(p.value) && !byKey.has(p.label)) byKey.set(p.label, p.value)
  const known = file.features.filter((f) => byKey.has(f.k))
  const values = known.map((f) => byKey.get(f.k) as number)
  const lo = values.length ? Math.min(...values) : 0
  const hi = values.length ? Math.max(...values) : 0
  const diverging = lo < 0 && hi > 0
  const fills = new Map<string, string>()
  let legend: MapLayout['legend']
  if (diverging) {
    const step = (t: number) => Math.ceil(t * DIVERGING_STEPS) / DIVERGING_STEPS
    known.forEach((f, i) => {
      const v = values[i] as number
      fills.set(f.k, v === 0 ? pal.neutral : v < 0 ? heatColor(pal.neutral, pal.neg, step(v / lo)) : heatColor(pal.neutral, pal.seqHigh, step(v / hi)))
    })
    legend = { kind: 'diverging', stops: [{ label: fmt(lo, locale), fill: pal.neg }, { label: fmt(0, locale), fill: pal.neutral }, { label: fmt(hi, locale), fill: pal.seqHigh }] }
  } else {
    const n = Math.max(1, Math.min(CLASSES, new Set(values).size))
    const cls = quantileClasses(values, n)
    const bounds: Array<[number, number]> = Array.from({ length: n }, () => [Infinity, -Infinity])
    known.forEach((f, i) => {
      const c = cls[i] as number
      fills.set(f.k, heatColor(pal.seqLow, pal.seqHigh, n === 1 ? 1 : c / (n - 1)))
      const b = bounds[c] as [number, number]
      b[0] = Math.min(b[0], values[i] as number)
      b[1] = Math.max(b[1], values[i] as number)
    })
    legend = { kind: 'sequential', stops: bounds.map(([a, b], c) => ({ label: range(a, b, locale), fill: heatColor(pal.seqLow, pal.seqHigh, n === 1 ? 1 : c / (n - 1)) })) }
  }
  const regions = file.features.map((f) => {
    const has = fills.has(f.k)
    return { k: f.k, n: f.n, d: f.d, fill: fills.get(f.k) ?? pal.noData, value: byKey.has(f.k) ? (byKey.get(f.k) as number) : null, ...(has ? {} : { pattern: true }) }
  })
  if (regions.some((r) => r.pattern)) legend.stops.push({ label: noDataLabel(locale), fill: pal.noData, pattern: true })
  return { viewBox: file.viewBox, regions, points: [], legend, palette: pal }
}

function project(file: GeoLayerFile): (lng: number, lat: number) => [number, number] | null {
  const p = file.projection
  const proj = p.type === 'equalEarth' ? geoEqualEarth() : geoConicEqualArea().parallels(p.parallels ?? [-2, -22]).rotate(p.rotate ?? [54, 0])
  proj.scale(p.scale).translate(p.translate)
  return (lng, lat) => proj([lng, lat])
}

function pointmap(file: GeoLayerFile, series: Series<GeoPoint>[], pal: MapPalette, locale: string): MapLayout {
  const at = project(file)
  const all = series.flatMap((s) => s.data.map((d) => ({ ...d, group: s.name })))
  const vals = all.map((p) => p.value).filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  const lo = vals.length ? Math.min(...vals) : 0
  const hi = vals.length ? Math.max(...vals) : 0
  const radius = (v: number | null) => (v === null || hi === lo ? (v === null ? R_MIN : (R_MIN + R_MAX) / 2) : R_MIN + (R_MAX - R_MIN) * Math.sqrt((v - lo) / (hi - lo)))
  const byGroup = series.length >= 2 && series.length <= MAX_COLOR_GROUPS && !!pal.categorical?.length
  const groupFill = (g: string) => (byGroup ? (pal.categorical as string[])[series.findIndex((s) => s.name === g) % (pal.categorical as string[]).length] as string : pal.seqHigh)
  const points: MapLayout['points'] = []
  for (const p of all) {
    const xy = Number.isFinite(p.lat) && Number.isFinite(p.lng) ? at(p.lng, p.lat) : null
    if (!xy || xy[0] < 0 || xy[0] > file.viewBox[0] || xy[1] < 0 || xy[1] > file.viewBox[1]) continue
    points.push({ cx: Math.round(xy[0] * 10) / 10, cy: Math.round(xy[1] * 10) / 10, r: radius(p.value), fill: groupFill(p.group), label: p.label, value: p.value, group: p.group })
  }
  const legend: MapLayout['legend'] = byGroup
    ? { kind: 'categorical', stops: series.map((s) => ({ label: s.name, fill: groupFill(s.name) })) }
    : { kind: 'size', stops: vals.length ? [lo, (lo + hi) / 2, hi].map((v) => ({ label: fmt(v, locale), fill: pal.seqHigh, r: radius(v) })) : [] }
  const regions = file.features.map((f) => ({ k: f.k, n: f.n, d: f.d, fill: pal.base, value: null }))
  return { viewBox: file.viewBox, regions, points, legend, palette: pal }
}

export function layoutMap(kind: 'choropleth', file: GeoLayerFile, series: Series<ValuePoint>[], palette: MapPalette, locale: string): MapLayout
export function layoutMap(kind: 'pointmap', file: GeoLayerFile, series: Series<GeoPoint>[], palette: MapPalette, locale: string): MapLayout
export function layoutMap(kind: 'choropleth' | 'pointmap', file: GeoLayerFile, series: Series<ValuePoint>[] | Series<GeoPoint>[], palette: MapPalette, locale: string): MapLayout {
  const pal = safePalette(palette)
  return kind === 'choropleth' ? choropleth(file, series as Series<ValuePoint>[], pal, locale) : pointmap(file, series as Series<GeoPoint>[], pal, locale)
}

// Brazil's bounding box (with the islands): a point map draws on br-uf when every point is inside it, else on the world.
const BR = { south: -34, north: 6, west: -75, east: -32 }
export function pointsBaseLayer(rows: ReadonlyArray<ReadonlyArray<unknown>>): Extract<GeoLayer, 'br-uf' | 'world'> {
  const inside = rows.every((r) => typeof r[0] === 'number' && typeof r[1] === 'number' && r[0] >= BR.south && r[0] <= BR.north && r[1] >= BR.west && r[1] <= BR.east)
  return inside ? 'br-uf' : 'world'
}

// ---- SVG ----------------------------------------------------------------------------------------------------------------------------------

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
const FONT = 'font-family="sans-serif"'
const LEGEND_ROW = 22
const TITLE_BAND = 34

/** One self-contained SVG: map, legend and attribution. Text is escaped; every colour is a resolved value. */
export function mapToSvg(layout: MapLayout, o: { title?: string; attribution: string; ariaLabel: string; /** unique per map on a page: the hatch pattern is referenced by id (default `prism-nodata`) */ patternId?: string; /** legend and attribution size multiplier (default 1): the chat draws the 1000-unit box at about 700 px, where 12 units are 8 px */ textScale?: number }): string {
  const ts = o.textScale && o.textScale > 0 ? o.textScale : 1
  const u = (n: number) => Math.round(n * ts * 100) / 100 // a scaled length, without float noise
  const [w, h] = layout.viewBox
  const pal = layout.palette
  const ink = pal.ink ?? FALLBACK.ink
  const pid = (o.patternId ?? 'prism-nodata').replace(/[^A-Za-z0-9_-]/g, '_')
  const hatchFill = `url(#${pid})`
  const usesHatch = layout.regions.some((r) => r.pattern) || layout.legend.stops.some((s) => s.pattern)
  const top = o.title ? TITLE_BAND : 0
  // legend: swatches wrapped over rows of 960 px
  const items: string[] = []
  let x = 20
  let row = 0
  for (const s of layout.legend.stops) {
    const need = u(26 + s.label.length * 7 + 14)
    if (x + need > 980 && x > 20) {
      x = 20
      row++
    }
    const cy = u(row * LEGEND_ROW + 11)
    items.push(
      s.r !== undefined
        ? `<circle cx="${Math.round((x + u(9)) * 100) / 100}" cy="${cy}" r="${u(Math.min(s.r, 9))}" fill="${esc(s.fill ?? pal.seqHigh)}" fill-opacity="0.75" stroke="${esc(pal.ring)}"/>`
        : `<rect x="${x}" y="${Math.round((cy - u(7)) * 100) / 100}" width="${u(14)}" height="${u(14)}" fill="${s.pattern ? hatchFill : esc(s.fill ?? pal.base)}" stroke="${esc(s.pattern ? pal.hatch : pal.stroke)}"${s.pattern ? ' stroke-width="0.8"' : ''}/>`,
      `<text x="${Math.round((x + u(22)) * 100) / 100}" y="${Math.round((cy + u(4)) * 100) / 100}" font-size="${u(12)}" ${FONT} fill="${esc(ink)}">${esc(s.label)}</text>`,
    )
    x += need
  }
  const legendH = layout.legend.stops.length ? u((row + 1) * LEGEND_ROW) + 6 : 0
  const attrY = Math.round((top + h + legendH + u(16)) * 100) / 100
  const total = Math.round((attrY + u(10)) * 100) / 100
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${total}" width="${w}" height="${total}" role="img" aria-label="${esc(o.ariaLabel)}" data-chart-surface>`,
  ]
  if (o.title) parts.push(`<title>${esc(o.title)}</title>`, `<text x="20" y="24" font-size="16" font-weight="600" ${FONT} fill="${esc(ink)}">${esc(o.title)}</text>`)
  // the no-data hatch: a quiet ground and diagonal lines in resolved colours, defined once per map (a pattern is a plain SVG paint: it survives PNG export)
  if (usesHatch) parts.push(`<defs><pattern id="${pid}" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="8" height="8" fill="${esc(pal.noData)}"/><line x1="0" y1="0" x2="0" y2="8" stroke="${esc(pal.hatch)}" stroke-width="1.6"/></pattern></defs>`)
  parts.push(`<g transform="translate(0 ${top})">`)
  for (const r of layout.regions) parts.push(r.pattern ? `<path d="${esc(r.d)}" fill="${hatchFill}" stroke="${esc(pal.hatch)}" stroke-width="0.5"/>` : `<path d="${esc(r.d)}" fill="${esc(r.fill)}" stroke="${esc(pal.stroke)}" stroke-width="0.5"/>`)
  for (const p of layout.points) parts.push(`<circle cx="${p.cx}" cy="${p.cy}" r="${Math.round(p.r * 100) / 100}" fill="${esc(p.fill)}" fill-opacity="0.75" stroke="${esc(pal.ring)}" stroke-width="1"/>`)
  parts.push('</g>')
  if (items.length) parts.push(`<g transform="translate(0 ${top + h + 4})">`, ...items, '</g>')
  parts.push(`<text x="20" y="${attrY}" font-size="${u(10)}" ${FONT} fill="${esc(ink)}" fill-opacity="0.7">${esc(o.attribution)}</text>`, '</svg>')
  return parts.join('')
}
