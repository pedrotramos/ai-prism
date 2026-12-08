// Maps in a deck (charts C6, design-charts §R.13 / D41). A choropleth or point-map figure is the SAME `data-prism-chart` placeholder as every other chart: the
// stored slide keeps only the attribute, never geometry. The geometry is a committed file served by /api/geo (C5): it loads AFTER the first paint, so a map is
// drawn in two steps. `preload` reads the figures of the slides, resolves each map against the geometry (the chat's own resolveMap) and keeps the result;
// `render` then draws it synchronously with the chat's own layout (layoutMap + mapToSvg), so `resolveDeckCharts` stays a pure string function. Until a map's
// geometry is in, `pending` says so and its figure stays the stored placeholder. The export awaits `preload` BEFORE the slides are
// measured, so it never rasterizes an empty figure; it is lazy with the rest of the chart runtime (deckChartsRuntime.ts), never in the first bundle.
import { layoutMap, mapToSvg } from '../../../shared/geo/layout.ts'
import type { GeoPoint } from '../../../shared/geo/layout.ts'
import type { Series, ValuePoint } from '../../../shared/chartValue.ts'
import { DECK_CHART_SIZES, findChartFigures } from '../../../shared/deckChartPlaceholders.ts'
import { validateChartSpec } from '../../../shared/chartSpecValidate.ts'
import { sanitizeChartSvg } from '../../../shared/chart/svg.ts'
import { isMapType } from '../../../shared/chart/support.ts'
import type { CompileContext } from '../../../shared/chart/compileECharts.ts'
import type { ChartSpec } from '../../../shared/chartSpec.ts'
import { fetchGeoJson, resolveMap } from './geoClient.ts'
import type { JsonFetcher, ResolvedMap } from './geoClient.ts'
import { isDarkTheme, mapPalette } from '../components/blocks/mapModel.ts'

export const DECK_MAP_ATTRIBUTION = 'Natural Earth · IBGE'
/** the legend and attribution aim at about this many px on the 1280-wide slide */
const TEXT_PX = 13
const MAX_TEXT_SCALE = 2.5

type Entry = ResolvedMap | null | 'failed'
const keyOf = (spec: ChartSpec): string => JSON.stringify(spec)

/** A transient failure (a deploy, a flaky network) is retried a bounded number of times with a growing wait; after that the figure is its table. */
export const GEO_RETRY_DELAYS_MS: readonly number[] = [250, 750]
const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export interface DeckMaps {
  /** Loads the geometry of every map figure of `slides`, retrying a failed load with backoff (3 tries). Never rejects. Resolves true when a map was found. A later call tries a given-up map again. */
  preload(slides: ReadonlyArray<string | null | undefined>): Promise<boolean>
  /** a map whose geometry has not been tried to the end yet: it stays the stored placeholder. One that gave up is not pending: it is drawn as its table. */
  pending(spec: ChartSpec): boolean
  /** The map as a self-contained SVG fitted to the figure's box; '' when the data does not read as a map (the figure becomes a table). */
  render(spec: ChartSpec, ctx: CompileContext): string
}

function mapSpecsOf(slides: ReadonlyArray<string | null | undefined>): ChartSpec[] {
  const out: ChartSpec[] = []
  for (const html of slides) {
    if (typeof html !== 'string' || !html.includes('data-prism-chart')) continue
    for (const f of findChartFigures(html)) {
      let parsed: unknown = null
      try {
        parsed = f.spec ? JSON.parse(f.spec) : null
      } catch {
        continue
      }
      const v = validateChartSpec(parsed, { locale: 'en' })
      if (v.spec && !v.fatal && isMapType(v.spec.type)) out.push(v.spec)
    }
  }
  return out
}

/** The deck's map state for one resolver: what has loaded and what gave up (a bounded number of tries). */
export function createDeckMaps(fetchJson: JsonFetcher = fetchGeoJson, o: { sleep?: (ms: number) => Promise<void>; delays?: readonly number[] } = {}): DeckMaps {
  const entries = new Map<string, Entry>()
  const sleep = o.sleep ?? sleepReal
  const delays = o.delays ?? GEO_RETRY_DELAYS_MS
  const load = async (spec: ChartSpec): Promise<Entry> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await resolveMap(spec, fetchJson)
      } catch {
        if (attempt >= delays.length) return 'failed'
        await sleep(delays[attempt] as number)
      }
    }
  }
  return {
    async preload(slides) {
      const specs = mapSpecsOf(slides)
      await Promise.all(
        specs.map(async (spec) => {
          const k = keyOf(spec)
          const have = entries.get(k)
          if (have !== undefined && have !== 'failed') return
          entries.set(k, await load(spec))
        }),
      )
      return specs.length > 0
    },
    pending(spec) {
      const e = entries.get(keyOf(spec))
      return e === undefined
    },
    render(spec, ctx) {
      const e = entries.get(keyOf(spec))
      if (!e || e === 'failed') return ''
      const locale = ctx.locale || 'en'
      const pal = mapPalette(ctx.theme, isDarkTheme(ctx.theme))
      const layout =
        e.plan.kind === 'choropleth'
          ? layoutMap('choropleth', e.file, e.plan.series as Series<ValuePoint>[], pal, locale)
          : layoutMap('pointmap', e.file, e.plan.series as Series<GeoPoint>[], pal, locale)
      const box = { w: ctx.width || DECK_CHART_SIZES.full.w, h: ctx.height || DECK_CHART_SIZES.full.h }
      // the pattern id is part of the drawing: a hash of the spec keeps it unique per map in a slide and the output deterministic
      const patternId = `nodata-${hash(keyOf(spec))}`
      const draw = (textScale: number) => mapToSvg(layout, { attribution: DECK_MAP_ATTRIBUTION, ariaLabel: '', textScale, patternId })
      // text is in map units (the box is 1000 wide): scale it so the legend reads at about TEXT_PX on the slide whatever the figure's size
      let svg = draw(1)
      let fit = fitTo(svg, box)
      const textScale = Math.min(MAX_TEXT_SCALE, Math.max(1, TEXT_PX / (12 * fit.scale)))
      if (textScale > 1.05) {
        svg = draw(textScale)
        fit = fitTo(svg, box)
      }
      return sanitizeChartSvg(svg.replace(/^<svg\b[^>]*>/, (open) => open.replace(/\swidth="[^"]*"/, ` width="${fit.w}"`).replace(/\sheight="[^"]*"/, ` height="${fit.h}"`)))
    },
  }
}

/** The size that fits the SVG's own viewBox inside `box`, aspect kept (contain). */
function fitTo(svg: string, box: { w: number; h: number }): { w: number; h: number; scale: number } {
  const m = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg)
  const [vw, vh] = m ? [Number(m[1]), Number(m[2])] : [1000, 600]
  const scale = Math.min(box.w / vw, box.h / vh)
  return { w: Math.round(vw * scale), h: Math.round(vh * scale), scale }
}

function hash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}
