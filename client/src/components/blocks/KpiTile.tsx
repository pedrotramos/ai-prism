// A kpi in chat: one number that matters, as an HTML tile (big number, signed delta, target progress) with an optional ECharts sparkline.
import { useMemo } from 'react'
import type { Ref } from 'react'
import { kpiFacts } from '../../../../shared/chart/compileECharts.ts'
import type { ChartStrings } from '../../../../shared/chart/describe.ts'
import type { ChartSpec } from '../../../../shared/chartSpec.ts'
import EChartSurface from './EChartSurface.tsx'
import { sizeRef } from './sizeRef.ts'
import type { SurfaceHandle } from './EChartSurface.tsx'

interface Props {
  spec: ChartSpec
  option: Record<string, unknown>
  locale: string
  strings: ChartStrings
  handleRef?: Ref<SurfaceHandle>
  onError?: (e: unknown) => void
}

export default function KpiTile({ spec, option, locale, strings, handleRef, onError }: Props) {
  const f = useMemo(() => kpiFacts(spec, locale, strings), [spec, locale, strings])
  const hasSpark = ((spec.data as { kpi: { spark?: number[] } }).kpi.spark?.length ?? 0) > 1
  const tone = f.deltaTone === 'positive' ? 'text-[color:var(--success)]' : f.deltaTone === 'negative' ? 'text-[color:var(--chart-neg)]' : 'text-muted'
  return (
    <div data-kpi-tile className="flex flex-wrap items-end gap-x-6 gap-y-2 px-4 py-3">
      <div className="min-w-0">
        <div className="text-label text-muted truncate">{f.label}</div>
        <div className="text-display font-semibold text-fg tabular-nums leading-tight" data-kpi-value>{f.valueText}</div>
        <div className="flex flex-wrap items-center gap-x-3 text-label">
          {f.deltaText && <span data-kpi-delta className={`font-semibold tabular-nums ${tone}`}>{f.deltaText}</span>}
          {f.previousText && <span className="text-muted">{f.previousText}</span>}
          {f.targetText && <span className="text-muted">{f.targetText}</span>}
        </div>
        {f.progress !== null && (
          <div className="mt-2 h-1.5 w-48 max-w-full rounded-full bg-surface-3" aria-hidden>
            <div ref={sizeRef({ width: `${Math.max(0, Math.min(1, f.progress)) * 100}%` })} className="h-full rounded-full bg-[color:var(--chart-1)]" />
          </div>
        )}
      </div>
      {hasSpark && (
        <div className="min-w-32 max-w-xs flex-1">
          <EChartSurface option={option} height={56} handleRef={handleRef} onError={onError} />
        </div>
      )}
    </div>
  )
}
