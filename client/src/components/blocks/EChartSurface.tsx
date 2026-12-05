// The imperative ECharts surface: one SVG-rendered instance per chart, resized with its box, disposed with it. It only draws the option it is
// given. Interaction state (zoom range, hidden series) is mirrored in data-* attributes so the e2e reads state instead of dragging gestures.
import { useEffect, useImperativeHandle, useRef } from 'react'
import type { Ref } from 'react'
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

export default function EChartSurface({ option, height, handleRef, onError, className }: Props) {
  const el = useRef<HTMLDivElement>(null)
  const chart = useRef<ReturnType<typeof echarts.init> | null>(null)

  useImperativeHandle(handleRef, () => ({ resetZoom: () => chart.current?.dispatchAction({ type: 'dataZoom', start: 0, end: 100 }) }), [])

  useEffect(() => {
    const node = el.current
    if (!node) return
    const c = echarts.init(node, null, { renderer: 'svg' })
    chart.current = c
    const mark = () => {
      // the PNG export finds the drawn surface by this attribute; the wrapper carries the text alternative, so ECharts' own is removed
      node.querySelector('svg')?.setAttribute('data-chart-surface', '')
      node.removeAttribute('aria-label')
      node.removeAttribute('role')
      node.querySelector('svg')?.setAttribute('aria-hidden', 'true')
    }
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
    return () => {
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
      el.current?.removeAttribute('data-zoom-range')
      el.current?.removeAttribute('data-hidden-series')
    } catch (e) {
      onError?.(e)
    }
  }, [option, onError])

  return <div ref={el} data-echart style={{ height, width: '100%' }} className={className} />
}
