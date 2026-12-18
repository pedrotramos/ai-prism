// The lazy half of a chart block, one step earlier than ChartView: a map is its own chunk (MapBlock, no ECharts core), every other type is the ECharts
// view. Both take the same props. ChartBlock loads this module only when the first chart is on screen.
import { Suspense, lazy } from 'react'
import type { ComponentProps } from 'react'
import { isMapType } from '../../../../shared/chart/support.ts'
import ChartSkeleton from './ChartSkeleton.tsx'

const ChartView = lazy(() => import('./ChartView.tsx'))
const MapBlock = lazy(() => import('./MapBlock.tsx'))

export default function ChartRoute(props: ComponentProps<typeof ChartView>) {
  const View = isMapType(props.spec.type) ? MapBlock : ChartView
  return (
    <Suspense fallback={<ChartSkeleton height={288} />}>
      <View {...props} />
    </Suspense>
  )
}
