// The renderer's strings, from the UI catalogs (pt, en, es): `chart.type.*` and `chart.s.*`. The compilers take them as data so a server render
// can pass another locale's.
import { useMemo } from 'react'
import { useT } from '../../lib/i18n.tsx'
import type { TFn } from '../../lib/tFn.ts'
import type { ChartStrings } from '../../../../shared/chart/describe.ts'

const TYPES = ['bar', 'line', 'area', 'combo', 'scatter', 'bubble', 'histogram', 'box', 'heatmap', 'treemap', 'waterfall', 'funnel', 'sankey', 'pie', 'donut', 'kpi', 'bullet', 'slope', 'dumbbell'] as const

export function chartStringsFrom(t: TFn): ChartStrings {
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

export function useChartStrings(): ChartStrings {
  const t = useT()
  return useMemo(() => chartStringsFrom(t), [t])
}
