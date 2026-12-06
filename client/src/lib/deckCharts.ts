// The deck's chart placeholders at paint time (design-charts §R.8 CH5): the browser half of `resolveDeckCharts`. ECharts is NOT in the first bundle: it loads here,
// on the first slide that carries a `data-prism-chart` figure (slides without one never load it, and old hand-drawn SVG decks are untouched). The theme is the
// selected design system's (chartThemeFromTemplate), never the app's.
import { useEffect, useMemo, useState } from 'react'
import { resolveDeckCharts, CHART_ATTR } from '../../../shared/deckPlaceholders.ts'
import { chartThemeFromTemplate } from '../../../shared/chart/theme.ts'
import type { ChartTemplate } from '../../../shared/chart/theme.ts'
import type { ChartStrings } from '../../../shared/chart/describe.ts'
import type { ChartSpec } from '../../../shared/chartSpec.ts'
import type { CompileContext } from '../../../shared/chart/compileECharts.ts'
import { chartStringsFrom, useChartStrings } from '../components/blocks/chartStrings.ts'
import { useI18n } from './i18n.tsx'
import type { TFn } from './tFn.ts'

type Render = (spec: ChartSpec, ctx: CompileContext) => string
let runtime: Promise<Render | null> | null = null
let loaded: Render | null = null

/** The SVG renderer (ECharts and every family), loaded once. Null when the chunk does not load (the figures stay empty; the next call tries again). */
export function loadDeckChartRuntime(): Promise<Render | null> {
  runtime ||= import('../../../shared/chart/svg.ts').then(
    (m) => (loaded = m.renderChartSvg),
    () => {
      runtime = null
      return null
    }
  )
  return runtime
}

/** Whether a slide has a chart figure (the cheap test every caller does before loading anything). */
export const hasDeckCharts = (html: unknown): html is string => typeof html === 'string' && html.includes(`${CHART_ATTR}=`)

/** `html` with its chart figures drawn (the placeholders as they are until the renderer has loaded). Same string when there is none. */
export function useResolvedDeckCharts(html: string | null | undefined, template: ChartTemplate | null | undefined): string {
  const needs = hasDeckCharts(html)
  const [render, setRender] = useState<Render | null>(() => loaded) // a function as state: always the lazy form, or React would CALL it
  useEffect(() => {
    if (!needs || render) return
    let live = true
    loadDeckChartRuntime().then((r) => live && r && setRender(() => r))
    return () => {
      live = false
    }
  }, [needs, render])
  const theme = useMemo(() => chartThemeFromTemplate(template), [template])
  const strings = useChartStrings()
  const { locale } = useI18n()
  return useMemo(() => (needs && render ? resolveDeckCharts(html, theme, { render, strings, locale }) : html || ''), [needs, render, html, theme, strings, locale])
}

/** For the export: waits for the renderer and returns the resolver of a slide's HTML (identity when the renderer cannot load: the figures then export empty). */
export async function makeDeckChartResolver(template: ChartTemplate | null | undefined, t: TFn, locale: string): Promise<(html: string) => string> {
  const render = await loadDeckChartRuntime()
  if (!render) return (html) => html
  const theme = chartThemeFromTemplate(template)
  const strings: ChartStrings = chartStringsFrom(t)
  return (html) => (hasDeckCharts(html) ? resolveDeckCharts(html, theme, { render, strings, locale }) : html)
}
