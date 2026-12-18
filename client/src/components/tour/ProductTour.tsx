import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useT } from '../../lib/i18n.tsx'
import { useModalDialog } from '../../lib/useModalDialog.ts'
import { findAnchor } from '../../lib/tour.ts'
import type { TourStep } from '../../lib/tour.ts'

// The first-visit tour: a dimmed page with a spotlight on the real element of the step, and a popover beside it (title, text,
// "Step n of m", Back / Next, and "Skip tour" on every step). It is a modal dialog: focus moves in and stays in, Tab wraps,
// Esc leaves the tour (= skip), the arrow keys move between steps, and focus goes back to where it was when it ends.
// A step whose element disappeared (the window narrowed, the sidebar collapsed) is reported through onMissing and dropped.

const PAD = 6 // breathing room around the spotlighted element
const GAP = 12 // between the spotlight and the popover
const MARGIN = 12 // minimum distance from the viewport edge

interface Box {
  top: number
  left: number
  width: number
  height: number
}

const boxOf = (el: Element): Box => {
  const r = el.getBoundingClientRect()
  return { top: r.top - PAD, left: r.left - PAD, width: r.width + 2 * PAD, height: r.height + 2 * PAD }
}

interface Place {
  top: number
  left: number
}

/** Where the popover goes: below the spotlight when it fits, else above, else beside it; always inside the viewport. */
function place(target: Box, pop: { width: number; height: number }, vw: number, vh: number): Place {
  const clampX = (x: number) => Math.max(MARGIN, Math.min(x, vw - pop.width - MARGIN))
  const clampY = (y: number) => Math.max(MARGIN, Math.min(y, vh - pop.height - MARGIN))
  const below = target.top + target.height + GAP
  if (below + pop.height <= vh - MARGIN) return { top: below, left: clampX(target.left) }
  const above = target.top - GAP - pop.height
  if (above >= MARGIN) return { top: above, left: clampX(target.left) }
  const right = target.left + target.width + GAP
  if (right + pop.width <= vw - MARGIN) return { top: clampY(target.top), left: right }
  const left = target.left - GAP - pop.width
  if (left >= MARGIN) return { top: clampY(target.top), left }
  return { top: clampY(vh - pop.height - MARGIN), left: clampX(MARGIN) }
}

export interface ProductTourProps {
  steps: TourStep[]
  index: number
  onBack: () => void
  onNext: () => void
  /** Skip tour, or Esc: leaves the tour for good (marked skipped) */
  onSkip: () => void
  /** the anchor of the current step is gone: drop that step */
  onMissing: (anchor: string) => void
}

export default function ProductTour({ steps, index, onBack, onNext, onSkip, onMissing }: ProductTourProps) {
  const t = useT()
  const step = steps[index]
  const dialogRef = useRef<HTMLDivElement>(null)
  const nextRef = useRef<HTMLButtonElement>(null)
  const spotRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const bodyId = useId()
  const [box, setBox] = useState<Box | null>(null)
  const [pos, setPos] = useState<Place | null>(null)

  useModalDialog(dialogRef, { onClose: onSkip, initialFocus: () => nextRef.current })

  // measure the anchor (and follow it when the page moves)
  const measure = useCallback(() => {
    if (!step) return
    const el = findAnchor(step.anchor)
    if (!el) {
      onMissing(step.anchor)
      return
    }
    setBox(boxOf(el))
  }, [step, onMissing])

  useLayoutEffect(() => {
    if (!step) return undefined
    const el = findAnchor(step.anchor)
    if (el) el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    measure()
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    return () => {
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
    }
  }, [step, measure])

  // place the popover once its own size is known
  useLayoutEffect(() => {
    const pop = dialogRef.current
    if (!box || !pop) return
    setPos(place(box, { width: pop.offsetWidth, height: pop.offsetHeight }, window.innerWidth, window.innerHeight))
  }, [box, index])

  // the measured rectangles are applied to the elements directly (they change on every scroll and resize, and a style prop per
  // render would be a one-off style on the page)
  useLayoutEffect(() => {
    const el = spotRef.current
    if (!el || !box) return
    el.style.top = `${box.top}px`
    el.style.left = `${box.left}px`
    el.style.width = `${box.width}px`
    el.style.height = `${box.height}px`
  }, [box])
  useLayoutEffect(() => {
    const el = dialogRef.current
    if (!el || !pos) return
    el.style.top = `${pos.top}px`
    el.style.left = `${pos.left}px`
  }, [pos])

  if (!step) return null
  const last = index === steps.length - 1
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault()
      onNext()
    } else if (e.key === 'ArrowLeft' && index > 0) {
      e.preventDefault()
      onBack()
    }
  }
  const progress = t('tour.progress', { n: index + 1, total: steps.length })

  return (
    <div className="fixed inset-0 z-popover" data-testid="tour-root">
      {/* the page behind is out of reach while the tour runs: this layer takes every pointer event */}
      <div className="absolute inset-0" aria-hidden />
      {box && (
        <div
          ref={spotRef}
          aria-hidden
          data-testid="tour-spotlight"
          className="absolute rounded-card pointer-events-none transition-all duration-base ring-2 ring-[var(--accent)] shadow-[0_0_0_100vmax_var(--scrim)]"
        />
      )}
      {!box && <div aria-hidden className="absolute inset-0 bg-[var(--scrim)]" />}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        data-testid="tour-popover"
        data-tour-step={step.id}
        tabIndex={-1}
        onKeyDown={onKey}
        className={`absolute top-0 left-0 w-[min(20rem,calc(100vw-1.5rem))] rounded-card border border-[var(--border)] bg-raised text-fg shadow-raised p-4 ${pos ? '' : 'opacity-0'}`}
      >
        <div className="text-caption text-[var(--muted)] mb-1" data-testid="tour-progress">
          {progress}
        </div>
        <h2 id={titleId} className="text-title font-semibold">
          {t(step.titleKey)}
        </h2>
        <p id={bodyId} className="text-body text-[var(--muted)] mt-1.5">
          {t(step.bodyKey)}
        </p>
        <div role="status" aria-live="polite" className="sr-only">
          {progress}: {t(step.titleKey)}
        </div>
        <div className="mt-4 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onSkip}
            data-testid="tour-skip"
            className="min-h-10 max-md:min-h-11 px-2 rounded-control text-label text-[var(--muted)] hover:text-[var(--text)] hover:bg-[var(--surface-3)] transition-colors duration-fast"
          >
            {t('tour.skip')}
          </button>
          <div className="flex items-center gap-2">
            {index > 0 && (
              <button
                type="button"
                onClick={onBack}
                data-testid="tour-back"
                className="min-h-10 max-md:min-h-11 px-3 rounded-control border border-[var(--border)] text-label font-medium hover:bg-[var(--surface-3)] transition-colors duration-fast"
              >
                {t('tour.back')}
              </button>
            )}
            <button
              ref={nextRef}
              type="button"
              onClick={onNext}
              data-testid="tour-next"
              className="min-h-10 max-md:min-h-11 px-4 rounded-control bg-action text-on-action text-label font-semibold hover:opacity-90"
            >
              {last ? t('tour.finish') : t('tour.next')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
