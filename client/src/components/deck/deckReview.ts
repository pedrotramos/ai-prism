// Pure helpers of the deck's visual-review UX (design-slides §4.5): the rail chip of each slide, the banner of the lock and the summary of a finished review.
// No DOM here, so node can test it. The events are the server's (server/deckReview.ts SlideReviewState, DeckReviewSummary); this file only reads their shapes.

/** What the server persists in `meta.review` (counts only, never slide text) and streams as `deck_review_summary`. */
export interface ReviewSummaryLike {
  checked: number
  fixed: number
  issues: number
  skipped: number
  remaining: Record<string, number>
  mode: string
  /** the findings left (server/deckReview.ts ReviewFinding): absent on a deck reviewed before they were persisted */
  findings?: Array<{ index: number; rule: string; text: string }>
  /** a bound or a cancel cut the review short (server/deckReview.ts DeckReviewSummary.stop) */
  stop?: 'budget' | 'cancelled'
  /** slides the deterministic fit resized (server/deckReview.ts DeckReviewSummary.fitted) */
  fitted?: number
  /** the vision pass over the checked slides (server/deckReview.ts DeckReviewSummary.vision): counted, never read by the label (a failed call is not a finding in 2.0.0) */
  vision?: { ok: number; issues: number; skipped: number; failed: number }
  /** refusals by reason, zero-filled when a review ran (counts only; not shown) */
  rejected?: Record<string, number>
  /** DS-native items below AA the review left alone (server/deckReview.ts DeckReviewSummary.advisory): shown once, never an alert */
  advisory?: number
}

export type ChipState = 'building' | 'checking' | 'fixing' | 'ok' | 'fixed' | 'alerts' | 'skipped'
export interface SlideChip {
  state: ChipState
  /** alerts: how many findings are left on the slide */
  n?: number
  /** alerts: the leftover findings by rule */
  rules?: Record<string, number>
}
/** The chip of each slide by index, built from the `deck_slide_review` events. */
export type SlideReviews = Record<number, SlideChip>

const sumCounts = (c: Record<string, number> | undefined): number => Object.values(c ?? {}).reduce((a, n) => a + (Number.isFinite(n) && n > 0 ? n : 0), 0)

/** Folds one `deck_slide_review` event into the chips. An unknown state or a bad index leaves them as they are (the same object). */
export function applySlideReview(reviews: SlideReviews | undefined, ev: { index: number; state: string; attempt?: number; counts?: Record<string, number> }): SlideReviews {
  const prev = reviews ?? {}
  if (!Number.isInteger(ev.index) || ev.index < 0) return reviews ?? prev
  let chip: SlideChip
  switch (ev.state) {
    case 'checking':
    case 'fixing':
    case 'skipped':
      chip = { state: ev.state }
      break
    case 'passed':
      chip = { state: 'ok' }
      break
    case 'fixed':
      chip = { state: 'fixed' }
      break
    case 'issues': {
      // a finding the lint does not count (a vision-only one) still leaves the slide with an alert: never "ok"
      const rules: Record<string, number> = {}
      for (const [k, v] of Object.entries(ev.counts ?? {})) if (Number.isFinite(v) && v > 0) rules[k] = v
      chip = { state: 'alerts', n: Math.max(1, sumCounts(rules)), rules }
      break
    }
    default:
      return reviews ?? prev
  }
  return { ...prev, [ev.index]: chip }
}

/** The chip a rail slot shows: its review state, else "building" while its slide is being written, else none. */
export function chipFor(i: number, { slides, live, reviews }: { slides: ArrayLike<unknown>; live: Record<number, string> | undefined; reviews: SlideReviews | undefined }): SlideChip | null {
  const r = reviews?.[i]
  if (r) return r
  return live?.[i] !== undefined && !slides[i] ? { state: 'building' } : null
}

export type SummaryKind = 'passed' | 'fixed' | 'incomplete' | 'skipped'
export interface SummaryView {
  kind: SummaryKind
  checked: number
  fixed: number
  /** alerts left, summed over the rules */
  remaining: number
  skipped: number
  /** the review stopped early for this reason: shown, never silent */
  stop?: 'budget' | 'cancelled'
  /** slides resized to fit: shown as one line, never silent */
  fitted?: number
  /** items inherited from the design system below AA: one line, never an alert and never makes the review incomplete */
  advisory?: number
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
const stopOf = (s: ReviewSummaryLike): { stop?: 'budget' | 'cancelled'; fitted?: number; advisory?: number } => ({
  ...(s.stop === 'budget' || s.stop === 'cancelled' ? { stop: s.stop } : {}),
  ...(count(s.fitted) ? { fitted: count(s.fitted) } : {}),
  ...(count(s.advisory) ? { advisory: count(s.advisory) } : {}),
})

/**
 * What a finished review says to the user. Null = say nothing: no review, `off` (the operator turned the check off, so there is nothing to disclose and a
 * line on every deck would only be noise), or a review of zero slides. A review that checked nothing because it could not run (renderer unavailable) is `skipped`:
 * the deck was delivered unverified and the copy says so. The outcome mirrors the server's `leaseOutcomeOf`: findings left or slides skipped is `incomplete`,
 * which the UI never shows as success.
 */
export function summaryView(s: ReviewSummaryLike | null | undefined): SummaryView | null {
  if (!s || typeof s !== 'object' || s.mode === 'off') return null
  const checked = count(s.checked)
  const skipped = count(s.skipped)
  const fixed = count(s.fixed)
  const remaining = sumCounts(typeof s.remaining === 'object' && s.remaining ? s.remaining : undefined)
  if (checked === 0) return skipped > 0 ? { kind: 'skipped', checked, fixed: 0, remaining: 0, skipped, ...stopOf(s) } : null
  const incomplete = count(s.issues) > 0 || skipped > 0 || remaining > 0
  return { kind: incomplete ? 'incomplete' : fixed > 0 ? 'fixed' : 'passed', checked, fixed, remaining, skipped, ...stopOf(s) }
}

/**
 * The persisted review of a deck as the client holds it. GET /api/decks/:id (and the AI-edit answer) spread the row's meta onto the deck, so it is `deck.review`;
 * a version snapshot keeps the stored `meta.review`. Anything that is not an object is no review.
 */
export function deckReviewOf(deck: { review?: unknown; meta?: { review?: unknown } | null } | null | undefined): ReviewSummaryLike | undefined {
  const r = deck?.review ?? deck?.meta?.review
  return r && typeof r === 'object' ? (r as ReviewSummaryLike) : undefined
}

/** The compact status of a review for a place that has no room for the summary (the chat chip, the studio's collapsed strip): alerts left, slides not checked, or nothing to flag. */
export type ReviewBadge = { kind: 'alerts'; n: number } | { kind: 'unchecked' }
export function reviewBadgeOf(s: ReviewSummaryLike | null | undefined): ReviewBadge | null {
  const v = summaryView(s)
  if (!v) return null
  if (v.kind === 'skipped') return { kind: 'unchecked' }
  if (v.kind !== 'incomplete') return null
  if (v.remaining > 0) return { kind: 'alerts', n: v.remaining }
  return v.skipped > 0 ? { kind: 'unchecked' } : { kind: 'alerts', n: 1 }
}

/** localStorage key of the banner's dismissal: per deck and per version, so a new version (a new review) shows its summary again. */
export const reviewDismissKey = (deckId: string | number | null | undefined, versionNo: number | null | undefined): string => `prism-review-dismissed:${deckId ?? 'x'}:v${versionNo ?? 0}`

/** The leftover rules of a review, most frequent first (then by name, so the order is stable). */
export function alertLines(s: ReviewSummaryLike | null | undefined): Array<{ rule: string; n: number }> {
  const rem = s && typeof s === 'object' && s.remaining && typeof s.remaining === 'object' ? s.remaining : {}
  return Object.entries(rem)
    .map(([rule, n]) => ({ rule, n: count(n) }))
    .filter((l) => l.n > 0)
    .sort((a, b) => b.n - a.n || a.rule.localeCompare(b.rule))
}

export interface FindingLine {
  /** slide number, 1-based */
  n: number
  rule: string
  /** the element's text, plain: the renderer must only ever set it as text */
  text: string
}
export const MAX_FINDING_LINES = 20

/** The leftover findings of a review as lines to show (slide N, rule, snippet). A deck reviewed before they were persisted has none: the caller falls back to the rule counts. */
export function findingLines(s: ReviewSummaryLike | null | undefined): FindingLine[] {
  const list = s && typeof s === 'object' && Array.isArray(s.findings) ? s.findings : []
  const out: FindingLine[] = []
  for (const f of list) {
    if (out.length >= MAX_FINDING_LINES) break
    if (!f || typeof f !== 'object' || !Number.isInteger(f.index) || f.index < 0 || typeof f.rule !== 'string' || !f.rule) continue
    out.push({ n: f.index + 1, rule: f.rule, text: typeof f.text === 'string' ? [...f.text].slice(0, 80).join('') : '' })
  }
  return out
}

export type DeckPhase = 'generating' | 'reviewing' | null
type PhaseId = string | number | null | undefined

/**
 * The lock phase of the deck a turn streams. The server announces it against the deck's own id: null while a deck is being created (it has no row), the persisted id
 * for an update_deck. The announcement comes BEFORE `deck_stream_start`, which is what makes the streaming deck exist, so it is held here and handed over by `start()`.
 * Once the deck streams, only a phase for the same id applies: a phase for another artifact never locks this deck.
 */
export function createDeckPhaseTracker() {
  let key: string | null | undefined // undefined = no phase announced yet
  let phase: DeckPhase = null
  let started = false
  const keyOf = (id: PhaseId): string | null => (id == null ? null : String(id))
  const norm = (p: unknown): DeckPhase => (p === 'generating' || p === 'reviewing' ? p : null)
  return {
    /** A deck `artifact_phase`. Returns true when it applies to the streaming deck (the caller then sets `phase`). */
    onPhase(id: PhaseId, p: unknown): boolean {
      const k = keyOf(id)
      if (!started) {
        key = k // before the stream starts the latest announcement is this turn's deck
        phase = norm(p)
        return false
      }
      if (key === undefined) key = k
      if (k !== key) return false
      phase = norm(p)
      return true
    },
    /** The streaming deck exists now: the phase it starts with. */
    start(): DeckPhase {
      started = true
      return phase
    },
    get phase(): DeckPhase {
      return phase
    },
  }
}

/** The banner of the lock: its copy key and variables, or null when unlocked. "Generating" counts the slides only while the stream knows how many there are. */
export function bannerFor({ phase, received, total }: { phase: 'generating' | 'reviewing' | 'busy' | null; received?: number; total?: number | null }): { key: string; vars: Record<string, number> } | null {
  if (!phase) return null
  if (phase === 'reviewing') return { key: 'deck.review.reviewing', vars: {} }
  if (phase === 'generating' && typeof total === 'number' && Number.isInteger(total) && total > 0 && typeof received === 'number') {
    return { key: 'deck.review.generating', vars: { n: Math.min(received + 1, total), total } }
  }
  return { key: `versions.lock.${phase}`, vars: {} }
}
