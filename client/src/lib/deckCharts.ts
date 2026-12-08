// The deck's chart placeholders at paint time (design-charts §R.8 CH5): the browser half of `resolveDeckCharts`. This file is the ONLY chart code in the first
// bundle, and it is a thin shell: the resolver, the theme and the SVG renderer load together (deckChartsRuntime.ts) on the first slide that carries a
// `data-prism-chart` figure, so slides without one and old hand-drawn SVG decks never pay for them. The theme is the selected design system's, never the app's.
// The entry bundle must not grow (the CH5 contract, measured from the Vite manifest): keep this shell minimal and every static import a type.
import { useEffect, useState } from 'react'
import type { ChartTemplate } from '../../../shared/chart/theme.ts'
import { useI18n } from './i18n.tsx'
import type { TFn } from './tFn.ts'

const load = () => import('./deckChartsRuntime.ts')

/** `html` with its chart figures drawn (the placeholders as they are until the runtime has loaded). Same string when there is none. */
export function useResolvedDeckCharts(html: string | null | undefined, template: ChartTemplate | null | undefined): string {
  const { t, locale } = useI18n()
  const [drawn, setDrawn] = useState<[string, string] | null>(null)
  const has = !!html && (html.includes('data-prism-chart=') || html.includes('data-prism-rows-hidden=')) // a figure, or a map stored as its table (the note is added at paint)
  useEffect(() => {
    if (!has) return
    let live = true
    load().then(async (m) => {
      if (!live) return
      const resolve = m.makeResolver(template, t as TFn, locale)
      setDrawn([html, resolve(html)]) // a map waits here as its placeholder: its geometry loads next, then it draws
      if (await resolve.preload([html])) live && setDrawn([html, resolve(html)])
    }, () => {}) // a chunk that did not load leaves the placeholders
    return () => {
      live = false
    }
  }, [has, html, template, t, locale])
  return has && drawn?.[0] === html ? drawn[1] : html || ''
}

/**
 * For the export: the resolver of a slide's HTML for this template (waits for the runtime; a load failure rejects and the export reports it). Pass the `slides`
 * the export will measure: the geometry of their maps loads BEFORE this resolves, so a map is never rasterized empty (one that cannot load becomes its table).
 */
export const makeDeckChartResolver = async (template: ChartTemplate | null | undefined, t: TFn, locale: string, slides?: ReadonlyArray<string | null | undefined>) => {
  const resolve = (await load()).makeResolver(template, t, locale)
  if (slides) await resolve.preload(slides)
  return resolve
}
