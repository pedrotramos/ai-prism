// smooth-stream: the paced reveal of a streamed answer (STUB for the RED commit: reveals every push at the next frame, like before).
export const MAX_LAG_MS = 600
export const FIRST_LAG_MS = 300
export const MS_PER_CHAR = 3
export const LAG_SLACK = 1.15
export const FRAME_MS = 1000 / 60
export const INSTANT_BACKLOG = 2500

export interface PacerOptions {
  /** the whole text accumulated so far (the pacer reveals a prefix of it) */
  getText: () => string
  /** show text[0, shown) */
  paint: (shown: number) => void
  now: () => number
  raf: (cb: (t: number) => void) => number
  caf: (h: number) => void
  /** false: reveal per chunk at the next frame (prefers-reduced-motion) */
  paced: boolean
}
export interface Pacer {
  push: () => void
  flush: () => void
  freeze: () => void
  shown: () => number
}

export function createPacer(o: PacerOptions): Pacer {
  let shown = 0
  let h: number | null = null
  return {
    push() {
      if (h != null) return
      h = o.raf(() => {
        h = null
        shown = o.getText().length
        o.paint(shown)
      })
    },
    flush() {
      if (h != null) o.caf(h)
      h = null
      shown = o.getText().length
      o.paint(shown)
    },
    freeze() {},
    shown: () => shown,
  }
}
