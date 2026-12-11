// The renderer's strings, from the UI catalogs (pt, en, es): `chart.type.*` and `chart.s.*`. The compilers take them as data so a server render
// can pass another locale's.
import { useMemo } from 'react'
import { useT } from '../../lib/i18n.tsx'
import type { ChartStrings } from '../../../../shared/chart/describe.ts'
import { chartStringsFrom } from '../../../../shared/chart/stringsFrom.ts'

export { chartStringsFrom } from '../../../../shared/chart/stringsFrom.ts'

export function useChartStrings(): ChartStrings {
  const t = useT()
  return useMemo(() => chartStringsFrom(t), [t])
}
