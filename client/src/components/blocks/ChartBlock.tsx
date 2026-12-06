// The chart block shell (design-charts.md §R.5): the frame, the title, the Chart/Table switch and the toolbar (PNG, CSV, reset zoom). The drawing is
// lazy: ChartView (ECharts) loads with the first chart, LegacyChart (Recharts) only under CHART_ENGINE=legacy. The shell reads the spec through
// readChartSpec (v2 as stored, v1 upgraded, both validated) and never changes its type; what cannot be drawn is shown as the data in a table with
// a quiet footnote.
import { Component, Suspense, lazy, useCallback, useId, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import * as Icon from '../Icons.tsx'
import { downloadChartAsPng, downloadChartCsv } from '../../chartExport.ts'
import { useT, useI18n } from '../../lib/i18n.tsx'
import type { TFn } from '../../lib/tFn.ts'
import TableBlock from './TableBlock.tsx'
import PivotBlock from './PivotBlock.tsx'
import BlockFrame from './BlockFrame.tsx'
import BlockSwitch, { tabId } from './BlockSwitch.tsx'
import { chartToTable, chartViewOptions, rawSpecTable, rawSpecTitle, readChartSpec, resolveChartEngine } from './blockData.ts'
import type { ChartBlockData, ChartEngine, ChartViewId, TableBlockData } from './blockData.ts'
import { useChartStrings } from './chartStrings.ts'
import type { ChartViewHandle } from './ChartView.tsx'
import ChartSkeleton from './ChartSkeleton.tsx'
import { describeChart, chartRows } from '../../../../shared/chart/describe.ts'
import { MAP_TYPES, isEChartsType, suggestHeight, zoomable } from '../../../../shared/chart/support.ts'
import { downgradeChartBlock } from '../../../../shared/chartSpecUpgrade.js'
import type { ChartSpec } from '../../../../shared/chartSpec.js'

const loadChartView = () => lazy(() => import('./ChartView.tsx'))
const loadMapBlock = () => lazy(() => import('./MapBlock.tsx'))
const LegacyChart = lazy(() => import('./LegacyChart.tsx'))

// CHART_ENGINE: a build-time default (VITE_CHART_ENGINE) that a browser can override per profile (localStorage `prism.chartEngine`).
function readEngine(): ChartEngine {
  let stored: unknown
  try {
    stored = typeof localStorage === 'object' ? localStorage.getItem('prism.chartEngine') : null
  } catch {
    stored = null
  }
  return resolveChartEngine(stored ?? (import.meta as { env?: Record<string, unknown> }).env?.VITE_CHART_ENGINE)
}

// A chunk that fails to load is a chart that cannot be drawn: the table takes its place.
class Boundary extends Component<{ onError: () => void; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override componentDidCatch() {
    this.props.onError()
  }
  override render() {
    return this.state.failed ? null : this.props.children
  }
}

const TABLE_ICON = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M3 10h18M3 15h18M9 4v16" />
  </svg>
)

const BTN =
  'tap-target inline-flex items-center gap-1.5 rounded-control px-2 text-label text-muted hover:bg-surface-3 hover:text-fg transition-colors duration-fast'

function tableOf(spec: ChartSpec | null, block: ChartBlockData, header: string): TableBlockData {
  if (spec) {
    const { columns, rows } = chartRows(spec, header)
    return { type: 'table', title: null, columns, rows: rows.map((r) => r.map((c) => (c === null ? null : String(c)))) }
  }
  const raw = rawSpecTable(block, header)
  if (raw) return raw
  return Array.isArray(block.series) ? chartToTable({ ...block, series: block.series.map((s) => ({ ...s, data: Array.isArray(s?.data) ? s.data : [] })) }, header) : { type: 'table', title: null, columns: [], rows: [] }
}

export default function ChartBlock({ block }: { block: ChartBlockData }) {
  const t: TFn = useT()
  const { locale } = useI18n()
  const strings = useChartStrings()
  const uid = useId()
  const panelId = `${uid}-panel`
  const frameRef = useRef<HTMLDivElement>(null)
  const handle = useRef<ChartViewHandle | null>(null)
  // 'draw': the chart cannot be drawn; 'load': a chunk did not load (a lazy import is cached as failed, so Try again makes a new one)
  const [failure, setFailure] = useState<null | 'draw' | 'load'>(null)
  const [attempt, setAttempt] = useState(0)
  const ChartView = useMemo(loadChartView, [attempt])
  const MapBlock = useMemo(loadMapBlock, [attempt])
  const [mapLabel, setMapLabel] = useState<string | null>(null)
  const loadFailed = failure === 'load'
  const onViewError = useCallback((k: 'draw' | 'load') => setFailure(k), [])
  const engine = useMemo(readEngine, [])
  const spec = useMemo(() => readChartSpec(block, locale), [block, locale])
  const isV1 = !block.spec && block.v !== 2

  // what the chosen engine can draw: ECharts any non-map type; the legacy engine the 8 v1 kinds; a map is always MapBlock (maps never used Recharts)
  const legacy: ChartBlockData | null = useMemo(() => {
    if (engine !== 'legacy') return null
    if (isV1) return spec ? block : null
    const v1 = spec ? downgradeChartBlock(spec) : null
    return v1 as ChartBlockData | null
  }, [engine, isV1, spec, block])
  const isMap = !!spec && (MAP_TYPES as readonly string[]).includes(spec.type)
  const drawable = failure === null && !!spec && (isMap || (engine === 'legacy' ? !!legacy : isEChartsType(spec.type)))
  const matrix = !!spec && spec.type === 'heatmap'
  const options = chartViewOptions(matrix)
  const firstView: ChartViewId = drawable ? (spec?.format?.view === 'pivot' ? 'pivot' : 'chart') : 'table'
  const [picked, setPicked] = useState<ChartViewId | null>(null)
  const view: ChartViewId = !drawable ? 'table' : picked && options.includes(picked) ? picked : firstView

  const f = spec?.format
  const title = f?.title ?? block.title ?? (spec ? undefined : rawSpecTitle(block))
  const subtitle = [f?.subtitle, f?.caption ?? block.caption, f?.source ? t('chart.source', { source: f.source }) : null].filter(Boolean).join(' · ')
  const ariaLabel = spec ? (isMap && mapLabel) || describeChart(spec, locale, strings) : `${title || t('chart.untitled')}`
  const typeAttr = spec ? (spec.format?.view === 'pivot' ? 'pivot' : spec.type) : String(block.chartType ?? 'bar')
  const height = spec ? suggestHeight(spec, 640) : 288
  const canZoom = drawable && view === 'chart' && engine === 'echarts' && !!spec && zoomable(spec)

  const switchOptions = options.map((id) => ({
    id,
    label: t(`chart.view.${id}`),
    icon: id === 'chart' ? undefined : TABLE_ICON,
  }))
  const fallback = <ChartSkeleton height={height} />
  const csvName = (title as string | undefined) || 'chart'

  return (
    <BlockFrame
      block="chart"
      attrs={{ 'data-chart-type': typeAttr }}
      frameRef={frameRef}
      title={title}
      subtitle={subtitle || undefined}
      actions={
        drawable ? (
          <div className="ml-auto max-w-full">
            <BlockSwitch label={t('chart.switchLabel')} options={switchOptions} value={view} onChange={(v) => setPicked(v as ChartViewId)} panelId={panelId} idPrefix={uid} />
          </div>
        ) : undefined
      }
      footer={
        spec || legacy ? (
          <>
            {!drawable && <span data-chart-note className="mr-auto">{t(loadFailed ? 'chart.renderError' : 'chart.fallbackNote')}</span>}
            {!drawable && loadFailed && (
              <button type="button" data-chart-retry onClick={() => (setFailure(null), setAttempt((a) => a + 1))} className={BTN}>
                <Icon.Regenerate size={14} />
                <span>{t('chart.retry')}</span>
              </button>
            )}
            {view === 'chart' && drawable && (
              <button type="button" onClick={() => downloadChartAsPng(frameRef.current, title as string | undefined)} className={`${BTN} ml-auto`}>
                <Icon.Download size={14} />
                <span>{t('chart.exportPng')}</span>
              </button>
            )}
            {spec && (
              <button type="button" onClick={() => downloadChartCsv(spec, csvName)} className={`${BTN} ${view === 'chart' && drawable ? '' : 'ml-auto'}`}>
                <Icon.Download size={14} />
                <span>{t('chart.exportCsv')}</span>
              </button>
            )}
            {canZoom && (
              <button type="button" onClick={() => handle.current?.resetZoom()} className={BTN}>
                <Icon.Undo size={14} />
                <span>{t('chart.resetZoom')}</span>
              </button>
            )}
          </>
        ) : (
          <span data-chart-note>{t('chart.fallbackNote')}</span>
        )
      }
    >
      <div id={panelId} role="tabpanel" aria-labelledby={tabId(uid, view)} className="px-2 pt-1 pb-2">
        {view === 'chart' && drawable ? (
          <div role="img" aria-label={ariaLabel} className="w-full">
            <Boundary onError={() => setFailure('load')}>
              <Suspense fallback={fallback}>
                {engine === 'legacy' && legacy ? <LegacyChart block={legacy} ariaLabel={ariaLabel} /> : isMap ? <MapBlock spec={spec as ChartSpec} frameRef={frameRef} onError={onViewError} onSummary={setMapLabel} /> : <ChartView spec={spec as ChartSpec} frameRef={frameRef} handleRef={handle} onError={onViewError} />}
              </Suspense>
            </Boundary>
          </div>
        ) : view === 'pivot' && spec ? (
          <div className="px-2 pb-1">
            <PivotBlock block={{ ...((downgradeChartBlock(spec) ?? block) as ChartBlockData), chartType: 'pivot' }} />
          </div>
        ) : (
          <div className="px-2 pb-1">
            <TableBlock embedded block={tableOf(spec, block, t('chart.category'))} />
          </div>
        )}
      </div>
    </BlockFrame>
  )
}
