// The slide render host contract (design-slides §3.1 Option A, §4.1). A host takes ONE slide's
// <section> markup, renders it in an isolated, offline browser at the 1280x720 stage and
// returns the checker's report (shared/slideLint) plus, on request, a PNG. Callers (the review
// orchestrator, the baseline script) see only this interface; chromiumHost.ts is the one
// implementation. Failure is data: an unavailable renderer is a RenderError with a code the
// caller turns into `skipped`, never a crash of the turn.
import type { LintOptions, LintReport } from '../../shared/slideLint/index.ts'
import type { SlideDocTemplate, SlideDocVersion } from '../../shared/slideDocument.ts'
import type { FitOptions, FitResult } from '../../shared/slideFit/index.ts'

export type RenderErrorCode =
  | 'disabled' // DECK_VISUAL_REVIEW=off
  | 'renderer_unavailable' // the browser cannot launch here (libs, sandbox, arch)
  | 'breaker_open' // too many crashes lately; refused without a launch attempt
  | 'queue_full' // 2 running + 16 waiting: the overflow is refused fast
  | 'timeout' // the job exceeded its time budget (a CSS bomb or a hang)
  | 'crashed' // the browser died under this job
  | 'aborted' // the caller's signal fired
  | 'closed' // the host was closed
  | 'render_failed' // the page failed (protocol error); the browser is fine

export class RenderError extends Error {
  readonly code: RenderErrorCode
  constructor(code: RenderErrorCode, message?: string) {
    super(message || code)
    this.name = 'RenderError'
    this.code = code
  }
}

/** True for the codes that mean "there is no renderer right now" (the review is `skipped`, not retried per slide). */
export function isUnavailable(err: unknown): boolean {
  return err instanceof RenderError && (err.code === 'disabled' || err.code === 'renderer_unavailable' || err.code === 'breaker_open' || err.code === 'closed')
}

export interface RenderOptions {
  /** DS template: tokens, assets, and (v2) the DS stylesheet. Same shape the studio frames take. */
  template?: SlideDocTemplate | null
  /** Slide document version; the deck's own (default 1). */
  version?: SlideDocVersion
  /** The deck's language for the chart strings and number formats (default: the server's, pt). */
  locale?: string
  /** Return the PNG too (default true). Check-only callers pass false. */
  png?: boolean
  /** Checker options; `dsFontFamilies` empty switches the font rule off. */
  lint?: Partial<LintOptions>
  /** Cancels the job (queued or running). */
  signal?: AbortSignal
  /** Fit the slide in the same page before the final lint and PNG (design-deck-generation §5.2). Absent or false: the render is exactly what it was. */
  fit?: FitOptions | false
}

export interface RenderMetrics {
  /** Time from the call to getting a page slot (queue wait plus any browser launch). */
  queuedMs: number
  /** Time from the page slot to the result. */
  renderMs: number
  /** Requests the offline context aborted (0 for a self-contained slide). */
  requestsBlocked: number
}

export interface RenderResult {
  /** Chart figures in the slide and how many are still not drawn (T9): an unrendered chart region is not reviewed, so the review skips such a slide. */
  charts?: { figures: number; unrendered: number }
  png?: Buffer
  lint: LintReport
  metrics: RenderMetrics
  /** The fit's outcome (only when `fit` was asked for and could run). The lint and the PNG are of the fitted slide. */
  fit?: FitResult
  /** The fitted `<section>` (the engine stamps stripped), only when the fit changed the slide. */
  html?: string
}

export interface SlideRenderHost {
  /** True when a render can be attempted now: the browser is up or launchable and the breaker is closed. Never throws. */
  available(): Promise<boolean>
  render(html: string, opts?: RenderOptions): Promise<RenderResult>
  /** Closes the browser. Idempotent; later renders fail with `closed`. */
  close(): Promise<void>
}

export type VisualReviewMode = 'off' | 'check' | 'full'

/** DECK_VISUAL_REVIEW: `off` | `check` (lint only) | `full` (lint + vision). Unset or anything else is off in the code; the deployed default `full` comes from app.yaml. */
export function visualReviewMode(env: Record<string, string | undefined> = process.env): VisualReviewMode {
  const v = String(env.DECK_VISUAL_REVIEW || '').trim().toLowerCase()
  return v === 'check' || v === 'full' ? v : 'off'
}

/** A host that is never available: what callers get when the review is off. */
export function disabledHost(): SlideRenderHost {
  return {
    available: async () => false,
    render: async () => {
      throw new RenderError('disabled', 'DECK_VISUAL_REVIEW is off')
    },
    close: async () => {},
  }
}

let shared: SlideRenderHost | null = null
let sharedFor: VisualReviewMode | null = null

/** The process-wide host: Chromium-backed when the mode is check|full, the disabled host when off. */
export async function getSlideRenderHost(env: Record<string, string | undefined> = process.env): Promise<SlideRenderHost> {
  const mode = visualReviewMode(env)
  if (shared && sharedFor === mode) return shared
  await shared?.close()
  if (mode === 'off') shared = disabledHost()
  else shared = (await import('./chromiumHost.ts')).createChromiumHost({ env })
  sharedFor = mode
  return shared
}

/** Closes the process-wide host (shutdown, tests). */
export async function closeSlideRenderHost(): Promise<void> {
  const h = shared
  shared = null
  sharedFor = null
  await h?.close()
}
