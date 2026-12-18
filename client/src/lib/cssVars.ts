// Data-driven CSS custom properties (a brand preview, a color swatch): values chosen at runtime by an admin or read from
// a website, so they cannot be design tokens. The element gets them as variables and its classes read them through
// var(); nothing else in the app sees them.
import { useCallback } from 'react'

/** A ref callback that writes `vars` (e.g. { '--pv-accent': '#EB6619' }) onto the element it is attached to. */
export function useCssVars(vars: Record<string, string>): (el: HTMLElement | null) => void {
  const key = JSON.stringify(vars)
  return useCallback(
    (el: HTMLElement | null) => {
      if (!el) return
      for (const [k, v] of Object.entries(JSON.parse(key) as Record<string, string>)) el.style.setProperty(k, v)
    },
    [key],
  )
}
