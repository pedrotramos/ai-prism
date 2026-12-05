// The lazy half of a chart block: the compiled option on an ECharts surface, themed from the app's tokens. ChartBlock loads this (and with it ECharts)
// only when the first chart is on screen, so the library is not in the first bundle.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MutableRefObject, RefObject } from 'react'
import { memoCompileECharts } from '../../../../shared/chart/compileECharts.ts'
import type { CompileContext } from '../../../../shared/chart/compileECharts.ts'
import { suggestHeight } from '../../../../shared/chart/support.ts'
import { familyLoader, familyOf } from '../../../../shared/chart/families.ts'
import { chartThemeFromApp } from '../../../../shared/chart/theme.ts'
import type { ChartTheme } from '../../../../shared/chart/theme.ts'
import type { ChartSpec } from '../../../../shared/chartSpec.ts'
import { useI18n } from '../../lib/i18n.tsx'
import { useChartStrings } from './chartStrings.ts'
import EChartSurface from './EChartSurface.tsx'
import type { SurfaceHandle } from './EChartSurface.tsx'
import KpiTile from './KpiTile.tsx'
import { sizeRef } from './sizeRef.ts'
import ChartSkeleton from './ChartSkeleton.tsx'

export interface ChartViewHandle {
  resetZoom: () => void
}

// Bumps when the theme changes (data-theme / class on <html>), so the tokens are read again.
function useThemeVersion(): number {
  const [v, setV] = useState(0)
  useEffect(() => {
    const mo = new MutationObserver(() => setV((x) => x + 1))
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] })
    return () => mo.disconnect()
  }, [])
  return v
}

function useChartTheme(frame: RefObject<HTMLElement | null>): ChartTheme | null {
  const version = useThemeVersion()
  const [theme, setTheme] = useState<ChartTheme | null>(null)
  useLayoutEffect(() => {
    const el = frame.current ?? document.documentElement
    const cs = getComputedStyle(el)
    setTheme(chartThemeFromApp((n) => cs.getPropertyValue(n)))
  }, [frame, version])
  return theme
}

function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => typeof matchMedia === 'function' && matchMedia(query).matches)
  useEffect(() => {
    if (typeof matchMedia !== 'function') return
    const m = matchMedia(query)
    const h = () => setOn(m.matches)
    m.addEventListener('change', h)
    return () => m.removeEventListener('change', h)
  }, [query])
  return on
}

interface Props {
  spec: ChartSpec
  frameRef: RefObject<HTMLElement | null>
  handleRef: MutableRefObject<ChartViewHandle | null>
  /** 'draw': the chart cannot be drawn; 'load': a piece of code did not load (the shell offers Try again) */
  onError: (kind: 'draw' | 'load') => void
}

export default function ChartView({ spec, frameRef, handleRef, onError }: Props) {
  const { locale } = useI18n()
  const strings = useChartStrings()
  const theme = useChartTheme(frameRef)
  const reducedMotion = useMedia('(prefers-reduced-motion: reduce)')
  const decal = useMedia('(prefers-contrast: more)')
  const wrap = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(640)
  const surface = useRef<SurfaceHandle | null>(null)

  useLayoutEffect(() => {
    const el = wrap.current
    if (!el) return
    setWidth(Math.round(el.clientWidth) || 640)
    const ro = new ResizeObserver(() => setWidth(Math.round(el.clientWidth) || 640))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    handleRef.current = { resetZoom: () => surface.current?.resetZoom() }
    return () => {
      handleRef.current = null
    }
  }, [handleRef])

  const height = suggestHeight(spec, width)
  const onErr = useCallback(() => onError('draw'), [onError])
  // a type outside the core loads its family first; the skeleton stays until it is registered (no flash of an empty chart)
  const family = familyOf(spec.type)
  const [, setLoaded] = useState(0)
  const ready = familyLoader.isLoaded(family)
  useEffect(() => {
    if (ready) return
    let live = true
    familyLoader.load(family).then(
      () => live && setLoaded((n) => n + 1),
      () => live && onError('load')
    )
    return () => {
      live = false
    }
  }, [family, ready, onError])
  const option = useMemo(() => {
    if (!theme || !ready) return null
    const ctx: CompileContext = { theme, width, height, locale, mode: 'interactive', reducedMotion, strings, decal }
    try {
      return memoCompileECharts(spec, ctx) as Record<string, unknown>
    } catch {
      return null
    }
  }, [spec, theme, ready, width, height, locale, reducedMotion, strings, decal])

  // a compile failure is a chart that cannot be drawn: the shell shows the table
  useEffect(() => {
    if (theme && ready && !option) onErr()
  }, [theme, ready, option, onErr])

  return (
    <div ref={(n) => (sizeRef(spec.type === 'kpi' ? {} : { 'min-height': `${height}px` })(n), (wrap.current = n))} className="w-full">
      {!option && !theme ? null : !option ? (
        <ChartSkeleton height={height} />
      ) : spec.type === 'kpi' ? (
        <KpiTile spec={spec} option={option} locale={locale} strings={strings} handleRef={surface} onError={onErr} />
      ) : (
        <EChartSurface option={option} height={height} handleRef={surface} onError={onErr} />
      )}
    </div>
  )
}
