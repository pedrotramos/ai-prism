// The visual review of a generated deck (design-slides §4.4, T7). Each slide is rendered by the render host (server/slideRender, offline headless Chromium), checked
// by the generic checker (shared/slideLint), fixed by the deck's own model when the checker finds something, and looked at once by a vision model (mode `full`).
//
// Three rules keep it safe:
//   MONOTONIC   a lint-driven candidate replaces the slide only if its score is strictly lower and it brings no error rule the slide did not have; a
//               vision-driven one if it is not worse (score lower or equal, no new error rule: the lint cannot measure what the vision saw). The loop can
//               never make a slide worse (the original is the floor).
//   CONTENT     a candidate that drops or invents a number, drifts in text (token Jaccard < 0.85), brings a remote image or touches a DS image (id, srcset, the
//               <source> of its <picture>) is refused before it is even rendered: a fix changes layout, never what the slide says.
//   BOUNDED     per slide (2 lint fixes + 1 vision fix), per deck (fix calls, tokens), and a wall-clock tail after the last slide is generated. The bounds are HARD:
//               a model call reserves its tokens (input estimate + a capped output) in ONE synchronous step before it starts, so concurrent slides can never
//               over-admit, the gateway request carries the capped max_tokens, and the tail deadline aborts what is in flight. Every bound has an env knob
//               with a safe default and a ceiling; a spent budget leaves the slide as it is and says so (`issues`, reason budget). The review never blocks
//               a delivery: any failure is a `skipped` slide.
//   PROVENANCE  the model never supplies a review: the summary lives in the turn's in-memory ledger, bound to a digest of the exact slides it reviewed, and the
//               server attaches it to a deck block at commit time only when the block's slides match (attachReviews). No key, nothing to forge or replay.
// Everything model-facing goes through the AI Gateway with the caller's token, ledgered as kind `deck_review`. Telemetry carries counts only, never slide text.
import { GUARD_REASONS, REJECT_REASONS } from './deckReviewReasons.ts'
import { findChartFigures } from '../shared/deckChartPlaceholders.ts'
import { createHash } from 'node:crypto'
import { Parser } from 'htmlparser2'
import { completeWithUsage, modelById, AUX_FAST_MODEL } from './llm.ts'
import { buildDsStyleContract, buildFixMessages, buildVisionMessages, VISION_RULES } from './deckHtmlPolicy.ts'
import type { DsTemplate, FixHint, SlideBrief, VisionFinding } from './deckHtmlPolicy.ts'
import { getSlideRenderHost, isUnavailable, RenderError, visualReviewMode } from './slideRender/host.ts'
import type { SlideRenderHost } from './slideRender/host.ts'
import { startSpan, finishSpan } from './telemetry.ts'
import { logger } from './log.ts'
import { score } from '../shared/slideLint/types.ts'
import { dsBaselineOf } from '../shared/slideLint/index.ts'
import type { LintFinding, LintOptions, LintReport, LintRule } from '../shared/slideLint/types.ts'
import type { SlideDocTemplate, SlideDocVersion } from '../shared/slideDocument.ts'
import type { FitOptions, FitResult } from '../shared/slideFit/index.ts'
import { sanitizeHtmlDeck } from './domains/chat/blocks.ts'

export type ReviewMode = 'off' | 'lint' | 'full'
/** One finding the review left on the deck (the user's own text: it lives in the deck's metadata, never in telemetry or logs). */
export interface ReviewFinding {
  /** slide index (0-based) */
  index: number
  rule: string
  /** the element's visible text: plain, one line, at most 80 characters; '' when the finding has no element text */
  text: string
}
export const MAX_REVIEW_FINDINGS = 20
const MAX_FINDING_TEXT = 80

/** Plain text of an element snippet: tags and URLs dropped, whitespace collapsed, at most 80 characters (by code point). */
export function plainSnippet(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const t = raw
    .replace(/<[^>]*>?/g, ' ')
    .replace(/\b(?:https?|ftp|data|javascript):\S*/gi, ' ')
    .replace(/[<>\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return [...t].slice(0, MAX_FINDING_TEXT).join('').trim()
}

/** A findings list as the deck may carry it: well-formed entries only, cleaned, at most 20. Whatever it is given. */
export function cleanFindings(list: unknown): ReviewFinding[] {
  if (!Array.isArray(list)) return []
  const out: ReviewFinding[] = []
  for (const f of list) {
    if (out.length >= MAX_REVIEW_FINDINGS) break
    if (!f || typeof f !== 'object') continue
    const { index, rule, text } = f as Record<string, unknown>
    if (!Number.isInteger(index) || (index as number) < 0 || typeof rule !== 'string' || !/^[a-z_]{1,40}$/.test(rule)) continue
    out.push({ index: index as number, rule, text: plainSnippet(text) })
  }
  return out
}

export { GUARD_REASONS, REJECT_REASONS }
export type RejectReason = (typeof REJECT_REASONS)[number]

/**
 * Refusal counts as they may leave the server: only the keys of REJECT_REASONS (an allowlist, never the input's own keys, so `constructor`, `__proto__` and
 * any text are never read as a key) with positive integer counts. Absent when there is none.
 */
export function cleanRejected(r: unknown): Partial<Record<RejectReason, number>> | undefined {
  if (!r || typeof r !== 'object') return undefined
  const counts = r instanceof Map ? r : new Map(Object.entries(r))
  const out: Partial<Record<RejectReason, number>> = {}
  let any = false
  for (const reason of REJECT_REASONS) {
    const n = counts.get(reason)
    if (typeof n === 'number' && Number.isInteger(n) && n > 0) {
      out[reason] = n
      any = true
    }
  }
  return any ? out : undefined
}

/**
 * `cleanRejected`'s zero-filled twin (S7b): EVERY reason of REJECT_REASONS, zeros included, so a review that ran and refused nothing says "0" and not nothing.
 * Same allowlist (never the input's own keys). Used for the summary only; the per-slide events stay positive-only.
 */
export function rejectedCounts(r: unknown): Record<RejectReason, number> {
  const counts = r instanceof Map ? r : r && typeof r === 'object' ? new Map(Object.entries(r)) : new Map<string, unknown>()
  const out = {} as Record<RejectReason, number>
  for (const reason of REJECT_REASONS) {
    const n = counts.get(reason)
    out[reason] = typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 0
  }
  return out
}

/** What the vision pass did over a deck's checked slides (counts only). `failed` (the call or its reply broke) is never counted as `ok`. */
export interface VisionCounts {
  ok: number
  issues: number
  skipped: number
  failed: number
}
const VISION_VERDICTS = ['ok', 'issues', 'skipped', 'failed'] as const
export type VisionVerdict = (typeof VISION_VERDICTS)[number]
/** Why a vision call was `failed`: a fixed vocabulary, never a message (a provider's text can echo the slide or the prompt). `other`: none of the four was recognised. */
export const VISION_FAIL_REASONS = ['timeout', 'http_status', 'parse', 'truncated', 'other'] as const
export type VisionFailReason = (typeof VISION_FAIL_REASONS)[number]
export type VisionReasonCounts = Record<VisionFailReason, number>
const isVisionReason = (v: unknown): v is VisionFailReason => (VISION_FAIL_REASONS as readonly unknown[]).includes(v)
/** The reason counts as they may leave the server: every known key, a non-negative integer (zero-filled), nothing else. Absent when the input is not an object. */
export function cleanVisionReasons(v: unknown): VisionReasonCounts | undefined {
  if (!v || typeof v !== 'object') return undefined
  const o = v as Record<string, unknown>
  const out = {} as VisionReasonCounts
  for (const k of VISION_FAIL_REASONS) out[k] = typeof o[k] === 'number' && Number.isInteger(o[k]) && (o[k] as number) > 0 ? (o[k] as number) : 0
  return out
}
/** A vision-counts object as it may leave the server: the four known keys, non-negative integers. Absent when the input is not an object. */
export function cleanVision(v: unknown): VisionCounts | undefined {
  if (!v || typeof v !== 'object') return undefined
  const o = v as Record<string, unknown>
  const n = (k: string): number => (typeof o[k] === 'number' && Number.isInteger(o[k]) && (o[k] as number) > 0 ? (o[k] as number) : 0)
  return { ok: n('ok'), issues: n('issues'), skipped: n('skipped'), failed: n('failed') }
}

/** The summary as it may be stored or attached: a copy whose findings are cleaned and capped (the one place the cap lives). */
export function sealReview(s: DeckReviewSummary): DeckReviewSummary {
  const { findings, ...rest } = s
  const clean = cleanFindings(findings)
  const { rejected: _rejected, vision: _vision, visionReasons: _vr, visionRecovered: _vrec, advisory: _advisory, ...base } = rest
  // present (even all zeros) means a review ran; absent stays absent
  const rejected = s.rejected && typeof s.rejected === 'object' ? rejectedCounts(s.rejected) : undefined
  const vision = cleanVision(s.vision)
  const visionReasons = vision ? cleanVisionReasons(s.visionReasons) : undefined
  const visionRecovered = vision && Number.isInteger(s.visionRecovered) && (s.visionRecovered as number) > 0 ? (s.visionRecovered as number) : 0
  const advisory = Number.isInteger(s.advisory) && (s.advisory as number) > 0 ? (s.advisory as number) : 0
  return { ...base, remaining: { ...s.remaining }, ...(rejected ? { rejected } : {}), ...(vision ? { vision } : {}), ...(visionReasons ? { visionReasons } : {}), ...(visionRecovered ? { visionRecovered } : {}), ...(advisory ? { advisory } : {}), ...(clean.length ? { findings: clean } : {}) }
}

/** What a review leaves behind: counts, plus the leftover findings (the user's own text, kept only in the deck's `meta.review`). */
export interface DeckReviewSummary {
  checked: number
  fixed: number
  issues: number
  skipped: number
  remaining: Record<string, number>
  mode: ReviewMode
  /** the findings left, by slide order, at most 20 */
  findings?: ReviewFinding[]
  /** a bound or the user ended work the deck still wanted: the deck was delivered with less review than it asked for (shown in the Studio) */
  stop?: 'budget' | 'cancelled'
  /** slides the deterministic fit resized (absent: none, or the fit was off) */
  fitted?: number
  /** fix candidates the review threw away, by reason, over the deck (counts only). A review that ran zero-fills every reason; absent: no review ran (S7b) */
  rejected?: Partial<Record<RejectReason, number>>
  /** the vision pass over the checked slides: ok / issues / skipped / failed (counts only; absent: no review ran). A `failed` call is not a pass and, in 2.0.0, not an incomplete review (S11) */
  vision?: VisionCounts
  /** the `failed` vision slides by reason (counts only; zero-filled when the vision counts are present). Tier 2b: 132 of 576 slides failed with the cause unseen */
  visionReasons?: VisionReasonCounts
  /** slides whose vision reply was cut short and still gave a verdict from the complete issues it held (absent: none) */
  visionRecovered?: number
  /**
   * DS-native findings (`detail.advisory === 'ds_native'`, design-deck-generation §14.2 D-T1) over the deck: the brand's own below-AA items. They are counted and
   * shown, never fixed, never `remaining`, and never make the review incomplete. Absent: none (or DECK_REVIEW_DS_ADVISORY=0).
   */
  advisory?: number
}

type Usage = Record<string, number>
export type VisionRule = (typeof VISION_RULES)[number]
export type SlideReviewState = 'checking' | 'fixing' | 'passed' | 'fixed' | 'issues' | 'skipped'
export type SkipReason = 'renderer_unavailable' | 'render_failed' | 'budget' | 'cancelled' | 'mode_off' | 'chart_unrendered'
export interface SlideReview {
  index: number
  outcome: 'passed' | 'fixed' | 'issues' | 'skipped'
  before: Partial<Record<LintRule, number>>
  after: Partial<Record<LintRule, number>>
  /** `skipped`: no vision call was made (lint mode, budget, cancel); `failed`: the call threw or its reply was not the JSON asked for. Never `ok` unless the model said so */
  vision: VisionVerdict
  /** why the vision call failed (set only with `vision: 'failed'`) */
  visionReason?: VisionFailReason
  /** the vision verdict came from a reply that was cut short (the complete issues it held) */
  visionRecovered?: boolean
  /** axe-incomplete contrast nodes of the slide's final render (the lint counts them and nothing else; the vision pass looks at the slide), absent: not rendered */
  contrastIncomplete?: number
  fixCalls: number
  renderMs: number
  reason?: SkipReason
  /** vision rules a `high` issue of which is still open (counts only) */
  visionRules?: string[]
  /** what is still open on the slide, with the element text of the lint ones (goes to the deck's metadata only); `path` (lint ones) is only used to group, never stored */
  findings?: Array<{ rule: string; text: string; path?: string }>
  /** fix candidates the loop threw away, by reason (counts only) */
  rejected?: Partial<Record<RejectReason, number>>
  /** DS-native findings left on the slide (advisory: no fix call, not in `after`, not an issue; absent: none) */
  advisory?: number
  /** what the deterministic fit did to the slide the review hands on (absent: the fit was off, or the slide was not rendered) */
  fit?: { scale: number; outcome: FitResult['outcome'] }
  /** measurements the fit took on this slide, over every render of it (telemetry) */
  fitSteps?: number
}
/** Why a fix candidate was not used: a content-guard reason, or one of the loop's own refusals. */

// ---------------------------------------------------------------- budget

export interface ReviewLimits {
  /** lint-driven fix calls per slide */
  maxLintFixes: number
  /** vision-driven fix calls per slide */
  maxVisionFixes: number
  /** fix calls (lint and vision) per deck */
  deckFixCalls: number
  /** wall time the review may run past the last generated slide */
  tailMs: number
  /** prompt + completion tokens the review's model calls may spend per deck */
  deckTokens: number
}
export const DEFAULT_LIMITS: ReviewLimits = { maxLintFixes: 2, maxVisionFixes: 1, deckFixCalls: 24, tailMs: 90_000, deckTokens: 400_000 }
// the ceilings: an env typo cannot lift a bound without limit
const CEILINGS: ReviewLimits = { maxLintFixes: 4, maxVisionFixes: 2, deckFixCalls: 100, tailMs: 600_000, deckTokens: 5_000_000 }
const ENV_KEYS: Record<keyof ReviewLimits, string> = {
  maxLintFixes: 'DECK_REVIEW_LINT_FIXES',
  maxVisionFixes: 'DECK_REVIEW_VISION_FIXES',
  deckFixCalls: 'DECK_REVIEW_FIX_CALLS',
  tailMs: 'DECK_REVIEW_TAIL_MS',
  deckTokens: 'DECK_REVIEW_MAX_TOKENS',
}

/** The limits of this process: the defaults, overridden by DECK_REVIEW_* (positive integers only, clamped to a ceiling). */
export function budgetFromEnv(env: Record<string, string | undefined> = process.env): ReviewLimits {
  const out = { ...DEFAULT_LIMITS }
  for (const k of Object.keys(ENV_KEYS) as Array<keyof ReviewLimits>) {
    const raw = env[ENV_KEYS[k]]
    if (raw == null || !/^\d+$/.test(raw.trim())) continue
    const n = Number(raw.trim())
    if (n > 0) out[k] = Math.min(n, CEILINGS[k])
  }
  return out
}

/** What a model call asks the budget for: the input it will send (estimated) and the output it would like, with the least output that is still useful. */
export interface ReserveRequest {
  kind: 'fix' | 'vision'
  inputTokens: number
  minOutput: number
  maxOutput: number
}
/** A granted reservation: `maxTokens` is the output cap the gateway request must carry. */
export interface Reservation {
  kind: 'fix' | 'vision'
  /** the output cap granted: the request's max_tokens */
  maxTokens: number
  /** input estimate + the output cap: what is held until the call settles */
  reserved: number
}

export interface BudgetTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

// THE TOKEN CEILING, AND WHAT IT CAN AND CANNOT PROMISE (decision D131). The provider counts the input, so no client can make a total absolute. The contract:
//   - the real usage is ALWAYS recorded when it is present (settle never clamps it to the reservation or the cap: the budget and the ledger never under-report);
//   - usage that is missing or partial (either side absent) charges the WHOLE reservation (fail closed);
//   - a call is admitted only while spent + reserved is under the cap, and only if its estimated input + the least useful output still fit in what is left, so once the
//     cap is reached nothing more is admitted;
//   - the output is bounded exactly (the request carries max_tokens = the granted cap), the input by a conservative estimate (chars / 3, +25%: INPUT_ESTIMATE_MARGIN).
// So the only way past the cap is an input estimate that was too low: the overshoot is that call's own estimate error (actual input - estimated input), per call in
// flight at that moment, and after it no further call is admitted.
export interface BudgetState {
  limits: ReviewLimits
  /** fix calls admitted so far, deck-wide */
  fixCalls: number
  /** tokens charged so far (settled calls), deck-wide */
  tokens: number
  /** tokens held by calls in flight */
  reserved: number
  /** aborts when the tail deadline passes: every call in flight is given this signal */
  signal: AbortSignal
  startTail(): void
  tailExpired(): boolean
  /** a model call may still be admitted at all */
  canCall(): boolean
  /** a fix call may still be admitted */
  canFix(): boolean
  /**
   * Admits a model call or refuses it, in ONE synchronous step (no await between the check and the hold), so concurrent slides can never over-admit: the
   * input estimate and an output cap are held against the deck's token cap, and a fix call counts against the deck's fix-call cap. null = refused.
   */
  reserve(req: ReserveRequest): Reservation | null
  /** Ends a reservation: charges the call's real usage, or the WHOLE reservation when no usable usage came back (fail closed). */
  settle(r: Reservation, usage: Usage | null | undefined): void
  /** Charges usage directly. Usage that cannot be read closes the budget (an unmetered call must not authorize more). */
  spend(usage: Usage | null | undefined): void
}

// Whole usage only: BOTH sides (prompt and completion, in either naming) must be present as numbers. A reply with one side, none, or garbage is partial, and a partial
// reading is never trusted to be smaller than what was reserved: settle() then charges the whole reservation (fail closed).
const usageTotal = (u: Usage | null | undefined): number | null => {
  if (!u) return null
  const p = u.prompt_tokens ?? u.input_tokens
  const c = u.completion_tokens ?? u.output_tokens
  if (typeof p !== 'number' || typeof c !== 'number' || !Number.isFinite(p) || !Number.isFinite(c) || p < 0 || c < 0) return null
  return p + c
}

const realTimers: BudgetTimers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }

export function createBudget(limits: ReviewLimits = DEFAULT_LIMITS, now: () => number = Date.now, timers: BudgetTimers = realTimers): BudgetState {
  let tailAt: number | null = null
  let expired = false
  let closed = false
  const stop = new AbortController()
  const expire = () => {
    expired = true
    stop.abort()
  }
  const s: BudgetState = {
    limits,
    fixCalls: 0,
    tokens: 0,
    reserved: 0,
    signal: stop.signal,
    startTail() {
      if (tailAt != null) return
      tailAt = now()
      const handle = timers.setTimeout(expire, limits.tailMs)
      ;(handle as { unref?: () => void } | null)?.unref?.() // a pending review must never keep the process alive
    },
    tailExpired: () => expired || (tailAt != null && now() - tailAt > limits.tailMs),
    canCall: () => !closed && !s.tailExpired() && s.tokens + s.reserved < limits.deckTokens,
    canFix: () => s.canCall() && s.fixCalls < limits.deckFixCalls,
    reserve(req) {
      if (!s.canCall()) return null
      if (req.kind === 'fix' && s.fixCalls >= limits.deckFixCalls) return null
      const available = limits.deckTokens - s.tokens - s.reserved
      if (req.inputTokens + req.minOutput > available) return null
      const maxTokens = Math.max(1, Math.min(req.maxOutput, available - req.inputTokens))
      if (req.kind === 'fix') s.fixCalls++
      const reserved = req.inputTokens + maxTokens
      s.reserved += reserved
      return { kind: req.kind, maxTokens, reserved }
    },
    settle(r, usage) {
      s.reserved = Math.max(0, s.reserved - r.reserved)
      s.tokens += usageTotal(usage) ?? r.reserved
    },
    spend(usage) {
      const n = usageTotal(usage)
      if (n == null) closed = true
      else s.tokens += n
    },
  }
  return s
}

// ---------------------------------------------------------------- acceptance and guards

const errorRules = (r: Pick<LintReport, 'findings'>): Set<string> => new Set(r.findings.filter((f) => f.severity === 'error').map((f) => f.rule))

/** Monotonic acceptance: strictly lower score AND no error rule the current report did not already have. */
export function acceptCandidate(current: Pick<LintReport, 'findings'>, candidate: Pick<LintReport, 'findings'>): boolean {
  if (!(score(candidate) < score(current))) return false
  const had = errorRules(current)
  for (const r of errorRules(candidate)) if (!had.has(r)) return false
  return true
}

/**
 * Acceptance of a candidate that came from a VISION fix (design-slides §4.4: the post-vision render is kept when it is "not worse"). The lint cannot measure what
 * the vision saw (a light logo on a light background scores the same before and after), so an equal lint score is kept, as long as it is not worse: a lower or equal
 * score and no error rule the current slide did not have. The content guards ran before the candidate was rendered. Lint rounds keep the strict rule (acceptCandidate).
 */
export function acceptVisionCandidate(current: Pick<LintReport, 'findings'>, candidate: Pick<LintReport, 'findings'>): boolean {
  if (score(candidate) > score(current)) return false
  const had = errorRules(current)
  for (const r of errorRules(candidate)) if (!had.has(r)) return false
  return true
}

interface Facts {
  hasSection: boolean
  text: string
  /** the DS images, as identities: id, src, srcset, and the <source>s of the <picture> around them */
  assets: Set<string>
  /** every non-data URL the slide would fetch (src, srcset, poster, CSS url()), by value */
  remote: Set<string>
  /** every script, handler and javascript: URL, by value */
  unsafe: Set<string>
  /** one signature per `prism-chart` figure (type and all of its data; size and format are not data) */
  figures: string[]
}
const SRC_DESCRIPTOR = /^\d+(?:\.\d+)?[wx]$/i
const isData = (u: string): boolean => /^data:/i.test(u.trim())
const UNSAFE_TAGS = new Set(['script', 'iframe', 'frame', 'object', 'embed', 'base'])
const FETCH_ATTRS = new Set(['src', 'poster', 'data', 'srcset', 'imagesrcset'])
const URL_ATTRS = new Set(['href', 'src', 'xlink:href', 'action', 'formaction', 'poster', 'data'])

/** The URLs of a srcset value (descriptors dropped). */
const srcsetUrls = (v: string): string[] =>
  v
    .split(/,(?=\s)|,$/)
    .flatMap((part) => part.trim().split(/\s+/).filter((t) => t && !SRC_DESCRIPTOR.test(t)))
    .filter(Boolean)
/** The non-data URLs a piece of CSS fetches (url(), @import). */
function cssUrls(css: string): string[] {
  const out: string[] = []
  for (const m of css.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gis)) out.push(m[2]!.trim())
  for (const m of css.matchAll(/@import\s+(?:url\(\s*)?(['"])(.*?)\1/gis)) out.push(m[2]!.trim())
  return out
}
const attrKey = (a: Record<string, string>): string =>
  Object.keys(a)
    .sort()
    .map((k) => `${k}=${a[k]}`)
    .join('&')

/** More nodes than this in a spec's data: not canonicalized, compared as bytes (a real spec is far below it). */
const MAX_CANONICAL_NODES = 50_000
/** A value as canonical JSON: object keys sorted at EVERY depth, so the same data in another key order is the same data. Null when it has too many nodes. */
function canonical(v: unknown): string | null {
  let nodes = 0
  const walk = (x: unknown): string => {
    if (++nodes > MAX_CANONICAL_NODES) throw new RangeError('too many nodes')
    if (!x || typeof x !== 'object') return JSON.stringify(x) ?? 'null'
    if (Array.isArray(x)) return `[${x.map(walk).join(',')}]`
    const o = x as Record<string, unknown>
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${walk(o[k])}`).join(',')}}`
  }
  try {
    return walk(v)
  } catch {
    return null // too many nodes, or nested deeper than the stack
  }
}
/**
 * What a figure says, for the guard: its type and ALL of its `data` (numbers, category labels whether text or numeric, series names, geo codes). A review fix
 * only reflows layout; it never changes what a chart says. Size (`data-h/w/size`) and `format` (title, number format, colours) are not part of it.
 * A spec that is not JSON, or too large to canonicalize, is its own bytes (never a key-order-sensitive form).
 */
function figureSignature(attr: string): string {
  try {
    const s = JSON.parse(attr) as { type?: unknown; data?: unknown } | null
    const data = s && typeof s === 'object' ? canonical(s.data) : null
    if (data !== null) return `${typeof s!.type === 'string' ? s!.type : ''}|${data}`
  } catch {
    /* kept verbatim below */
  }
  return `raw:${attr.trim()}`
}

function factsOf(html: string): Facts {
  const f: Facts = { hasSection: false, text: '', assets: new Set(), remote: new Set(), unsafe: new Set(), figures: [] }
  const words: string[] = []
  // a <source> counts for the DS image only if a DS image sits in the same <picture>
  const pictures: Array<{ sources: string[]; ds: boolean }> = []
  const raw: Array<{ tag: string; attrs: string; body: string }> = [] // script / style elements being read
  const addRemote = (u: string) => {
    const v = u.trim()
    if (v && !isData(v) && !v.startsWith('#')) f.remote.add(v)
  }
  const parser = new Parser(
    {
      onopentag(name, a) {
        if (name === 'section') f.hasSection = true
        if (name === 'style' || name === 'script') raw.push({ tag: name, attrs: attrKey(a), body: '' })
        if (UNSAFE_TAGS.has(name) && name !== 'script') f.unsafe.add(`tag:${name}|${attrKey(a)}`)
        for (const k of Object.keys(a)) {
          if (/^on/i.test(k)) f.unsafe.add(`on:${name}@${k}=${a[k]}`)
          if (URL_ATTRS.has(k) && a[k]!.replace(/[\s\u0000-\u001f]/g, '').toLowerCase().startsWith('javascript:')) f.unsafe.add(`js:${name}@${k}=${a[k]}`)
        }
        for (const k of Object.keys(a)) if (FETCH_ATTRS.has(k) && (name === 'img' || name === 'source' || name === 'video' || name === 'audio' || name === 'image' || name === 'input' || name === 'embed' || name === 'iframe' || name === 'object' || name === 'track')) {
          if (k === 'srcset' || k === 'imagesrcset') srcsetUrls(a[k]!).forEach(addRemote)
          else addRemote(a[k]!)
        }
        if (name === 'link' && a.href) addRemote(a.href)
        if (a.style) cssUrls(a.style).forEach(addRemote)
        if (name === 'picture') pictures.push({ sources: [], ds: false })
        if (name === 'img' && (a['data-ds-asset-id'] !== undefined || a['data-ds-logo'] !== undefined)) {
          const id = a['data-ds-asset-id'] !== undefined ? `id:${String(a['data-ds-asset-id']).trim()}` : 'logo'
          f.assets.add(id)
          f.assets.add(`src:${id}=${(a.src ?? '').trim()}`)
          if (a.srcset) f.assets.add(`srcset:${a.srcset.trim()}`)
          const pic = pictures.at(-1)
          if (pic) pic.ds = true
        }
        if (name === 'source') pictures.at(-1)?.sources.push((a.srcset ?? a.src ?? '').trim())
      },
      onclosetag(name) {
        if (name === 'style' || name === 'script') {
          const r = raw.pop()
          if (r?.tag === 'style') cssUrls(r.body).forEach(addRemote)
          else if (r) f.unsafe.add(`script:${r.attrs}|${r.body}`)
        }
        if (name === 'picture') {
          const pic = pictures.pop()
          if (pic?.ds) for (const src of pic.sources) f.assets.add(`source:${src}`)
        }
      },
      ontext(t) {
        const open = raw.at(-1)
        if (open) open.body += t
        else words.push(t)
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true },
  )
  parser.write(html)
  parser.end()
  // the figures are the ones the renderer draws (same finder, same tags), so a placeholder on a tag it ignores is no figure
  for (const fg of findChartFigures(html)) f.figures.push(figureSignature(fg.spec ?? ''))
  f.text = words.join(' ')
  return f
}

/** Figures are compared as a multiset of signatures: fewer than before = dropped; the same count with other signatures, or more, = changed. */
function figuresChange(before: string[], after: string[]): 'figure_dropped' | 'figure_changed' | null {
  if (after.length < before.length) return 'figure_dropped'
  const left = new Map<string, number>()
  for (const s of before) left.set(s, (left.get(s) ?? 0) + 1)
  for (const s of after) {
    const n = left.get(s) ?? 0
    if (!n) return 'figure_changed'
    left.set(s, n - 1)
  }
  return after.length > before.length ? 'figure_changed' : null
}

/** The numbers of a text, as a multiset, each with its sign (a typographic minus is a minus). A sign counts only when it starts the number's own word. */
function numbersOf(text: string): Map<string, number> {
  const out = new Map<string, number>()
  for (const m of text.matchAll(/[-+\u2212]?\d+(?:[.,]\d+)*/g)) {
    let n = m[0]
    const sign = /^[-+\u2212]/.test(n)
    if (sign && m.index! > 0 && !/[\s(\[{:;,/]/.test(text[m.index! - 1]!)) n = n.slice(1) // "2024-2025": the hyphen is not a sign
    n = n.replace(/^\u2212/, '-')
    out.set(n, (out.get(n) ?? 0) + 1)
  }
  return out
}
const wordsOf = (text: string): Set<string> => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1
  let inter = 0
  for (const w of a) if (b.has(w)) inter++
  return inter / (a.size + b.size - inter)
}
export const MIN_TEXT_SIMILARITY = 0.85

export type GuardReason = (typeof GUARD_REASONS)[number]
export type GuardResult = { ok: true } | { ok: false; reason: GuardReason }

const notIn = (a: Set<string>, b: Set<string>): boolean => [...a].some((x) => !b.has(x))

/**
 * Whether `after` says what `before` said and brings nothing from outside. Everything is compared by IDENTITY, never by count:
 *   numbers   multisets with the sign: none dropped, none gained (a number of the brief may return only as many times as the brief has it)
 *   text      token Jaccard >= 0.85
 *   remote    every URL the slide fetches already was in `before` (a swapped URL is a new resource)
 *   unsafe    every script, handler and javascript: URL already was in `before`, byte for byte
 *   DS images ids, src, srcset and the picture's <source>s are identical
 *   figures   every `prism-chart` the renderer draws keeps its type and its data, labels and series names included (a resize by data-h / data-w / data-size, format and colours are allowed); none dropped, none new
 */
export function checkContent({ before, after, briefText }: { before: string; after: string; briefText: string }): GuardResult {
  const a = factsOf(before)
  const b = factsOf(after)
  if (!b.hasSection) return { ok: false, reason: 'no_section' }
  if (notIn(b.unsafe, a.unsafe)) return { ok: false, reason: 'unsafe' }
  if (notIn(b.remote, a.remote)) return { ok: false, reason: 'remote_image' }
  if (notIn(b.assets, a.assets)) return { ok: false, reason: 'asset_invented' }
  if (notIn(a.assets, b.assets)) return { ok: false, reason: 'asset_dropped' }
  const figure = figuresChange(a.figures, b.figures)
  if (figure) return { ok: false, reason: figure }
  const was = numbersOf(a.text)
  const now = numbersOf(b.text)
  const fromBrief = numbersOf(briefText)
  for (const [n, c] of was) if ((now.get(n) ?? 0) < c) return { ok: false, reason: 'numbers_dropped' }
  for (const [n, c] of now) if (c > Math.max(was.get(n) ?? 0, fromBrief.get(n) ?? 0)) return { ok: false, reason: 'numbers_invented' }
  if (jaccard(wordsOf(a.text), wordsOf(b.text)) < MIN_TEXT_SIMILARITY) return { ok: false, reason: 'text_drift' }
  return { ok: true }
}

// ---------------------------------------------------------------- the vision reply

const VISION_RULE_SET = new Set<string>(VISION_RULES)
function visionFindingOf(it: unknown): VisionFinding | null {
  const r = it as Record<string, unknown> | null
  if (!r || typeof r.rule !== 'string' || !VISION_RULE_SET.has(r.rule)) return null
  const f: VisionFinding = { rule: r.rule, severity: r.severity === 'high' ? 'high' : 'low' }
  if (typeof r.where === 'string') f.where = r.where.slice(0, 200)
  if (typeof r.description === 'string') f.description = r.description.slice(0, 300)
  return f
}

/** The complete `{...}` objects of the `"issues"` array of a reply that was cut short, in order (one linear pass; string- and escape-aware). Null: no array, or no complete object. */
function recoverIssueObjects(s: string): unknown[] | null {
  const m = /"issues"\s*:\s*\[/.exec(s)
  if (!m) return null
  const out: unknown[] = []
  let i = m.index + m[0].length
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i]!)) i++
    if (s[i] !== '{') break
    const start = i
    let depth = 0
    let inStr = false
    let end = -1
    for (; i < s.length; i++) {
      const c = s[i]!
      if (inStr) {
        if (c === '\\') i++
        else if (c === '"') inStr = false
      } else if (c === '"') inStr = true
      else if (c === '{') depth++
      else if (c === '}' && --depth === 0) {
        end = i
        break
      }
    }
    if (end < 0) break // cut inside this object: it is dropped
    try {
      out.push(JSON.parse(s.slice(start, end + 1)))
    } catch {
      /* a malformed object is skipped */
    }
    i = end + 1
  }
  return out.length ? out : null
}

/**
 * The issues of a vision reply, or null when it is not the JSON the prompt asked for AND nothing can be recovered from it. A reply cut short (the output cap) keeps the
 * complete issue objects it holds (`recovered: true`); one with none is null, so the slide stays `failed` rather than being passed on a guess.
 */
export function parseVisionReply(text: string): { issues: VisionFinding[]; recovered: boolean } | null {
  let s = String(text ?? '').trim()
  const fenced = /^```[a-z]*\s*([\s\S]*?)\s*```$/i.exec(s)
  if (fenced) s = fenced[1]!.trim()
  let list: unknown[] | null = null
  let recovered = false
  try {
    const j = JSON.parse(s) as { issues?: unknown } | null
    if (Array.isArray(j?.issues)) list = j!.issues
  } catch {
    list = recoverIssueObjects(s)
    recovered = list !== null
  }
  if (!list) return null
  const issues: VisionFinding[] = []
  for (const it of list.slice(0, 12)) {
    const f = visionFindingOf(it)
    if (f) issues.push(f)
  }
  if (recovered && !issues.length) return null // a cut reply with nothing usable in it: nothing was recovered
  return { issues, recovered }
}
/** True when the reply has the `"issues": [` shape but is not valid JSON: it was cut short (the output cap, or the provider stopping early). Prose is not. */
export function isCutIssuesReply(text: string): boolean {
  let s = String(text ?? '').trim()
  const fenced = /^```[a-z]*\s*([\s\S]*?)\s*```$/i.exec(s)
  if (fenced) s = fenced[1]!.trim()
  if (!/"issues"\s*:\s*\[/.test(s)) return false
  try {
    JSON.parse(s)
    return false
  } catch {
    return true
  }
}
/** The issues of a vision reply, or null when there is none to read (the vision pass is then `failed`). */
export function parseVisionIssues(text: string): VisionFinding[] | null {
  return parseVisionReply(text)?.issues ?? null
}

/** `maxTokens` is the output cap the budget granted: the gateway request must carry it. */
/** `hint` is only given when the fit is on: the round, whether the last candidate was refused, and the measured target. */
export type FixFn = (html: string, findings: Array<LintFinding | VisionFinding>, signal: AbortSignal, maxTokens: number, hint?: FixHint) => Promise<{ html: string; usage?: Usage | null } | null>
/** A vision call's result: the issues (`recovered`: from a reply cut short), or why it failed (`failed`), or null (unknown: counted as `other`). */
export type VisionResult = { issues: VisionFinding[]; usage?: Usage | null; recovered?: boolean } | { failed: VisionFailReason; usage?: Usage | null } | null
export type VisionFn = (png: Buffer, signal: AbortSignal, maxTokens: number) => Promise<VisionResult>
export interface ReviewDeps {
  host: SlideRenderHost
  fix: FixFn
  vision: VisionFn | null
  budget: BudgetState
  signal: AbortSignal
  mode: 'lint' | 'full'
  emit: (state: SlideReviewState, extra?: Record<string, unknown>) => void
  template?: SlideDocTemplate | null
  docVersion?: SlideDocVersion
  locale?: string
  /** input tokens of a fix request for this slide and these findings (the real messages' size); a default estimate when absent */
  estimateFixTokens?: (html: string, findings: Array<LintFinding | VisionFinding>, hint?: FixHint) => number
  /** the deterministic fit, run by the render host on every render (FIT0 and after every candidate); absent = no fit, the loop as it was */
  fit?: FitOptions
  /** Checker options for every render (the DS baseline, D-T1). */
  lint?: Partial<LintOptions>
  /** DS-native findings are advisory (D-T1): split off the report before the loop reads it. Absent/false: every finding blocks, as before. */
  advisory?: boolean
}

// What the budget is asked for. The input of a fix is its prompt (the DS contract is the big part), estimated at 3 chars a token, on the safe side; the output is the
// whole <section> again, so it scales with the slide, with a floor and the generator's own ceiling. A vision call is one image and a short JSON.
const FIX_PROMPT_OVERHEAD_CHARS = 3_000
const FIX_OUTPUT_CEILING = 16_384
const VISION_INPUT_TOKENS = 2_500 // one image (~1.2k) + the prompt (~0.8k), with the margin
const VISION_OUTPUT_MIN = 200
const VISION_OUTPUT_MAX = 1500 // Tier 2b: at 600 a third of the replies were cut mid-JSON
/** The margin every input estimate carries on top of chars / 3 (see the token contract at BudgetState). */
export const INPUT_ESTIMATE_MARGIN = 1.25
export const withInputMargin = (rawTokens: number): number => Math.ceil(rawTokens * INPUT_ESTIMATE_MARGIN)
export const defaultFixEstimate = (html: string, findings: unknown[], _hint?: unknown): number => withInputMargin(Math.ceil((FIX_PROMPT_OVERHEAD_CHARS + html.length + JSON.stringify(findings).length) / 3))
/** The least output a fix is useful with (the section whole, plus a margin) and the most it is allowed to ask for. */
export function fixOutputBounds(html: string): { min: number; max: number } {
  const body = Math.ceil(html.length / 3)
  const max = Math.min(FIX_OUTPUT_CEILING, Math.max(1_024, body * 2 + 512))
  return { min: Math.min(max, body + 200), max }
}

export const briefTextOf = (b: Partial<SlideBrief> | null | undefined): string => [b?.kicker, b?.headline, b?.support, b?.content, b?.footnote].filter(Boolean).join('\n')

const countsOf = (r: Pick<LintReport, 'findings'>): Partial<Record<LintRule, number>> => {
  const c: Partial<Record<LintRule, number>> = {}
  for (const f of r.findings) c[f.rule] = (c[f.rule] ?? 0) + 1
  return c
}

/**
 * How much the content must shrink, measured: the worst overflow among the findings (px) as a share of the box it overflows (the content height of that block), at most
 * 90%. A finding with no overflow measure says nothing; none measurable = no target.
 */
export function measuredTargetOf(findings: Array<{ rule: string; box?: { h?: number }; detail?: Record<string, unknown> }>): { px: number; pct: number } | null {
  let best: { px: number; pct: number } | null = null
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  for (const f of findings) {
    if (f.rule !== 'text_overflow' && f.rule !== 'out_of_bounds') continue
    const d = f.detail ?? {}
    const px = Math.ceil(n(d.by) || n(d.scrollH) - n(d.clientH))
    if (!(px > 0)) continue
    const h = n(f.box?.h) > 0 ? n(f.box?.h) : 720
    const pct = Math.min(90, Math.max(1, Math.ceil((100 * px) / h)))
    if (!best || px > best.px) best = { px, pct }
  }
  return best
}

/** DECK_FIT: the fit is on unless the variable says off|0|false|no. The options are the engine's defaults (`{}`); undefined = no fit at all. */
export function fitOptionsOf(env: Record<string, string | undefined> = process.env): FitOptions | undefined {
  const v = String(env.DECK_FIT ?? '').trim().toLowerCase()
  return v === 'off' || v === '0' || v === 'false' || v === 'no' ? undefined : {}
}

/** `<section>…</section>` out of a model reply (fences and chatter dropped), or '' when there is none. */
export function extractSection(raw: unknown): string {
  const s = String(raw ?? '').replace(/```[a-z]*\n?/gi, '').trim()
  const open = s.search(/<section\b/i)
  if (open < 0) return ''
  const body = s.slice(open)
  const close = body.toLowerCase().lastIndexOf('</section>')
  return (close >= 0 ? body.slice(0, close + '</section>'.length) : body).trim()
}

const skipReasonOf = (e: unknown, signal: AbortSignal): SkipReason => {
  if (signal.aborted || (e instanceof RenderError && e.code === 'aborted')) return 'cancelled'
  return isUnavailable(e) ? 'renderer_unavailable' : 'render_failed'
}

/** `promise`, or a rejection the moment `signal` aborts (a call that ignores its signal still cannot outlive its deadline). */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(new RenderError('aborted'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new RenderError('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => (signal.removeEventListener('abort', onAbort), resolve(v)),
      (e) => (signal.removeEventListener('abort', onAbort), reject(e)),
    )
  })
}

// Only names the code knows: an identifier-shaped name can itself be slide text, so the shape is no guard.
const SAFE_ERROR_NAMES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError', 'FetchError', 'RenderError'])
/**
 * What a log line may say of an error: its class name and an HTTP status or code, nothing else. A provider's `message` can echo the prompt, which is the slide's text,
 * so it never reaches a log (the logger redacts patterns, not arbitrary text).
 */
export function errTag(e: unknown): string {
  const o = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>
  const name = typeof o.name === 'string' && SAFE_ERROR_NAMES.has(o.name) ? o.name : 'Error'
  const status = Number.isInteger(o.status) ? ` ${o.status}` : typeof o.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(o.code) ? ` ${o.code}` : ''
  return name + status
}

const isAdvisory = (f: { detail?: unknown }): boolean => (f.detail as { advisory?: unknown } | undefined)?.advisory === 'ds_native'

/**
 * The report the loop works on and the DS-native items it sets aside (D-T1). With `on`, an advisory finding is not in `report`, so no fix call hears it, the acceptance
 * score ignores it and it is never left as an issue; it is only counted. Off: the report is whole, as before.
 */
export function splitAdvisory(report: LintReport, on: boolean): { report: LintReport; advisory: number } {
  if (!on) return { report, advisory: 0 }
  const kept = report.findings.filter((f) => !isAdvisory(f))
  const advisory = report.findings.length - kept.length
  return advisory ? { report: { ...report, findings: kept }, advisory } : { report, advisory: 0 }
}

export async function reviewSlide(input: { html: string; brief: Partial<SlideBrief>; index: number }, deps: ReviewDeps): Promise<{ html: string; review: SlideReview }> {
  const { html: original, brief, index } = input
  const { budget } = deps
  const lim = budget.limits
  // the caller's cancel and the tail deadline both end whatever is in flight; which one it was decides the reason
  const signal = AbortSignal.any([deps.signal, budget.signal])
  const stoppedReason = (): SkipReason => (deps.signal.aborted ? 'cancelled' : 'budget')
  const review: SlideReview = { index, outcome: 'passed', before: {}, after: {}, vision: 'skipped', fixCalls: 0, renderMs: 0 }
  // every terminal path says its vision verdict (known: `skipped`, no pass ran) and the axe-incomplete count only where the lint actually measured one
  const skip = (reason: SkipReason, measuredIncomplete?: number) => {
    review.outcome = 'skipped'
    review.reason = reason
    if (Number.isInteger(measuredIncomplete) && (measuredIncomplete as number) >= 0) review.contrastIncomplete = measuredIncomplete
    deps.emit('skipped', { reason, vision: review.vision, ...(review.contrastIncomplete !== undefined ? { contrastIncomplete: review.contrastIncomplete } : {}), ...(review.rejected ? { rejected: review.rejected } : {}) })
    return { html: original, review }
  }
  if (deps.signal.aborted) return skip('cancelled')
  if (budget.tailExpired()) return skip('budget')
  deps.emit('checking')
  const briefText = briefTextOf(brief)
  const wantPng = deps.mode === 'full'
  type Best = { html: string; report: LintReport; advisory: number; png?: Buffer; fit?: SlideReview['fit'] }
  // the host fits the slide in the page it renders (FIT0 on the first render, and again on every candidate): what comes back is the fitted section and the lint OF it
  const render = async (html: string): Promise<{ r: Awaited<ReturnType<SlideRenderHost['render']>>; best: (cand?: string) => Best }> => {
    const r = await abortable(deps.host.render(html, { png: wantPng, template: deps.template, version: deps.docVersion, locale: deps.locale, signal, ...(deps.lint ? { lint: deps.lint } : {}), ...(deps.fit ? { fit: deps.fit } : {}) }), signal)
    review.renderMs += r.metrics?.renderMs ?? 0
    if (r.fit) review.fitSteps = (review.fitSteps ?? 0) + (r.fit.steps || 0)
    return { r, best: () => ({ html: r.html ?? html, ...splitAdvisory(r.lint, !!deps.advisory), png: r.png, ...(r.fit ? { fit: { scale: r.fit.scale, outcome: r.fit.outcome } } : {}) }) }
  }
  let best: Best
  try {
    const { r, best: first } = await render(original)
    // a chart region the check could not draw is not reviewed: the slide is skipped (so the deck is incomplete), never passed
    if (r.charts && r.charts.unrendered > 0) return skip('chart_unrendered', r.lint?.contrastIncomplete)
    best = first()
  } catch (e) {
    return skip(signal.aborted ? stoppedReason() : skipReasonOf(e, signal))
  }
  review.before = countsOf(best.report)
  let blocked = false // a bound (tokens, calls, the tail) stopped work the slide still wanted
  // a refusal is counted by reason and logged once; the reason is all that is said (never the slide or the model's text)
  const reject = (reason: RejectReason) => {
    review.rejected = { ...review.rejected, [reason]: (review.rejected?.[reason] ?? 0) + 1 }
    logger.warn(`deck review: fix candidate refused (${reason})`)
  }

  // One fix call: the budget admits it (or not) in one step, the request carries the granted output cap, the call can be ended by the deadline, and the
  // reservation is settled whatever happens (a call that never answered is charged in full). The candidate is then guarded and rendered; null = nothing usable.
  const tryFix = async (findings: Array<LintFinding | VisionFinding>, attempt: number, hint?: FixHint): Promise<Best | null> => {
    const bounds = fixOutputBounds(best.html)
    const res = budget.reserve({ kind: 'fix', inputTokens: (deps.estimateFixTokens ?? defaultFixEstimate)(best.html, findings, hint), minOutput: bounds.min, maxOutput: bounds.max })
    if (!res) {
      blocked = true
      reject('budget')
      return null
    }
    review.fixCalls++
    deps.emit('fixing', { attempt })
    let out: Awaited<ReturnType<FixFn>> = null
    let usage: Usage | null | undefined = null
    let threw = false
    try {
      out = await abortable(hint ? deps.fix(best.html, findings, signal, res.maxTokens, hint) : deps.fix(best.html, findings, signal, res.maxTokens), signal)
      usage = out?.usage
    } catch (e) {
      if (signal.aborted) blocked = true
      else {
        threw = true
        reject('fix_failed')
        logger.warn(`deck review: the fix call failed (${errTag(e)})`)
      }
    } finally {
      budget.settle(res, usage)
    }
    if (signal.aborted) return null
    if (!out) {
      if (!threw) reject('fix_failed') // a call that answered nothing (a throw was counted above)
      return null
    }
    if (!out.html) {
      reject('empty')
      return null
    }
    const cand = extractSection(out.html)
    if (!cand) {
      reject('no_section')
      return null
    }
    if (cand === best.html) {
      reject('identical')
      return null
    }
    const guard = checkContent({ before: best.html, after: cand, briefText })
    if (!guard.ok) {
      reject(guard.reason)
      return null
    }
    try {
      return (await render(cand)).best()
    } catch {
      reject('render_failed')
      return null
    }
  }

  // lint rounds: the first when there is any finding, the next only while an error remains
  let rounds = 0
  let refused = false
  while (rounds < lim.maxLintFixes && !signal.aborted && !blocked) {
    const errors = best.report.findings.some((f) => f.severity === 'error')
    if (rounds === 0 ? best.report.findings.length === 0 : !errors) break
    rounds++
    // with the fit on, the call carries the round, whether the last candidate was refused and the measured target: its input is never the previous one
    const target = deps.fit ? measuredTargetOf(best.report.findings) : null
    const hint: FixHint | undefined = deps.fit ? { round: rounds, retry: refused, ...(target ? { target } : {}) } : undefined
    const cand = await tryFix(best.report.findings, rounds, hint)
    if (cand && acceptCandidate(best.report, cand.report)) {
      best = cand
      refused = false
    } else {
      refused = true
      if (cand) reject('not_better')
    }
  }

  // design-deck-generation §5.4 (`clean -> vision (1) -> deliver`): the independent vision pass stays in `full` mode even for a FIT0-clean slide, so "0 model calls" means 0 FIX
  // calls in every mode, 0 calls in total in lint mode, and exactly 1 vision call in full mode (with no fix after it when it finds nothing).
  // vision: once, on the best render; a high issue earns one fix, kept when it is not worse (acceptVisionCandidate: the lint cannot see what the vision saw)
  if (deps.mode === 'full' && deps.vision && best.png && !signal.aborted) {
    const vres = budget.reserve({ kind: 'vision', inputTokens: VISION_INPUT_TOKENS, minOutput: VISION_OUTPUT_MIN, maxOutput: VISION_OUTPUT_MAX })
    if (!vres) {
      blocked = true
      reject('budget')
    } else {
      let result: VisionResult = null
      let usage: Usage | null | undefined = null
      try {
        result = await abortable(deps.vision(best.png, signal, vres.maxTokens), signal)
        usage = result?.usage
      } catch (e) {
        if (signal.aborted) blocked = true
        else logger.warn(`deck review: the vision call failed (reason=other ${errTag(e)})`)
      } finally {
        budget.settle(vres, usage)
      }
      const seen = result && 'issues' in result ? result : null
      if (!seen && !blocked && !signal.aborted) {
        review.vision = 'failed'
        review.visionReason = result && 'failed' in result && isVisionReason(result.failed) ? result.failed : 'other'
      }
      if (seen) {
        if (seen.recovered) review.visionRecovered = true
        const high = seen.issues.filter((i) => i.severity === 'high')
        review.vision = high.length ? 'issues' : 'ok'
        if (high.length) {
          if (lim.maxVisionFixes > 0 && !signal.aborted) {
            // the vision fix hears the lint findings still open as well (the lint and the eye each see what the other cannot)
            const target = deps.fit ? measuredTargetOf(best.report.findings) : null
            const hint: FixHint | undefined = deps.fit ? { round: rounds + 1, retry: false, ...(target ? { target } : {}) } : undefined
            const cand = await tryFix([...best.report.findings, ...high], rounds + 1, hint)
            if (cand && acceptVisionCandidate(best.report, cand.report)) {
              best = cand
              review.vision = 'ok'
            } else if (cand) reject('vision_not_better')
          }
          if (review.vision === 'issues') review.visionRules = [...new Set(high.map((i) => i.rule))]
        }
        // a reply the output cap cut is never a clean verdict: what was cut was never seen (a fixed high issue does not clear it either)
        if (seen.recovered) {
          review.vision = 'issues'
          if (high.length) review.visionRules = [...new Set(high.map((i) => i.rule))]
        }
      }
    }
  }

  review.after = countsOf(best.report)
  review.contrastIncomplete = Number.isInteger(best.report.contrastIncomplete) && best.report.contrastIncomplete > 0 ? best.report.contrastIncomplete : 0
  if (best.advisory > 0) review.advisory = best.advisory
  if (best.fit) review.fit = best.fit
  review.findings = [...best.report.findings.map((f) => ({ rule: f.rule as string, text: f.text ?? '', path: f.path })), ...(review.vision === 'issues' ? (review.visionRules ?? []).map((rule) => ({ rule, text: '' })) : [])]
  // any finding left, warnings included, or a high vision issue left: the slide is an issue
  if (best.report.findings.length > 0 || review.vision === 'issues') {
    review.outcome = 'issues'
  } else review.outcome = best.html !== original ? 'fixed' : 'passed'
  // a bound or a cancel that stopped work the slide still wanted is recorded whatever the outcome (a clean slide stays `passed`; the summary still says it stopped)
  if (blocked || signal.aborted) review.reason = stoppedReason()
  deps.emit(review.outcome, { counts: groupedCounts(review.findings, review.after), vision: review.vision, ...(review.visionReason ? { visionReason: review.visionReason } : {}), contrastIncomplete: review.contrastIncomplete, ...(review.rejected ? { rejected: review.rejected } : {}) })
  return { html: best.html, review }
}

// ---------------------------------------------------------------- the deck

// What the user is shown for `out_of_bounds` is one finding per BLOCK, not per node: a column that runs below the fold flags every paragraph in it, and "9 alerts" for
// one column is noise. The block is the parent of the nearest block-level element of the finding's path (inline tags climb to their block); the lint report itself
// still lists every node (the fit and the loop's score read the nodes).
const INLINE_TAGS = new Set(['span', 'a', 'b', 'i', 'u', 's', 'em', 'strong', 'small', 'sub', 'sup', 'code', 'mark', 'abbr', 'cite', 'q', 'br', 'tspan', 'text', 'time', 'kbd'])
const tagOf = (segment: string): string => segment.replace(/:.*$/, '').replace(/[.#[].*$/, '').toLowerCase()
export function blockGroupOf(path: string | undefined): string | null {
  if (!path) return null
  const segs = path.split('>').map((x) => x.trim()).filter(Boolean)
  while (segs.length > 1 && INLINE_TAGS.has(tagOf(segs.at(-1)!))) segs.pop()
  if (segs.length > 1) segs.pop()
  return segs.join('>')
}
/** The findings of a slide with the `out_of_bounds` ones collapsed by block (the first node's text stands for the group). Other rules are never grouped. */
function groupFindings<F extends { rule: string; path?: string }>(list: F[]): F[] {
  const seen = new Set<string>()
  return list.filter((f) => {
    const g = f.rule === 'out_of_bounds' ? blockGroupOf(f.path) : null
    if (g == null) return true
    if (seen.has(g)) return false
    seen.add(g)
    return true
  })
}
/** `after` (per node) with `out_of_bounds` replaced by its number of blocks, when the slide's findings carry paths. */
function groupedCounts(findings: SlideReview['findings'], after: Partial<Record<LintRule, number>>): Partial<Record<LintRule, number>> {
  const nodes = (findings ?? []).filter((f) => f.rule === 'out_of_bounds')
  if (!nodes.length || !after.out_of_bounds) return after
  return { ...after, out_of_bounds: groupFindings(nodes).length }
}

/** The summary of a deck's slide reviews: counts, and the leftover findings (capped, plain text). */
export function summarizeReviews(reviews: SlideReview[], mode: ReviewMode): DeckReviewSummary {
  const s: DeckReviewSummary = { checked: 0, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode }
  const all: ReviewFinding[] = []
  let budgetStop = false
  let cancelStop = false
  let fitted = 0
  let advisory = 0
  const rejected = new Map<string, number>()
  const vision: VisionCounts = { ok: 0, issues: 0, skipped: 0, failed: 0 }
  const visionReasons = cleanVisionReasons({}) as VisionReasonCounts
  let visionRecovered = 0
  for (const r of [...reviews].sort((a, b) => a.index - b.index)) {
    // a slide a bound or the user cut short (skipped or left with issues) is a stop of the deck's review
    for (const [k, n] of Object.entries(cleanRejected(r.rejected) ?? {})) rejected.set(k, (rejected.get(k) ?? 0) + (n ?? 0))
    if (r.reason === 'budget') budgetStop = true
    else if (r.reason === 'cancelled') cancelStop = true
    if (r.outcome === 'skipped') {
      s.skipped++
      continue
    }
    s.checked++
    if ((VISION_VERDICTS as readonly string[]).includes(r.vision)) vision[r.vision]++
    if (r.vision === 'failed') visionReasons[isVisionReason(r.visionReason) ? r.visionReason : 'other']++
    if (r.visionRecovered) visionRecovered++
    if (Number.isInteger(r.advisory) && (r.advisory as number) > 0) advisory += r.advisory as number
    if (r.fit && (r.fit.outcome === 'fitted' || (r.fit.outcome === 'over_capacity' && r.fit.scale < 1))) fitted++
    if (r.outcome === 'fixed') s.fixed++
    if (r.outcome === 'issues') s.issues++
    for (const [k, n] of Object.entries(groupedCounts(r.findings, r.after))) if (n) s.remaining[k] = (s.remaining[k] ?? 0) + n
    for (const k of r.visionRules ?? []) s.remaining[k] = (s.remaining[k] ?? 0) + 1
    for (const f of groupFindings(r.findings ?? [])) all.push({ index: r.index, rule: f.rule, text: f.text })
  }
  return sealReview({ ...s, ...(fitted ? { fitted } : {}), ...(advisory ? { advisory } : {}), ...(mode !== 'off' ? { rejected: rejectedCounts(rejected), vision, visionReasons, ...(visionRecovered ? { visionRecovered } : {}) } : {}), ...(budgetStop ? { stop: 'budget' as const } : cancelStop ? { stop: 'cancelled' as const } : {}), findings: all })
}

/** DECK_REVIEW_DS_ADVISORY (default on): DS-native findings are advisory (D-T1). `0`/`false`/`off` is strict AA, as before. */
export function dsAdvisoryOn(env: Record<string, string | undefined> = process.env): boolean {
  return !/^(0|false|off|no)$/i.test((env.DECK_REVIEW_DS_ADVISORY ?? '').trim())
}

/** DECK_VISUAL_REVIEW as the review sees it: off | lint (`check`) | full. */
export function reviewModeOf(env: Record<string, string | undefined> = process.env): ReviewMode {
  const m = visualReviewMode(env)
  return m === 'check' ? 'lint' : m === 'full' ? 'full' : 'off'
}

/**
 * The lease outcome a review leaves on the open version: `incomplete` unless the review is fully clean. Any finding left (warnings too), any slide that was not
 * checked and a review that checked nothing are `incomplete`; a clean review is `fixed` when it changed a slide and `passed` when it did not.
 */
export function leaseOutcomeOf(summary: DeckReviewSummary): 'passed' | 'fixed' | 'incomplete' {
  if (summary.issues > 0 || summary.skipped > 0 || summary.checked === 0 || Object.values(summary.remaining).some((n) => n > 0)) return 'incomplete'
  return summary.fixed > 0 ? 'fixed' : 'passed'
}

// ---------------------------------------------------------------- the server-side review ledger
// The summary of a review is the SERVER's result, so it never travels in anything the model can write. It is kept in memory for the turn, bound to a digest of the
// exact slides it reviewed (as the block parser will see them), and attached to a deck block at commit time only when the block's slides have that digest.
// A fence the model writes (replayed, edited, or made up) matches nothing, so it gets no review; there is no key to share across replicas or to lose on a restart.

const digestOf = (slides: unknown[]): string => createHash('sha256').update(JSON.stringify(slides)).digest('hex')

export interface ReviewLedger {
  /** Records the summary for the deck whose fence carries `fenceSlides` (the slides as the block parser will resolve them). */
  record(fenceSlides: unknown[], summary: DeckReviewSummary): void
  summaryFor(slides: unknown[]): DeckReviewSummary | null
}
export function createReviewLedger(): ReviewLedger {
  const byDigest = new Map<string, DeckReviewSummary>()
  return {
    record(fenceSlides, summary) {
      const resolved = sanitizeHtmlDeck({ title: 'x', slides: fenceSlides })?.slides // the very function the block parser applies to the fence
      if (resolved) byDigest.set(digestOf(resolved), sealReview(summary))
    },
    summaryFor(slides) {
      const hit = byDigest.get(digestOf(slides))
      return hit ? sealReview(hit) : null
    },
  }
}
const ledgers = new WeakMap<object, ReviewLedger>()
/** The turn's ledger, kept on an object the turn already owns (its artifact stage). */
export function reviewLedgerOf(owner: object): ReviewLedger {
  let l = ledgers.get(owner)
  if (!l) ledgers.set(owner, (l = createReviewLedger()))
  return l
}

/** The one SSE shape of a per-slide review state (chat, continue, regenerate and the tool path share it). Counts and a skip reason only: never slide content. */
export function reviewEventOf(index: number, state: string, extra?: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'deck_slide_review',
    index,
    state,
    attempt: Number(extra?.attempt) || 0,
    ...(extra?.counts ? { counts: extra.counts } : {}),
    ...(typeof extra?.reason === 'string' ? { reason: extra.reason } : {}),
    ...(cleanRejected(extra?.rejected) ? { rejected: cleanRejected(extra?.rejected) } : {}),
    ...(VISION_VERDICTS.includes(extra?.vision as VisionVerdict) ? { vision: extra?.vision } : {}),
    ...(isVisionReason(extra?.visionReason) ? { visionReason: extra?.visionReason } : {}),
    ...(typeof extra?.contrastIncomplete === 'number' && Number.isInteger(extra.contrastIncomplete) && extra.contrastIncomplete >= 0 ? { contrastIncomplete: extra.contrastIncomplete } : {}),
  }
}

/** The blocks with the review of this turn attached to the deck blocks whose slides were reviewed; whatever `review` the blocks came with is dropped first. */
export function attachReviews<B extends { type?: unknown; slides?: unknown }>(blocks: B[], ledger: ReviewLedger): B[] {
  return blocks.map((b) => {
    if (b?.type !== 'deck-html') return b
    const { review: _review, reviewSeal: _seal, ...clean } = b as B & { review?: unknown; reviewSeal?: unknown }
    const summary = Array.isArray(b.slides) ? ledger.summaryFor(b.slides) : null
    return (summary ? { ...clean, review: summary } : clean) as B
  })
}

/** What the pipeline needs of a review (deckHtmlGenerate): one call per slide, the tail clock, the summary. */
export interface DeckReviewer {
  mode: ReviewMode
  reviewSlide(html: string, brief: Partial<SlideBrief>, index: number, emit: (state: SlideReviewState, extra?: Record<string, unknown>) => void): Promise<{ html: string; review: SlideReview }>
  startTail(): void
  summary(): DeckReviewSummary
  /** the tokens the review's own model calls spent */
  usage(): Usage | null
}

/** Seams the tests replace (the process-wide Chromium host is not started by a unit test). */
export const reviewDeps = {
  getHost: (env: Record<string, string | undefined> = process.env): Promise<SlideRenderHost> => getSlideRenderHost(env),
}

const FIX_MAX_TOKENS = 16_384
const VISION_MAX_TOKENS = 1500
const VISION_TIMEOUT_MS = 8_000
const USAGE_KIND = 'deck_review'

export interface DeckReviewerOptions {
  token: string | null | undefined
  /** the deck's model: it writes the fixes (same author, same voice) */
  model: string | undefined
  template?: (DsTemplate & Record<string, unknown>) | null
  docVersion?: SlideDocVersion
  /** the deck's language (chart strings and number formats in the check render) */
  locale?: string
  signal?: AbortSignal
  env?: Record<string, string | undefined>
  now?: () => number
  /** the vision call's own deadline (tests; default VISION_TIMEOUT_MS) */
  visionTimeoutMs?: number
}

/** The reviewer of one deck, or null when the review is off (the pipeline then runs exactly as before). Never throws. */
export async function createDeckReviewer(opts: DeckReviewerOptions): Promise<DeckReviewer | null> {
  const env = opts.env ?? process.env
  const mode = reviewModeOf(env)
  if (mode === 'off') return null
  const limits = budgetFromEnv(env)
  const fitOpts = fitOptionsOf(env)
  const advisoryOn = dsAdvisoryOn(env)
  const lintOpts: Partial<LintOptions> | undefined = advisoryOn ? { dsBaseline: dsBaselineOf(opts.template as never) } : undefined
  const budget = createBudget(limits, opts.now)
  const own = new AbortController()
  const signal = opts.signal ? AbortSignal.any([opts.signal, own.signal]) : own.signal
  let host: SlideRenderHost | null = null
  try {
    host = await reviewDeps.getHost(env)
    if (!(await host.available())) host = null
  } catch (e) {
    logger.warn(`deck review: no render host (${errTag(e)})`)
    host = null
  }
  const model = opts.model as string
  const dsContract = buildDsStyleContract(opts.template as DsTemplate | null | undefined, { specimens: false })
  const ceiling = (modelById(model)?.maxOut as number | undefined) || 8192
  const visionModel = modelById(AUX_FAST_MODEL)?.vision ? AUX_FAST_MODEL : modelById(model)?.vision ? model : null
  const spent: Usage = {}
  const add = (u: Usage | null | undefined) => {
    for (const k of Object.keys(u ?? {})) if (typeof u![k] === 'number') spent[k] = (spent[k] ?? 0) + (u as Usage)[k]!
  }
  let visionCalls = 0
  const reviews: SlideReview[] = []
  let tailStartedAt: number | null = null
  const nowFn = opts.now ?? Date.now

  const messagesOf = (html: string, findings: Array<LintFinding | VisionFinding>, hint?: FixHint) => buildFixMessages({ dsContract }, html, findings, hint)
  const fix: FixFn = async (html, findings, sig, maxTokens, hint) => {
    const { text, usage } = await completeWithUsage(opts.token as string, model, messagesOf(html, findings, hint) as never, { maxTokens: Math.min(maxTokens, FIX_MAX_TOKENS, ceiling), temperature: 0.2, signal: sig, usageKind: USAGE_KIND })
    add(usage)
    return { html: text, usage }
  }
  const estimateFixTokens = (html: string, findings: Array<LintFinding | VisionFinding>, hint?: FixHint) => withInputMargin(Math.ceil(JSON.stringify(messagesOf(html, findings, hint)).length / 3))
  const vision: VisionFn | null = visionModel
    ? async (png, sig, maxTokens) => {
        visionCalls++
        const timer = AbortSignal.timeout(opts.visionTimeoutMs ?? VISION_TIMEOUT_MS)
        const guard = AbortSignal.any([sig, timer])
        // counts and a fixed reason code only: the reply, the slide text and the image never reach a log
        const failed = (reason: VisionFailReason, why = '', usage?: Usage | null): VisionResult => {
          logger.warn(`deck review: the vision call failed (reason=${reason}${why ? ` ${why}` : ''})`)
          return { failed: reason, usage }
        }
        try {
          const { text, usage, finishReason } = await completeWithUsage(opts.token as string, visionModel, buildVisionMessages(`data:image/png;base64,${png.toString('base64')}`) as never, { maxTokens: Math.min(maxTokens, VISION_MAX_TOKENS), temperature: 0, signal: guard, usageKind: USAGE_KIND })
          add(usage)
          const parsed = parseVisionReply(text)
          // a reply that ended by the cap is never clean: with nothing usable in it the slide is `failed`, truncated (an empty JSON that parses is no exception)
          if (parsed && !(finishReason === 'length' && !parsed.issues.length)) {
            // partial even when what it holds parses whole
            return { issues: parsed.issues, usage, recovered: parsed.recovered || finishReason === 'length' }
          }
          return failed(finishReason === 'length' || isCutIssuesReply(text) ? 'truncated' : 'parse', '', usage)
        } catch (e) {
          if (timer.aborted && !sig.aborted) return failed('timeout')
          if (sig.aborted) throw e // the deck was cancelled: not this call's failure
          const status = (e as { status?: unknown } | null)?.status
          return failed(Number.isInteger(status) ? 'http_status' : 'other', errTag(e)) // garbage, a gateway error: the lint result stands
        }
      }
    : null

  let reported = false
  const reporter: DeckReviewer = {
    mode,
    async reviewSlide(html, brief, index, emit) {
      let out: { html: string; review: SlideReview }
      if (!host) {
        const review: SlideReview = { index, outcome: 'skipped', before: {}, after: {}, vision: 'skipped', fixCalls: 0, renderMs: 0, reason: 'renderer_unavailable' }
        emit('skipped', { reason: 'renderer_unavailable', vision: 'skipped' })
        out = { html, review }
      } else {
        try {
          out = await reviewSlide({ html, brief, index }, { host, fix, vision, budget, signal, mode: mode === 'full' ? 'full' : 'lint', emit, template: opts.template as never, docVersion: opts.docVersion, locale: opts.locale, estimateFixTokens, ...(fitOpts ? { fit: fitOpts } : {}), ...(lintOpts ? { lint: lintOpts } : {}), advisory: advisoryOn })
        } catch (e) {
          // a bug or a surprise here is a lost review, never a lost slide
          logger.warn(`deck review: the slide review failed (${errTag(e)})`)
          emit('skipped', { reason: 'render_failed', vision: 'skipped' })
          out = { html, review: { index, outcome: 'skipped', before: {}, after: {}, vision: 'skipped', fixCalls: 0, renderMs: 0, reason: 'render_failed' } }
        }
      }
      reviews.push(out.review)
      return out
    },
    startTail() {
      budget.startTail()
      tailStartedAt ??= nowFn()
    },
    summary() {
      const s = summarizeReviews(reviews, mode)
      if (!reported) {
        reported = true
        reportTelemetry(reviews, s, { fixCalls: budget.fixCalls, visionCalls, tokens: budget.tokens, tailMs: tailStartedAt == null ? 0 : nowFn() - tailStartedAt })
      }
      return s
    },
    usage: () => (Object.keys(spent).length ? spent : null),
  }
  return reporter
}

const pct = (xs: number[], p: number): number => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!
}

/** The `deck_review` telemetry event: counts and timings only, never slide text. */
function reportTelemetry(reviews: SlideReview[], s: DeckReviewSummary, x: { fixCalls: number; visionCalls: number; tokens: number; tailMs: number }) {
  try {
    const attrs: Record<string, string | number> = { slides: reviews.length, checked: s.checked, fixed: s.fixed, issues: s.issues, skipped: s.skipped, mode: s.mode, fix_calls: x.fixCalls, vision_calls: x.visionCalls, tokens: x.tokens, tail_ms: x.tailMs }
    const renders = reviews.map((r) => r.renderMs)
    attrs.render_p50_ms = pct(renders, 50)
    attrs.render_p95_ms = pct(renders, 95)
    const skipped = reviews.find((r) => r.outcome === 'skipped' && r.reason)?.reason // a stop on a slide that was reviewed is `stop`, not a skip
    if (skipped) attrs.skipped_reason = skipped
    if (s.stop) attrs.stop = s.stop
    const fits = reviews.filter((r) => r.fit)
    if (fits.length) {
      for (const o of ['clean', 'fitted', 'over_capacity'] as const) attrs[`fit_${o}`] = fits.filter((r) => r.fit!.outcome === o).length
      attrs.fit_scale_p50 = pct(fits.map((r) => r.fit!.scale), 50)
      attrs.fit_steps_sum = reviews.reduce((a, r) => a + (r.fitSteps ?? 0), 0)
    }
    for (const r of reviews) for (const [k, n] of Object.entries(cleanRejected(r.rejected) ?? {})) attrs[`rejected_${k}`] = ((attrs[`rejected_${k}`] as number) ?? 0) + (n ?? 0)
    for (const r of reviews) {
      for (const [k, n] of Object.entries(r.before)) attrs[`before_${k}`] = ((attrs[`before_${k}`] as number) ?? 0) + (n ?? 0)
      for (const [k, n] of Object.entries(r.after)) attrs[`after_${k}`] = ((attrs[`after_${k}`] as number) ?? 0) + (n ?? 0)
    }
    finishSpan(startSpan('deck_review', attrs))
  } catch {
    /* telemetry never fails the review */
  }
}
