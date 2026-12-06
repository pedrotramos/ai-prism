// Hooks the chart views share: the chart theme read from the app's tokens (and re-read when the theme flips) and a media query.
import { useEffect, useLayoutEffect, useState } from 'react'
import type { RefObject } from 'react'
import { chartThemeFromApp } from '../../../../shared/chart/theme.ts'
import type { ChartTheme } from '../../../../shared/chart/theme.ts'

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

export function useChartTheme(frame: RefObject<HTMLElement | null>): ChartTheme | null {
  const version = useThemeVersion()
  const [theme, setTheme] = useState<ChartTheme | null>(null)
  useLayoutEffect(() => {
    const el = frame.current ?? document.documentElement
    const cs = getComputedStyle(el)
    setTheme(chartThemeFromApp((n) => cs.getPropertyValue(n)))
  }, [frame, version])
  return theme
}

export function useMedia(query: string): boolean {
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

