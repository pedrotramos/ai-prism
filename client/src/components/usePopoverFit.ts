import { useLayoutEffect, useState } from 'react'
import type { RefObject } from 'react'
import { toolsPopoverFit } from './toolsPlacement.ts'
import type { Fit } from './toolsPlacement.ts'

/** The app header's height (--topbar-h): a composer menu opening upward must stop below it. */
function topbarInset(): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--topbar-h')
  return Number.parseFloat(raw) || 0
}

/**
 * Where a composer popover opens and how tall it may be, so it stays fully inside the viewport (and
 * below the app header) wherever the composer sits on the page, e.g. mid-page on the new-chat screen.
 * Measured when it opens and when the window resizes; the height reaches the panel as `--pop-max-h`
 * (used from `md` up; below that the panel is a fixed sheet sized in CSS).
 */
export function usePopoverFit(open: boolean, placement: 'up' | 'down', triggerRef: RefObject<HTMLElement | null>, panelRef: RefObject<HTMLElement | null>): 'up' | 'down' {
  const [fit, setFit] = useState<Fit | null>(null)
  useLayoutEffect(() => {
    if (!open) return undefined
    const measure = () => {
      const r = triggerRef.current?.getBoundingClientRect()
      if (!r) return
      const next = toolsPopoverFit({ placement, triggerTop: r.top, triggerBottom: r.bottom, viewportH: window.innerHeight, topInset: topbarInset() })
      setFit(next)
      panelRef.current?.style.setProperty('--pop-max-h', `${Math.round(next.maxHeight)}px`)
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [open, placement, triggerRef, panelRef])
  return fit?.side ?? placement
}
