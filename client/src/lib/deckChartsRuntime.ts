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

/** A resolver of slide HTML for one template, language and strings (the figures drawn with the template's theme). */
export function makeResolver(template: ChartTemplate | null | undefined, t: TFn, locale: string): ChartResolver {
  const theme = chartThemeFromTemplate(template)
  const strings = chartStringsFrom(t)
  const resolve = (html: string) => (html.includes('data-prism-chart=') ? resolveDeckCharts(html, theme, { render: renderChartSvg, strings, locale }) : html)
  // the export's half: the figures it finds are rasterized to PNG (chartRaster.ts), lazy with this module
  return Object.assign(resolve, {
    session: (win: Win, tokenStyle: string) => {
      const pending: PendingChart[] = []
      return Object.assign(makeChartCollector(pending, (svg, w, h) => serializeSvgWithComputedColors(svg, win, w, h)), { settle: () => settleChartOps(pending, { fontCss: fontFaceCss(tokenStyle) }) })
    },
  })
}
