// The lazy half of the deck charts (see deckCharts.ts): the resolver, the theme and the SVG renderer (ECharts and every family) live behind ONE dynamic import,
// so the first bundle carries none of them. Loaded on the first slide that has a `data-prism-chart` figure, or by the export.
import { resolveDeckCharts } from '../../../shared/deckChartPlaceholders.ts'
import { chartThemeFromTemplate } from '../../../shared/chart/theme.ts'
import type { ChartTemplate } from '../../../shared/chart/theme.ts'
import { renderChartSvg } from '../../../shared/chart/svg.ts'
import { chartStringsFrom } from '../components/blocks/chartStrings.ts'
import type { TFn } from './tFn.ts'

/** A resolver of slide HTML for one template, language and strings (the figures drawn with the template's theme). */
export function makeResolver(template: ChartTemplate | null | undefined, t: TFn, locale: string): (html: string) => string {
  const theme = chartThemeFromTemplate(template)
  const strings = chartStringsFrom(t)
  return (html) => (html.includes('data-prism-chart=') ? resolveDeckCharts(html, theme, { render: renderChartSvg, strings, locale }) : html)
}
