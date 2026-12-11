// Chart figures for the server check render (T9 chart gate). A stored slide carries ONLY the `data-prism-chart` spec; the client draws it at paint time. The render host
// did not, so every chart region was an empty box: chart slides were not really reviewed and could come out `passed`. This draws them the way the client does (the one
// `resolveDeckCharts` + `renderChartSvg`, ECharts' zero-DOM SVG renderer, which runs in Node), BEFORE the document is built, so the page needs no script and no network
// (the check CSP stays `default-src 'none'`). The result says how many figures there were and how many are still not drawn, so the review can refuse to call such a slide passed.
import { CHART_SVG_ATTR, findChartFigures } from '../../shared/deckChartPlaceholders.ts'
import type { ChartTemplate } from '../../shared/chart/theme.ts'

export interface SlideCharts {
  /** the slide's markup with every drawable figure resolved */
  html: string
  /** chart figures in the slide */
  figures: number
  /** figures left with neither a drawing nor a data table: an empty region the check cannot judge */
  unrendered: number
}

/** True when the markup can hold a figure at all (a cheap guard so a chart-free slide never loads the chart runtime). */
const mayHaveChart = (html: string) => html.includes('data-prism-chart')

export async function resolveSlideCharts(html: string, template: ChartTemplate | null | undefined): Promise<SlideCharts> {
  if (!mayHaveChart(html)) return { html, figures: 0, unrendered: 0 }
  // lazy: ECharts and its families load once, on the first chart slide
  const [{ resolveDeckCharts }, { chartThemeFromTemplate }, { renderChartSvg }, { DEFAULT_CHART_STRINGS }, { isMapType }] = await Promise.all([
    import('../../shared/deckChartPlaceholders.ts'),
    import('../../shared/chart/theme.ts'),
    import('../../shared/chart/svg.ts'),
    import('../../shared/chart/describe.ts'),
    import('../../shared/chart/support.ts'),
  ])
  let resolved: string
  try {
    resolved = resolveDeckCharts(html, chartThemeFromTemplate(template), {
      render: (spec, ctx) => renderChartSvg(spec, ctx),
      strings: DEFAULT_CHART_STRINGS,
      // the maps' geometry loads on the client after the first paint; offline here it is not available, so a map stays a placeholder (counted as unrendered)
      pending: (spec) => isMapType(spec.type),
    })
  } catch {
    resolved = html
  }
  const figs = findChartFigures(resolved)
  let unrendered = 0
  for (const f of figs) {
    const inner = resolved.slice(f.openEnd, f.closeStart)
    if (!inner.includes(CHART_SVG_ATTR) && !/<table[\s>]/i.test(inner)) unrendered++
  }
  return { html: resolved, figures: figs.length, unrendered }
}
