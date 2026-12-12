// Chart figures for the server check render (T9 chart gate). A stored slide carries ONLY the `data-prism-chart` spec; the client draws it at paint time. The render host
// did not, so every chart region was an empty box: chart slides were not really reviewed and could come out `passed`. This draws them the way the client does (the one
// `resolveDeckCharts` + `renderChartSvg`, ECharts' zero-DOM SVG renderer, which runs in Node), BEFORE the document is built, so the page needs no script and no network
// (the check CSP stays `default-src 'none'`). The strings and the locale come from the same UI catalogs and the same `chartStringsFrom` the client uses (a spec's own
// `format.locale` still wins, as on the client).
//
// The gate counts the placeholders BEFORE resolution: a figure the resolver removed (a spec it cannot draw at all) or left as a placeholder (a map without its
// geometry) is `unrendered`, so the review skips the slide (`chart_unrendered`) instead of seeing "no chart".
import { CHART_SVG_ATTR, findChartFigures } from '../../shared/deckChartPlaceholders.ts'
import type { ChartTemplate } from '../../shared/chart/theme.ts'

export interface SlideCharts {
  /** the slide's markup with every drawable figure resolved */
  html: string
  /** chart placeholders the slide HAD, counted before resolution */
  figures: number
  /** placeholders with neither a drawing nor a data table in the result: an empty or missing region the check cannot judge */
  unrendered: number
}

export interface SlideChartsOptions {
  /** The deck's language (`pt` | `en` | `es`, or a BCP 47 tag); the server's own default is pt, the authored language. */
  locale?: string
}

const mayHaveChart = (html: string) => html.includes('data-prism-chart')
const baseLang = (l?: string) => {
  const b = String(l || '').toLowerCase().split('-')[0]
  return b === 'en' || b === 'es' || b === 'pt' ? b : 'pt'
}

export async function resolveSlideCharts(html: string, template: ChartTemplate | null | undefined, opts: SlideChartsOptions = {}): Promise<SlideCharts> {
  if (!mayHaveChart(html)) return { html, figures: 0, unrendered: 0 }
  const before = findChartFigures(html).length
  if (!before) return { html, figures: 0, unrendered: 0 }
  // lazy: ECharts and its families load once, on the first chart slide
  const [{ resolveDeckCharts }, { chartThemeFromTemplate }, { renderChartSvg }, { chartStringsFrom }, { isMapType }, catalogs] = await Promise.all([
    import('../../shared/deckChartPlaceholders.ts'),
    import('../../shared/chart/theme.ts'),
    import('../../shared/chart/svg.ts'),
    import('../../shared/chart/stringsFrom.ts'),
    import('../../shared/chart/support.ts'),
    import('../../client/src/lib/locales/index.ts'),
  ])
  const lang = baseLang(opts.locale)
  const cat = catalogs.default as Record<string, Record<string, string>>
  const t = (key: string, vars?: Record<string, unknown>) => {
    const s = cat[lang]?.[key] ?? cat.en?.[key] ?? cat.pt?.[key] ?? key
    return vars ? s.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`)) : s
  }
  let resolved: string
  try {
    resolved = resolveDeckCharts(html, chartThemeFromTemplate(template), {
      render: (spec, ctx) => renderChartSvg(spec, ctx),
      strings: chartStringsFrom(t),
      locale: lang,
      // the maps' geometry loads on the client after the first paint; offline here it is not available, so a map stays a placeholder (counted as unrendered)
      pending: (spec) => isMapType(spec.type),
    })
  } catch {
    resolved = html
  }
  let rendered = 0
  for (const f of findChartFigures(resolved)) {
    const inner = resolved.slice(f.openEnd, f.closeStart)
    if (inner.includes(CHART_SVG_ATTR) || /<table[\s>]/i.test(inner)) rendered++
  }
  return { html: resolved, figures: before, unrendered: Math.max(0, before - rendered) }
}
