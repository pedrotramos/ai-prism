import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import ProductTour from './ProductTour.tsx'
import { useT } from '../../lib/i18n.tsx'
import { TOUR_STEPS, findAnchor, loadTourState, nextIndex, resolveTourSteps, saveTourState, shouldAutoStart } from '../../lib/tour.ts'
import type { TourState, TourStatus, TourStep } from '../../lib/tour.ts'

// Owns the product tour: reads the caller's state once (GET /api/tour), starts the tour by itself on a first visit
// (not_started), and gives Settings "Redo tour" / "Skip tour". Skipping, leaving with Esc and finishing are all written to the
// server, so neither the same browser nor another one shows it again by itself.

export interface TourApi {
  /** null until the first read answers (or when it failed): Settings disables its buttons meanwhile */
  status: TourStatus | null
  running: boolean
  /** Settings: "Redo tour": resets the state and starts now */
  start: () => void
  /** Settings: "Skip tour": marks it skipped (and ends a running one) */
  skip: () => void
}

const NOOP: TourApi = { status: null, running: false, start: () => {}, skip: () => {} }
const TourContext = createContext<TourApi>(NOOP)
export const useTour = (): TourApi => useContext(TourContext)

const AUTO_START_MIN_STEPS = 2
const WAIT_FOR_PAGE_MS = 4000 // a first visit: sessions and models load after the first paint
const REDO_WAIT_MS = 500 // a redo from Settings: the page is already loaded
const POLL_MS = 150

const visibleSteps = (): TourStep[] => resolveTourSteps(findAnchor, () => true)

interface Run {
  steps: TourStep[]
  index: number
}

export function TourProvider({ children, beforeStart, notifyError }: { children: ReactNode; beforeStart?: () => void; notifyError?: (message: string) => void }) {
  const t = useT()
  const notifyRef = useRef(notifyError)
  notifyRef.current = notifyError
  // the last row the server confirmed (read or write answer): what Settings shows when a save fails
  const confirmed = useRef<TourState | null>(null)
  // every write leaves in click order, one at a time, so a slow one can never land after a later one (the server keeps the last to arrive)
  const chain = useRef<Promise<void>>(Promise.resolve())
  const choices = useRef(0) // counts the user's choices in this tab: only the newest decides what Settings shows
  const [state, setState] = useState<TourState | null>(null)
  const [run, setRun] = useState<Run | null>(null)
  const runRef = useRef<Run | null>(null)
  runRef.current = run
  const waiting = useRef<ReturnType<typeof setInterval> | null>(null)
  const beforeStartRef = useRef(beforeStart)
  beforeStartRef.current = beforeStart

  const stopWaiting = () => {
    if (waiting.current) clearInterval(waiting.current)
    waiting.current = null
  }

  /** Wait for the page to have its elements (sessions and models load after the first paint), then show the tour. */
  const begin = useCallback((minSteps: number, waitMs: number) => {
    stopWaiting()
    const began = Date.now()
    const tryStart = () => {
      const steps = visibleSteps()
      const settled = steps.length >= TOUR_STEPS.length - 1 || Date.now() - began >= waitMs
      if (!settled) return false
      stopWaiting()
      if (steps.length >= minSteps) setRun({ steps, index: 0 })
      return true
    }
    if (!tryStart()) waiting.current = setInterval(tryStart, POLL_MS)
  }, [])

  const persist = useCallback(
    (status: TourStatus, stepIndex: number) => {
      const mine = ++choices.current
      setState({ status, step: stepIndex })
      chain.current = chain.current.then(async () => {
        // one retry, only after the first attempt failed (writes never overlap, so the server sees them in click order)
        const saved = (await saveTourState(status, stepIndex)) ?? (await saveTourState(status, stepIndex))
        if (saved) confirmed.current = saved
        if (mine !== choices.current) return // a later choice is in the queue; it decides what is shown
        if (saved) setState(saved)
        else {
          setState(confirmed.current) // the server never heard it: Settings shows what is really stored
          notifyRef.current?.(t('tour.saveFailed'))
        }
      })
    },
    [t]
  )

  useEffect(() => {
    let alive = true
    void loadTourState().then((s) => {
      if (!alive) return
      confirmed.current = s
      setState(s)
      if (shouldAutoStart(s)) begin(AUTO_START_MIN_STEPS, WAIT_FOR_PAGE_MS)
    })
    return () => {
      alive = false
      stopWaiting()
    }
  }, [begin])

  const originalIndex = (r: Run) => Math.max(0, TOUR_STEPS.findIndex((s) => s.id === r.steps[r.index]?.id))

  const finish = useCallback(
    (status: 'skipped' | 'completed') => {
      const r = runRef.current
      setRun(null)
      persist(status, r ? originalIndex(r) : 0)
    },
    [persist]
  )

  const onNext = useCallback(() => {
    const r = runRef.current
    if (!r) return
    const to = nextIndex(r.index, 1, r.steps.length)
    if (to >= r.steps.length) finish('completed')
    else setRun({ ...r, index: to })
  }, [finish])

  const onBack = useCallback(() => {
    const r = runRef.current
    if (r) setRun({ ...r, index: nextIndex(r.index, -1, r.steps.length) })
  }, [])

  // the anchor of the step on screen went away: drop the step; with none left the tour is over
  const onMissing = useCallback(
    (anchor: string) => {
      const r = runRef.current
      if (!r) return
      const steps = r.steps.filter((s) => s.anchor !== anchor)
      if (steps.length === 0) return finish('completed')
      setRun({ steps, index: Math.min(r.index, steps.length - 1) })
    },
    [finish]
  )

  const start = useCallback(() => {
    beforeStartRef.current?.()
    persist('not_started', 0)
    // one frame later so the Settings dialog is gone and its opener has the focus back
    requestAnimationFrame(() => begin(1, REDO_WAIT_MS))
  }, [begin, persist])

  const skip = useCallback(() => {
    stopWaiting()
    if (runRef.current) finish('skipped')
    else persist('skipped', state?.step ?? 0)
  }, [finish, persist, state])

  const api = useMemo<TourApi>(() => ({ status: state?.status ?? null, running: !!run, start, skip }), [state, run, start, skip])

  return (
    <TourContext.Provider value={api}>
      {children}
      {run && <ProductTour steps={run.steps} index={run.index} onBack={onBack} onNext={onNext} onSkip={() => finish('skipped')} onMissing={onMissing} />}
    </TourContext.Provider>
  )
}
