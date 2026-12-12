// The lazy half of the deck charts (see deckCharts.ts): the resolver, the theme and the SVG renderer (ECharts and every family) live behind ONE dynamic import,
// so the first bundle carries none of them. Loaded on the first slide that has a `data-prism-chart` figure, or by the export.
import { resolveDeckCharts } from '../../../shared/deckChartPlaceholders.ts'
import { chartThemeFromTemplate } from '../../../shared/chart/theme.ts'
import type { ChartTemplate } from '../../../shared/chart/theme.ts'
import { renderChartSvg } from '../../../shared/chart/svg.ts'
import { chartStringsFrom } from '../components/blocks/chartStrings.ts'
import type { TFn } from './tFn.ts'
import { serializeSvgWithComputedColors } from './domToSlideOps.ts'
import type { ChartResolver, PendingChart, Win } from './domToSlideOps.ts'
import { fontFaceCss, makeChartCollector, settleChartOps } from './chartRaster.ts'
import { isMapType } from '../../../shared/chart/support.ts'
import { createDeckMaps } from './deckMaps.ts'

/** A slide resolver that can also load the geometry of the deck's maps (C6): `preload` first, then the figures draw. */
export type DeckChartResolver = ChartResolver & { preload(slides: ReadonlyArray<string | null | undefined>): Promise<boolean> }

/** A resolver of slide HTML for one template, language and strings (the figures drawn with the template's theme). */
export function makeResolver(template: ChartTemplate | null | undefined, t: TFn, locale: string): DeckChartResolver {
  const theme = chartThemeFromTemplate(template)
  const strings = chartStringsFrom(t)
  // maps draw from geometry that loads after the first paint (deckMaps.ts): their figures wait as the stored placeholder until `preload` has it
  const maps = createDeckMaps()
  const render = (spec: Parameters<typeof renderChartSvg>[0], ctx: Parameters<typeof renderChartSvg>[1]) => (isMapType(spec.type) ? maps.render(spec, ctx) : renderChartSvg(spec, ctx))
  const resolve = (html: string) => (html.includes('data-prism-chart=') || html.includes('data-prism-rows-hidden=') ? resolveDeckCharts(html, theme, { render, pending: (spec) => isMapType(spec.type) && maps.pending(spec), strings, locale }) : html)
  // the export's half: the figures it finds are rasterized to PNG (chartRaster.ts), lazy with this module
  return Object.assign(resolve, {
    preload: maps.preload,
    session: (win: Win, tokenStyle: string) => {
      const pending: PendingChart[] = []
      return Object.assign(makeChartCollector(pending, (svg, w, h) => serializeSvgWithComputedColors(svg, win, w, h)), { settle: () => settleChartOps(pending, { fontCss: fontFaceCss(tokenStyle) }) })
    },
  })
}
