// The pure model behind the chat map block (charts C5, design-charts §5.3): which layer and geometry file a spec reads as, the series
// layoutMap paints, how many rows could not be placed, the text alternative, and the light and dark palettes. No DOM and no network, so it is
// unit-tested and the same planning serves the deck later (C6).
import { matchGeo } from '../../../../shared/geo/match.ts'
import type { GeoKeyIndex } from '../../../../shared/geo/match.ts'
import { pointsBaseLayer } from '../../../../shared/geo/layout.ts'
import type { GeoPoint, MapLayout, MapPalette } from '../../../../shared/geo/layout.ts'
import { contrastRatio, formatChartValue, heatColor } from '../../../../shared/chartValue.ts'
import type { Series, ValuePoint } from '../../../../shared/chartValue.ts'
import { fill } from '../../../../shared/chart/describe.ts'
import type { ChartStrings } from '../../../../shared/chart/describe.ts'
import type { ChartTheme } from '../../../../shared/chart/theme.ts'
import type { ChartSpec } from '../../../../shared/chartSpec.ts'
import type { GeoLayer } from '../../../../shared/geo/types.ts'

export interface MapPlan {
  kind: 'choropleth' | 'pointmap'
  layer: GeoLayer
  /** the manifest file the map draws from */
  file: string
  series: Series<ValuePoint>[] | Series<GeoPoint>[]
  /** rows the model sent, and rows that found a region (a point map decides after layout: see mapUnmatched) */
  matched: number
  total: number
}

/** null: nothing to draw (not a map, no geo rows, or under 80% of the regions resolve): the shell shows the table. */
export function planMap(spec: ChartSpec, index: GeoKeyIndex): MapPlan | null {
  const d = spec.data
  if (!('geo' in d) || !Array.isArray(d.geo) || !d.geo.length) return null
  if (spec.type === 'choropleth') {
    const rows = d.geo as Array<[string, number]>
    const m = matchGeo(index, rows.map((r) => String(r[0] ?? '')))
    if (!m) return null
    // a row with no key (unmatched, or the later of two labels naming one region) is not on the map; nothing is merged or summed
    const data: ValuePoint[] = []
    rows.forEach((r, i) => {
      const key = m.keys[i]
      if (key) data.push({ label: key, value: typeof r[1] === 'number' && Number.isFinite(r[1]) ? r[1] : null })
    })
    return { kind: 'choropleth', layer: m.layer, file: m.file, series: [{ name: '', data }], matched: m.matched, total: m.total }
  }
  if (spec.type === 'pointmap') {
    const rows = d.geo as Array<[number, number, number, string?]>
    const layer = pointsBaseLayer(rows)
    const data: GeoPoint[] = rows.map((r) => ({ label: r[3] ?? '', lat: r[0], lng: r[1], value: typeof r[2] === 'number' && Number.isFinite(r[2]) ? r[2] : null }))
    return { kind: 'pointmap', layer, file: index.files[layer], series: [{ name: '', data }], matched: rows.length, total: rows.length }
  }
  return null
}

/** Rows that are not on the drawn map: no region, a collision loser, or a point outside the box. */
export function mapUnmatched(plan: MapPlan, layout: MapLayout): number {
  const placed = plan.kind === 'choropleth' ? layout.regions.filter((r) => r.value !== null).length : layout.points.length
  return Math.max(0, plan.total - placed)
}

interface SummaryOptions {
  kind: 'choropleth' | 'pointmap'
  title: string
  locale: string
  strings: ChartStrings
  regionsOne: string
  regionsMany: string
}

/** The text alternative: the type, the title, how many regions (or points) are drawn, and the highest and lowest by NAME. */
export function mapSummary(layout: MapLayout, o: SummaryOptions): string {
  const S = o.strings
  const items =
    o.kind === 'choropleth'
      ? layout.regions.flatMap((r) => (r.value === null ? [] : [{ label: r.n, value: r.value }]))
      : layout.points.flatMap((p) => (p.value === null ? [] : [{ label: p.label, value: p.value }]))
  const count = o.kind === 'choropleth' ? items.length : layout.points.length
  const parts = [fill(S.summary, { type: S.typeNames[o.kind] ?? o.kind, title: o.title || S.untitled })]
  if (o.kind === 'choropleth') parts.push(count === 1 ? o.regionsOne : fill(o.regionsMany, { n: count }) + '.')
  else parts.push(count === 1 ? S.pointsOne + '.' : fill(S.pointsMany, { n: count }) + '.')
  if (items.length > 1) {
    const hi = items.reduce((a, b) => (b.value > a.value ? b : a))
    const lo = items.reduce((a, b) => (b.value < a.value ? b : a))
    if (hi.value !== lo.value) {
      parts.push(fill(S.highest, { label: hi.label || '-', value: formatChartValue(hi.value, o.locale) }))
      parts.push(fill(S.lowest, { label: lo.label || '-', value: formatChartValue(lo.value, o.locale) }))
    }
  }
  return parts.join(' ')
}

/** A dark surface is one the page's light text reads on (so the ramp climbs toward light, not toward ink). */
export function isDarkTheme(theme: ChartTheme): boolean {
  return contrastRatio(theme.surface, '#ffffff') > contrastRatio(theme.surface, '#000000')
}

/** Missing data is a neutral grey that reads at 3:1 against the lowest class (the one it is most easily mistaken for): the surface-to-text mix, stepped until it does. */
function noDataFill(theme: ChartTheme, low: string): string {
  let grey = theme.textMuted
  for (let t = 0.2; t <= 0.9; t += 0.02) {
    grey = heatColor(theme.surface, theme.text, t)
    if (contrastRatio(grey, low) >= 3.1) break
  }
  return grey
}

/**
 * The palette of a map: RESOLVED colours from the chart theme (never var(), an SVG var() turns black). Light and dark are two palettes, not one
 * flipped: light climbs from a faint tint of the accent to the accent; dark starts from a deep tint on the surface and climbs to a brightened accent,
 * so the high end is the lightest mark on the page in both. Nothing is tuned to a design system: the inputs are the theme's own tokens.
 */
export function mapPalette(theme: ChartTheme, dark: boolean): MapPalette {
  const { surface, text, textMuted, accent } = theme
  const seqLow = dark ? heatColor(surface, heatColor(accent, text, 0.4), 0.36) : heatColor(surface, accent, 0.14)
  const high = dark ? heatColor(accent, text, 0.4) : accent
  return {
    seqLow,
    seqHigh: high,
    neg: dark ? heatColor(theme.negative, text, 0.25) : theme.negative,
    neutral: heatColor(surface, text, dark ? 0.12 : 0.07),
    noData: noDataFill(theme, seqLow),
    base: heatColor(surface, text, dark ? 0.1 : 0.07),
    stroke: surface,
    ring: dark ? surface : '#ffffff',
    categorical: theme.series.slice(0, 3).map((c) => (dark ? heatColor(c, text, 0.3) : c)),
    ink: text,
  }
}
