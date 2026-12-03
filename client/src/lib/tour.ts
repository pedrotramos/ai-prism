import { getJSON, putJSON } from '../api.ts'

// The first-visit product tour: its steps, which of them can be shown right now, and the per-user state on the server
// (GET/PUT /api/tour, so a second browser does not replay it). Pure logic; the overlay is components/tour/ProductTour.tsx.

export type TourStatus = 'not_started' | 'skipped' | 'completed'
export interface TourState {
  status: TourStatus
  /** the last step shown, 0-based */
  step: number
}

export interface TourStep {
  id: string
  /** the value of the data-tour attribute on the real element the step points at */
  anchor: string
  titleKey: string
  bodyKey: string
}

const step = (id: string, anchor: string): TourStep => ({ id, anchor, titleKey: `tour.${id}.title`, bodyKey: `tour.${id}.body` })

/** New chat, composer, model picker, artifacts/studios, projects, sharing, then the account menu (Settings and "Redo tour"). */
export const TOUR_STEPS: readonly TourStep[] = Object.freeze([
  step('newChat', 'new-chat'),
  step('composer', 'composer'),
  step('modelPicker', 'model-picker'),
  step('artifacts', 'artifacts'),
  step('projects', 'projects'),
  step('share', 'share'),
  step('account', 'account'),
])

/**
 * The steps whose anchor is on the page and visible now, in tour order. A step whose element is missing (collapsed sidebar, the
 * mobile drawer, no open chat so no Share button) is left out, so the tour never points at nothing.
 */
export function resolveTourSteps<E>(find: (anchor: string) => E | null | undefined, isVisible: (el: E) => boolean): TourStep[] {
  return TOUR_STEPS.filter((s) => {
    const el = find(s.anchor)
    return !!el && isVisible(el)
  })
}

/** The tour starts by itself only on a successful read that says not_started: a failed read never replays it. */
export function shouldAutoStart(state: TourState | null): boolean {
  return !!state && state.status === 'not_started'
}

/** `index + dir` kept in [0, total]; total itself means "past the last step" (finished). */
export function nextIndex(index: number, dir: 1 | -1, total: number): number {
  return Math.min(total, Math.max(0, index + dir))
}

export function parseTourState(raw: unknown): TourState | null {
  if (!raw || typeof raw !== 'object') return null
  const { status, step: n } = raw as { status?: unknown; step?: unknown }
  if (status !== 'not_started' && status !== 'skipped' && status !== 'completed') return null
  return { status, step: typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : 0 }
}

/** null when the read failed or the body is not a tour state (the caller then does not start the tour). */
export async function loadTourState(): Promise<TourState | null> {
  try {
    return parseTourState(await getJSON('/api/tour'))
  } catch {
    return null
  }
}

let lastSeq = 0
/** The order of the user's choices: the clock at click time, strictly increasing within this tab. The server ignores an older one. */
export function nextSeq(): number {
  lastSeq = Math.max(lastSeq + 1, Date.now())
  return lastSeq
}

/** The row as the server holds it after the write, or null when the write failed (a stale write answers with what is stored). */
export async function saveTourState(status: TourStatus, stepIndex = 0, seq: number = nextSeq()): Promise<TourState | null> {
  try {
    return parseTourState(await putJSON('/api/tour', { status, step: stepIndex, seq }))
  } catch {
    return null
  }
}

/** A real, visible element on screen (not hidden, not in the closed mobile drawer, not inert). Browser only. */
export function isAnchorVisible(el: Element): boolean {
  if (el.closest('[inert],[aria-hidden="true"]')) return false
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return false
  if (r.right <= 0 || r.bottom <= 0 || r.left >= window.innerWidth || r.top >= window.innerHeight) return false
  const cs = getComputedStyle(el)
  return cs.visibility !== 'hidden' && cs.display !== 'none'
}

/** The first visible element carrying data-tour="<anchor>" (the sidebar and its rail both carry some). */
export function findAnchor(anchor: string): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(`[data-tour="${anchor}"]`)) if (isAnchorVisible(el)) return el
  return null
}
