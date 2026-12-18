// The renderer's strings from a translator (`chart.type.*`, `chart.s.*`): ONE implementation for the client (its UI catalogs) and the server check render
// (the same catalogs for the deck's language), so a chart reads the same in both.
import type { ChartStrings } from './describe.ts'

/** The slice of a translator this needs (the client's `t` and the server's catalog lookup both fit). */
export type ChartTFn = (key: string, vars?: Record<string, unknown>) => string

const TYPES = ['bar', 'line', 'area', 'combo', 'scatter', 'bubble', 'histogram', 'box', 'heatmap', 'treemap', 'waterfall', 'funnel', 'sankey', 'pie', 'donut', 'kpi', 'bullet', 'slope', 'dumbbell'] as const

export function chartStringsFrom(t: ChartTFn): ChartStrings {
  const typeNames: Record<string, string> = {}
  for (const k of TYPES) typeNames[k] = t(`chart.type.${k}`)
  return {
    untitled: t('chart.untitled'),
    category: t('chart.category'),
    typeNames,
    summary: t('chart.s.summary'),
    seriesOne: t('chart.s.seriesOne'),
    seriesMany: t('chart.s.seriesMany'),
    categoriesOne: t('chart.s.categoriesOne'),
    categoriesMany: t('chart.s.categoriesMany'),
    pointsOne: t('chart.s.pointsOne'),
    pointsMany: t('chart.s.pointsMany'),
    highest: t('chart.s.highest'),
    lowest: t('chart.s.lowest'),
    kpi: t('chart.s.kpi'),
    previous: t('chart.s.previous'),
    target: t('chart.s.target'),
    flows: t('chart.s.flows'),
    mean: t('chart.s.mean'),
    median: t('chart.s.median'),
    total: t('chart.total'),
    increase: t('chart.s.increase'),
    decrease: t('chart.s.decrease'),
    value: t('chart.s.value'),
    truncated: t('chart.truncated'),
    mapBudget: t('chart.mapBudget'),
  }
}
