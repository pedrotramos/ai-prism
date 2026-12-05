// What a chart shows while its code loads (the ECharts core, then its family): the app's shimmer skeleton at the height the chart will take, so the
// page does not jump and nothing flashes.
import Skeleton from '../Skeleton.tsx'
import type { ComponentType } from 'react'
import { useT } from '../../lib/i18n.tsx'
import { sizeRef } from './sizeRef.ts'

// Skeleton.tsx types `style` as required; it is optional at runtime (same cast as ImageBlock).
const Shimmer = Skeleton as ComponentType<{ className?: string; rounded?: string }>

export default function ChartSkeleton({ height }: { height: number }) {
  const t = useT()
  return (
    <div role="status" aria-busy="true" data-chart-skeleton className="px-2 pt-1">
      <span className="sr-only">{t('chart.loading')}</span>
      <div ref={sizeRef({ height: `${Math.max(48, height - 8)}px` })}>
        <Shimmer className="h-full w-full" rounded="rounded-control" />
      </div>
    </div>
  )
}
