// The imperative ECharts surface: one SVG-rendered instance per chart, resized with its box, disposed with it. It only draws the option it is
// given. Interaction state (zoom range, hidden series) is mirrored in data-* attributes so the e2e reads state instead of dragging gestures.
import { useEffect, useImperativeHandle, useRef } from 'react'
import type { Ref } from 'react'
import { sizeRef } from './sizeRef.ts'
import { echarts } from '../../../../shared/chart/setup.ts'

export interface SurfaceHandle {
  resetZoom: () => void
}

interface Props {
  option: Record<string, unknown>
  height: number
  handleRef?: Ref<SurfaceHandle>
  onError?: (e: unknown) => void
  className?: string
}

// The PNG export finds the drawn surface by data-chart-surface; the wrapper (ChartBlock) carries the text alternative, so the role and label ECharts
// puts on its own container (its `aria` option is on for the SSR description) are removed at once, never left nested inside the wrapper's img.
function tidy(node: HTMLElement): void {
  const svg = node.querySelector('svg')
  svg?.setAttribute('data-chart-surface', '')
  svg?.setAttribute('aria-hidden', 'true')
  node.removeAttribute('aria-label')
  node.removeAttribute('role')
}

export default function EChartSurface({ option, height, handleRef, onError, className }: Props) {
  const el = useRef<HTMLDivElement | null>(null)
  const chart = useRef<ReturnType<typeof echarts.init> | null>(null)

  useImperativeHandle(handleRef, () => ({ resetZoom: () => chart.current?.dispatchAction({ type: 'dataZoom', start: 0, end: 100 }) }), [])

  useEffect(() => {
    const node = el.current
    if (!node) return
    const c = echarts.init(node, null, { renderer: 'svg' })
    chart.current = c
    const mark = () => tidy(node)
    c.on('finished', mark)
    c.on('datazoom', () => {
      const z = (c.getOption() as { dataZoom?: Array<{ start?: number; end?: number }> }).dataZoom?.[0]
      node.setAttribute('data-zoom-range', `${Math.round(z?.start ?? 0)}-${Math.round(z?.end ?? 100)}`)
    })
    c.on('legendselectchanged', (e: unknown) => {
      const sel = (e as { selected?: Record<string, boolean> }).selected ?? {}
      node.setAttribute('data-hidden-series', String(Object.values(sel).filter((v) => v === false).length))
    })
    const ro = new ResizeObserver(() => c.resize())
    ro.observe(node)
    // ECharts sets its role and label on its own schedule: strip them whenever they appear
    const mo = new MutationObserver(() => tidy(node))
    mo.observe(node, { attributes: true, attributeFilter: ['role', 'aria-label'] })
    return () => {
      mo.disconnect()
      ro.disconnect()
      c.dispose()
      chart.current = null
    }
  }, [])

  useEffect(() => {
    const c = chart.current
    if (!c) return
    try {
      c.setOption(option as Parameters<typeof c.setOption>[0], { notMerge: true })
      if (el.current) tidy(el.current)
      el.current?.removeAttribute('data-zoom-range')
      el.current?.removeAttribute('data-hidden-series')
    } catch (e) {
      onError?.(e)
    }
  }, [option, onError])

  return <div ref={(n) => (sizeRef({ height: `${height}px` })(n), (el.current = n))} data-echart className={`w-full ${className ?? ''}`} />
}
