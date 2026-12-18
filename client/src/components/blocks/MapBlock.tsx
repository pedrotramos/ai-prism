// The chat map (charts C5, design-charts §5.3): a choropleth or a point map the model chose. The geometry is fetched lazily (a skeleton until it
// arrives), laid out by the one pure layoutMap and serialized by mapToSvg, so the chat, the PNG export and (C6) the deck draw the same picture.
// The SVG carries data-chart-surface (the PNG export finds it) and every colour is resolved, never var().
//
// Accessibility: the wrapper the shell owns is the one role="img"; its label is the summary this block reports (highest and lowest region by name).
// The regions are not tab stops (5,570 of them would be hostile): the table view is the keyboard and screen-reader path.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { MutableRefObject, PointerEvent, RefObject } from 'react'
import { layoutMap, mapToSvg } from '../../../../shared/geo/layout.ts'
import type { GeoPoint, MapLayout } from '../../../../shared/geo/layout.ts'
import { formatChartValue } from '../../../../shared/chartValue.ts'
import type { Series, ValuePoint } from '../../../../shared/chartValue.ts'
import { fill } from '../../../../shared/chart/describe.ts'
import type { ChartSpec } from '../../../../shared/chartSpec.ts'
import { resolveMap } from '../../lib/geoClient.ts'
import type { ResolvedMap } from '../../lib/geoClient.ts'
import { useI18n } from '../../lib/i18n.tsx'
import { useChartStrings } from './chartStrings.ts'
import { useChartTheme } from './chartHooks.ts'
import { mapStrings } from './mapStrings.ts'
import { isDarkTheme, mapPalette, mapSummary, mapUnmatched } from './mapModel.ts'
import ChartSkeleton from './ChartSkeleton.tsx'
import { sizeRef } from './sizeRef.ts'

export const MAP_ATTRIBUTION = 'Natural Earth · IBGE'
const HEIGHT = 288
const HIT_PX = 14
const LEGEND_SCALE = 1.6

interface Props {
  spec: ChartSpec
  frameRef: RefObject<HTMLElement | null>
  onError: (kind: 'draw' | 'load') => void
}

interface Tip {
  x: number
  y: number
  name: string
  value: string
}

export default function MapBlock({ spec, frameRef, onError }: Props) {
  const { locale } = useI18n()
  const ms = useMemo(() => mapStrings(locale), [locale])
  const strings = useChartStrings()
  const theme = useChartTheme(frameRef)
  const [map, setMap] = useState<ResolvedMap | null>(null)
  const [tip, setTip] = useState<Tip | null>(null)
  const host = useRef<HTMLDivElement | null>(null)
  const uid = useId() // the hatch pattern is referenced by id: two maps on a page must not share it

  useEffect(() => {
    let live = true
    setMap(null)
    resolveMap(spec).then(
      (r) => {
        if (!live) return
        if (r) setMap(r)
        else onError('draw') // fewer than 80% of the regions resolve: the table
      },
      () => live && onError('load'),
    )
    return () => {
      live = false
    }
  }, [spec, onError])

  const layout: MapLayout | null = useMemo(() => {
    if (!map || !theme) return null
    try {
      const pal = mapPalette(theme, isDarkTheme(theme))
      return map.plan.kind === 'choropleth'
        ? layoutMap('choropleth', map.file, map.plan.series as Series<ValuePoint>[], pal, locale)
        : layoutMap('pointmap', map.file, map.plan.series as Series<GeoPoint>[], pal, locale)
    } catch {
      return null
    }
  }, [map, theme, locale])

  useEffect(() => {
    if (map && theme && !layout) onError('draw')
  }, [map, theme, layout, onError])

  const summary = useMemo(
    () =>
      layout && map
        ? mapSummary(layout, { kind: map.plan.kind, title: spec.format?.title ?? '', locale, strings: { ...strings, typeNames: { ...strings.typeNames, choropleth: ms.typeChoropleth, pointmap: ms.typePointmap } }, regionsOne: ms.regionsOne, regionsMany: ms.regionsMany })
        : null,
    [layout, map, spec, locale, strings, ms],
  )
  // the shell owns the one role="img" (and a generic label until now): this block puts the richer text alternative on it
  useEffect(() => {
    if (summary) host.current?.closest('[role="img"]')?.setAttribute('aria-label', summary)
  }, [summary])

  // one SVG string; the shell's wrapper is the text alternative, so the SVG itself is hidden from assistive tech
  const svg = useMemo(() => {
    if (!layout) return ''
    const s = mapToSvg(layout, { attribution: MAP_ATTRIBUTION, ariaLabel: '', textScale: LEGEND_SCALE, patternId: `nodata-${uid}` })
    return s.replace(/ role="img" aria-label="[^"]*"/, ' aria-hidden="true"')
  }, [layout, uid])

  const onMove = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      const svgEl = host.current?.querySelector('svg')
      const g = svgEl?.querySelector(':scope > g')
      if (!svgEl || !g || !layout || !map) return
      const noValue = ms.noValue
      let hit: { name: string; value: number | null } | null = null
      if (map.plan.kind === 'choropleth') {
        const i = e.target instanceof Element && e.target.parentElement === g ? Array.prototype.indexOf.call(g.querySelectorAll(':scope > path'), e.target) : -1
        const r = layout.regions[i]
        if (r) hit = { name: r.n, value: r.value }
      } else {
        // the target is larger than the mark: the nearest point within HIT_PX of the pointer, not only a pointer exactly on a 3 px dot
        // pointer to the map group's own coordinates through its CTM: right whatever the letterboxing of the SVG in its box
        const m = (g as SVGGraphicsElement).getScreenCTM()?.inverse()
        if (!m) return
        const q = new DOMPoint(e.clientX, e.clientY).matrixTransform(m)
        const [px, py, k] = [q.x, q.y, m.a]
        let best = Infinity
        for (const p of layout.points) {
          const d = Math.hypot(p.cx - px, p.cy - py)
          if (d <= Math.max(p.r, HIT_PX * k) && d < best) (best = d), (hit = { name: p.label || p.group || '', value: p.value })
        }
      }
      if (!hit) return setTip(null)
      const host0 = host.current!.getBoundingClientRect()
      setTip({ x: e.clientX - host0.left + 12, y: e.clientY - host0.top + 12, name: hit.name, value: hit.value === null ? noValue : formatChartValue(hit.value, locale) })
    },
    [layout, map, locale, ms],
  )

  if (!layout) return <ChartSkeleton height={HEIGHT} />
  const unmatched = mapUnmatched(map!.plan, layout)
  const point = map!.plan.kind === 'pointmap'
  return (
    <div className="w-full" data-map data-map-layer={map!.plan.layer}>
      <div ref={host} className="relative w-full" onPointerMove={onMove} onPointerLeave={() => setTip(null)}>
        <div className="w-full [&>svg]:mx-auto [&>svg]:block [&>svg]:h-auto [&>svg]:max-h-[34rem] [&>svg]:w-full" dangerouslySetInnerHTML={{ __html: svg }} />
        {tip && (
          <div
            ref={sizeRef({ left: `${tip.x}px`, top: `${tip.y}px` })}
            aria-hidden="true"
            data-map-tip
            className="pointer-events-none absolute z-10 max-w-[16rem] rounded-control border border-border bg-raised px-2 py-1 text-label text-fg shadow-sm"
          >
            {fill(ms.tip, { name: tip.name, value: tip.value })}
          </div>
        )}
      </div>
      {unmatched > 0 && (
        <p data-map-unmatched className="px-2 pt-1 text-label text-muted">
          {unmatched === 1 ? (point ? ms.unmatchedPointOne : ms.unmatchedOne) : fill(point ? ms.unmatchedPointMany : ms.unmatchedMany, { n: unmatched })}
        </p>
      )}
    </div>
  )
}
