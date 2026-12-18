// Chart families: the ECharts parts that only some types need are separate chunks, so the first chart loads the core and no chunk passes the 250 KB
// gzip gate (design-charts.md §R.8 CH2; the split was decided after the single chunk measured 269 KB). No type is trimmed: a type outside the core
// loads its family before it is drawn.
//
//   core (setup.ts)  bar, line, scatter, pie + grid, tooltip, legend, dataZoom, marks, aria, title, graphic   -> bar, line, area, combo, scatter, bubble,
//                    histogram, waterfall, pie, donut, kpi, bullet, slope
//   boxplot          box            heatmap  heatmap (+ visualMap)     treemap  treemap     sankey  sankey
//   funnel           funnel         custom   dumbbell (custom series)
import type { ChartType } from '../chartSpec.ts'

export const FAMILIES = ['boxplot', 'heatmap', 'treemap', 'sankey', 'funnel', 'custom'] as const
export type Family = (typeof FAMILIES)[number]

const OF: Partial<Record<ChartType, Family>> = { box: 'boxplot', heatmap: 'heatmap', treemap: 'treemap', sankey: 'sankey', funnel: 'funnel', dumbbell: 'custom' }
/** The family a type needs on top of the core; null when the core draws it. */
export const familyOf = (t: ChartType): Family | null => OF[t] ?? null

export function createFamilyLoader(importers: Record<Family, () => Promise<unknown>>) {
  const pending = new Map<Family, Promise<void>>()
  const done = new Set<Family>()
  return {
    isLoaded: (f: Family | null): boolean => f === null || done.has(f),
    /** Resolves when the family is registered. A success is cached; a failure is forgotten so the next call imports again (Try again). */
    load(f: Family | null): Promise<void> {
      if (f === null || done.has(f)) return Promise.resolve()
      let p = pending.get(f)
      if (!p) {
        p = importers[f]().then(() => {
          done.add(f)
        })
        pending.set(f, p)
        p.catch(() => pending.delete(f))
      }
      return p
    },
  }
}

export const familyLoader = createFamilyLoader({
  boxplot: () => import('./family/boxplot.ts'),
  heatmap: () => import('./family/heatmap.ts'),
  treemap: () => import('./family/treemap.ts'),
  sankey: () => import('./family/sankey.ts'),
  funnel: () => import('./family/funnel.ts'),
  custom: () => import('./family/custom.ts'),
})
