import { useCallback, useEffect, useRef, useState } from 'react'
import ProductTour from '../tour/ProductTour.tsx'
import { findAnchor } from '../../lib/tour.ts'
import type { TourStep } from '../../lib/tour.ts'
import { STUDIO_TOUR_KEY, parseTourMemory, shouldAutoStartStudioTour } from './studioLogic.ts'

// The Studio's guided tour, on the product tour's own overlay (spotlight, popover, focus trap, Esc = skip). It starts by itself the first time the
// Studio opens in a browser; Skip, Esc and Finish are remembered, and the "Tour" button in the header runs it again. Its steps are the Studio's anchors.

const step = (id: string, anchor: string): TourStep => ({ id, anchor, titleKey: `agentStudio.tour.${id}.title`, bodyKey: `agentStudio.tour.${id}.body` })
export const STUDIO_TOUR_STEPS: readonly TourStep[] = Object.freeze([step('palette', 'studio-palette'), step('canvas', 'studio-canvas'), step('panel', 'studio-panel'), step('save', 'studio-save'), step('run', 'studio-run-tab')])

const read = (): ReturnType<typeof parseTourMemory> => {
  try {
    return parseTourMemory(localStorage.getItem(STUDIO_TOUR_KEY))
  } catch {
    return null
  }
}
const write = (v: 'done' | 'skipped' | null) => {
  try {
    if (v) localStorage.setItem(STUDIO_TOUR_KEY, v)
    else localStorage.removeItem(STUDIO_TOUR_KEY)
  } catch {
    /* private mode: the tour is just offered again next time */
  }
}
const visible = (): TourStep[] => STUDIO_TOUR_STEPS.filter((s) => findAnchor(s.anchor))

/** `ready`: the Studio drew its panels (the anchors exist). Returns the overlay to render and `start` for the "Tour" button. */
export function useStudioTour(ready: boolean): { overlay: JSX.Element | null; start: () => void; running: boolean } {
  const [run, setRun] = useState<{ steps: TourStep[]; index: number } | null>(null)
  const auto = useRef(false)
  const start = useCallback(() => {
    const steps = visible()
    if (steps.length) setRun({ steps, index: 0 })
  }, [])
  useEffect(() => {
    if (!ready || auto.current) return
    auto.current = true
    if (!shouldAutoStartStudioTour(read())) return
    const id = requestAnimationFrame(start)
    return () => cancelAnimationFrame(id)
  }, [ready, start])
  const end = (v: 'done' | 'skipped') => {
    write(v)
    setRun(null)
  }
  const overlay = run ? (
    <ProductTour
      steps={run.steps}
      index={run.index}
      onBack={() => setRun({ ...run, index: Math.max(0, run.index - 1) })}
      onNext={() => (run.index + 1 >= run.steps.length ? end('done') : setRun({ ...run, index: run.index + 1 }))}
      onSkip={() => end('skipped')}
      onMissing={(anchor) => {
        const steps = run.steps.filter((s) => s.anchor !== anchor)
        if (!steps.length) end('done')
        else setRun({ steps, index: Math.min(run.index, steps.length - 1) })
      }}
    />
  ) : null
  return { overlay, start, running: !!run }
}
