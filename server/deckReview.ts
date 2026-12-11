// The visual review of a generated deck (design-slides §4.4, T7). Each slide is rendered by the render host (server/slideRender, offline headless Chromium), checked
// by the generic checker (shared/slideLint), fixed by the deck's own model when the checker finds something, and looked at once by a vision model (mode `full`).
//
// Three rules keep it safe:
//   MONOTONIC   a candidate replaces the slide only if its score is strictly lower and it brings no error rule the slide did not have: the loop can never make a
//               slide worse (the original is the floor).
//   CONTENT     a candidate that drops or invents a number, drifts in text (token Jaccard < 0.85), brings a remote image or touches a DS image (id, srcset, the
//               <source> of its <picture>) is refused before it is even rendered: a fix changes layout, never what the slide says.
//   BOUNDED     per slide (2 lint fixes + 1 vision fix), per deck (fix calls, tokens), and a wall-clock tail after the last slide is generated. Every bound has an
//               env knob with a safe default and a ceiling; a spent budget leaves the slide as it is and says so (`issues`, reason budget). The review never blocks
//               a delivery: any failure is a `skipped` slide.
// Everything model-facing goes through the AI Gateway with the caller's token, ledgered as kind `deck_review`. Telemetry carries counts only, never slide text.
import { Parser } from 'htmlparser2'
import { completeWithUsage, modelById, AUX_FAST_MODEL } from './llm.ts'
import { buildDsStyleContract, buildFixMessages, buildVisionMessages, VISION_RULES } from './deckHtmlPolicy.ts'
import type { DsTemplate, SlideBrief, VisionFinding } from './deckHtmlPolicy.ts'
import { getSlideRenderHost, isUnavailable, RenderError, visualReviewMode } from './slideRender/host.ts'
import type { SlideRenderHost } from './slideRender/host.ts'
import { startSpan, finishSpan } from './telemetry.ts'
import { logger } from './log.ts'
import { score } from '../shared/slideLint/types.ts'
import type { LintFinding, LintReport, LintRule } from '../shared/slideLint/types.ts'
import type { SlideDocTemplate, SlideDocVersion } from '../shared/slideDocument.ts'
import { sealReview, openReview } from './deckReviewSeal.ts'
import type { DeckReviewSummary, ReviewMode } from './deckReviewSeal.ts'

export { sealReview, openReview }
export type { DeckReviewSummary, ReviewMode }

type Usage = Record<string, number>
export type VisionRule = (typeof VISION_RULES)[number]
export type SlideReviewState = 'checking' | 'fixing' | 'passed' | 'fixed' | 'issues' | 'skipped'
export type SkipReason = 'renderer_unavailable' | 'render_failed' | 'budget' | 'cancelled' | 'mode_off'
export interface SlideReview {
  index: number
  outcome: 'passed' | 'fixed' | 'issues' | 'skipped'
  before: Partial<Record<LintRule, number>>
  after: Partial<Record<LintRule, number>>
  vision: 'ok' | 'issues' | 'skipped'
  fixCalls: number
  renderMs: number
  reason?: SkipReason
  /** vision rules a `high` issue of which is still open (counts only) */
  visionRules?: string[]
}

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

export interface BudgetState {
  limits: ReviewLimits
  /** fix calls made so far, deck-wide */
  fixCalls: number
  /** tokens spent so far, deck-wide */
  tokens: number
  startTail(): void
  tailExpired(): boolean
  /** a model call (vision) may still be made */
  canCall(): boolean
  /** a fix call may still be made */
  canFix(): boolean
  spend(usage: Usage | null | undefined): void
}

export function createBudget(limits: ReviewLimits = DEFAULT_LIMITS, now: () => number = Date.now): BudgetState {
  let tailAt: number | null = null
  const s: BudgetState = {
    limits,
    fixCalls: 0,
    tokens: 0,
    startTail() {
      if (tailAt == null) tailAt = now()
    },
    tailExpired: () => tailAt != null && now() - tailAt > limits.tailMs,
    canCall: () => !s.tailExpired() && s.tokens < limits.deckTokens,
    canFix: () => s.canCall() && s.fixCalls < limits.deckFixCalls,
    spend(usage) {
      if (!usage) return
      s.tokens += (usage.prompt_tokens || usage.input_tokens || 0) + (usage.completion_tokens || usage.output_tokens || 0)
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

interface Facts {
  hasSection: boolean
  unsafe: boolean
  text: string
  /** the DS images: ids, and the srcset / <source> that belong to them */
  assets: Set<string>
  /** src / srcset values that fetch from somewhere other than a data: URI */
  remote: number
}
const SRC_DESCRIPTOR = /^\d+(?:\.\d+)?[wx]$/i
const remoteSrcset = (v: string): boolean =>
  v
    .replace(/data:[^\s]+/gi, ' ')
    .split(/[\s,]+/)
    .filter(Boolean)
    .some((t) => !SRC_DESCRIPTOR.test(t))

function factsOf(html: string): Facts {
  const f: Facts = { hasSection: false, unsafe: false, text: '', assets: new Set(), remote: 0 }
  const words: string[] = []
  // a <source> counts for the DS image only if a DS image sits in the same <picture>
  const pictures: Array<{ sources: string[]; ds: boolean }> = []
  let skip = 0
  const parser = new Parser(
    {
      onopentag(name, a) {
        if (name === 'section') f.hasSection = true
        if (name === 'script' || name === 'iframe' || name === 'object' || name === 'embed') f.unsafe = true
        for (const k of Object.keys(a)) if (/^on/i.test(k)) f.unsafe = true
        if (name === 'style' || name === 'script') skip++
        if (name === 'picture') pictures.push({ sources: [], ds: false })
        const style = a.style ?? ''
        if (/url\(\s*["']?\s*(?:https?:)?\/\//i.test(style)) f.remote++
        if (name === 'img' || name === 'source') {
          const src = (a.src ?? '').trim()
          if (src && !/^data:/i.test(src)) f.remote++
          const srcset = (a.srcset ?? '').trim()
          if (srcset && remoteSrcset(srcset)) f.remote++
        }
        if (name === 'img' && a['data-ds-asset-id'] !== undefined) {
          f.assets.add(`id:${String(a['data-ds-asset-id']).trim()}`)
          if (a.srcset) f.assets.add(`srcset:${a.srcset.trim()}`)
          const pic = pictures.at(-1)
          if (pic) pic.ds = true
        }
        if (name === 'source') pictures.at(-1)?.sources.push((a.srcset ?? a.src ?? '').trim())
      },
      onclosetag(name) {
        if (name === 'style' || name === 'script') skip--
        if (name === 'picture') {
          const pic = pictures.pop()
          if (pic?.ds) for (const s of pic.sources) f.assets.add(`source:${s}`)
        }
      },
      ontext(t) {
        if (!skip) words.push(t)
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true },
  )
  parser.write(html)
  parser.end()
  f.text = words.join(' ')
  return f
}

const numbersOf = (text: string): Set<string> => new Set(text.match(/\d+(?:[.,]\d+)*/g) ?? [])
const wordsOf = (text: string): Set<string> => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1
  let inter = 0
  for (const w of a) if (b.has(w)) inter++
  return inter / (a.size + b.size - inter)
}
export const MIN_TEXT_SIMILARITY = 0.85

export type GuardResult = { ok: true } | { ok: false; reason: 'no_section' | 'unsafe' | 'remote_image' | 'asset_invented' | 'asset_dropped' | 'numbers_dropped' | 'numbers_invented' | 'text_drift' }

/** Whether `after` says what `before` said (and brings nothing from outside): numbers exact, text close, DS images untouched, no remote fetch. */
export function checkContent({ before, after, briefText }: { before: string; after: string; briefText: string }): GuardResult {
  const a = factsOf(before)
  const b = factsOf(after)
  if (!b.hasSection) return { ok: false, reason: 'no_section' }
  if (b.unsafe && !a.unsafe) return { ok: false, reason: 'unsafe' }
  if (b.remote > a.remote) return { ok: false, reason: 'remote_image' }
  for (const k of b.assets) if (!a.assets.has(k)) return { ok: false, reason: 'asset_invented' }
  for (const k of a.assets) if (!b.assets.has(k)) return { ok: false, reason: 'asset_dropped' }
  const was = numbersOf(a.text)
  const now = numbersOf(b.text)
  const fromBrief = numbersOf(briefText)
  for (const n of was) if (!now.has(n)) return { ok: false, reason: 'numbers_dropped' }
  for (const n of now) if (!was.has(n) && !fromBrief.has(n)) return { ok: false, reason: 'numbers_invented' }
  if (jaccard(wordsOf(a.text), wordsOf(b.text)) < MIN_TEXT_SIMILARITY) return { ok: false, reason: 'text_drift' }
  return { ok: true }
}

// ---------------------------------------------------------------- the vision reply

const VISION_RULE_SET = new Set<string>(VISION_RULES)
/** The issues of a vision reply, or null when it is not the JSON the prompt asked for (the vision pass is then `skipped`). */
export function parseVisionIssues(text: string): VisionFinding[] | null {
  let s = String(text ?? '').trim()
  const fenced = /^```[a-z]*\s*([\s\S]*?)\s*```$/i.exec(s)
  if (fenced) s = fenced[1]!.trim()
  let j: unknown
  try {
    j = JSON.parse(s)
  } catch {
    return null
  }
  const list = (j as { issues?: unknown } | null)?.issues
  if (!Array.isArray(list)) return null
  const out: VisionFinding[] = []
  for (const it of list.slice(0, 12)) {
    const r = it as Record<string, unknown> | null
    if (!r || typeof r.rule !== 'string' || !VISION_RULE_SET.has(r.rule)) continue
    const f: VisionFinding = { rule: r.rule, severity: r.severity === 'high' ? 'high' : 'low' }
    if (typeof r.where === 'string') f.where = r.where.slice(0, 200)
    if (typeof r.description === 'string') f.description = r.description.slice(0, 300)
    out.push(f)
  }
  return out
}

// ---------------------------------------------------------------- one slide

export type FixFn = (html: string, findings: Array<LintFinding | VisionFinding>, signal: AbortSignal) => Promise<{ html: string; usage?: Usage | null } | null>
export type VisionFn = (png: Buffer, signal: AbortSignal) => Promise<{ issues: VisionFinding[]; usage?: Usage | null } | null>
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
}

export const briefTextOf = (b: Partial<SlideBrief> | null | undefined): string => [b?.kicker, b?.headline, b?.support, b?.content, b?.footnote].filter(Boolean).join('\n')

const countsOf = (r: Pick<LintReport, 'findings'>): Partial<Record<LintRule, number>> => {
  const c: Partial<Record<LintRule, number>> = {}
  for (const f of r.findings) c[f.rule] = (c[f.rule] ?? 0) + 1
  return c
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

export async function reviewSlide(input: { html: string; brief: Partial<SlideBrief>; index: number }, deps: ReviewDeps): Promise<{ html: string; review: SlideReview }> {
  const { html: original, brief, index } = input
  const { budget, signal } = deps
  const lim = budget.limits
  const review: SlideReview = { index, outcome: 'passed', before: {}, after: {}, vision: 'skipped', fixCalls: 0, renderMs: 0 }
  const skip = (reason: SkipReason) => {
    review.outcome = 'skipped'
    review.reason = reason
    deps.emit('skipped', { reason })
    return { html: original, review }
  }
  if (signal.aborted) return skip('cancelled')
  if (budget.tailExpired()) return skip('budget')
  deps.emit('checking')
  const briefText = briefTextOf(brief)
  const wantPng = deps.mode === 'full'
  const render = async (html: string) => {
    if (signal.aborted) throw new RenderError('aborted')
    const r = await deps.host.render(html, { png: wantPng, template: deps.template, version: deps.docVersion, signal })
    review.renderMs += r.metrics?.renderMs ?? 0
    return r
  }
  let best: { html: string; report: LintReport; png?: Buffer }
  try {
    const r = await render(original)
    best = { html: original, report: r.lint, png: r.png }
  } catch (e) {
    return skip(skipReasonOf(e, signal))
  }
  review.before = countsOf(best.report)
  let blocked = false

  // one fix call: counted when it is made (even if it comes back empty), its tokens spent, its candidate guarded and rendered; returns the candidate or null
  const tryFix = async (findings: Array<LintFinding | VisionFinding>): Promise<{ html: string; report: LintReport; png?: Buffer } | null> => {
    budget.fixCalls++
    review.fixCalls++
    let out: Awaited<ReturnType<FixFn>> = null
    try {
      out = await deps.fix(best.html, findings, signal)
    } catch (e) {
      logger.warn('deck review: the fix call failed', { err: e })
    }
    budget.spend(out?.usage)
    if (!out?.html || signal.aborted) return null
    const cand = extractSection(out.html)
    if (!cand || cand === best.html) return null
    const guard = checkContent({ before: best.html, after: cand, briefText })
    if (!guard.ok) return null
    try {
      const r = await render(cand)
      return { html: cand, report: r.lint, png: r.png }
    } catch {
      return null
    }
  }

  // lint rounds: the first when there is any finding, the next only while an error remains
  let rounds = 0
  while (rounds < lim.maxLintFixes && !signal.aborted) {
    const errors = best.report.findings.some((f) => f.severity === 'error')
    if (rounds === 0 ? best.report.findings.length === 0 : !errors) break
    if (!budget.canFix()) {
      blocked = true
      break
    }
    rounds++
    deps.emit('fixing', { attempt: rounds })
    const cand = await tryFix(best.report.findings)
    if (cand && acceptCandidate(best.report, cand.report)) best = cand
  }

  // vision: once, on the best render; a high issue earns one fix that must not be worse
  if (deps.mode === 'full' && deps.vision && best.png && !signal.aborted && budget.canCall()) {
    let seen: Awaited<ReturnType<VisionFn>> = null
    try {
      seen = await deps.vision(best.png, signal)
    } catch (e) {
      logger.warn('deck review: the vision call failed', { err: e })
    }
    budget.spend(seen?.usage)
    if (seen) {
      const high = seen.issues.filter((i) => i.severity === 'high')
      review.vision = high.length ? 'issues' : 'ok'
      if (high.length) {
        if (lim.maxVisionFixes > 0 && budget.canFix() && !signal.aborted) {
          deps.emit('fixing', { attempt: rounds + 1 })
          const cand = await tryFix(high)
          const had = errorRules(best.report)
          if (cand && score(cand.report) <= score(best.report) && [...errorRules(cand.report)].every((r) => had.has(r))) {
            best = cand
            review.vision = 'ok'
          }
        } else if (!budget.canFix()) blocked = true
        if (review.vision === 'issues') review.visionRules = [...new Set(high.map((i) => i.rule))]
      }
    }
  }

  review.after = countsOf(best.report)
  const errorsLeft = best.report.findings.some((f) => f.severity === 'error')
  if (errorsLeft || review.vision === 'issues') {
    review.outcome = 'issues'
    if (blocked) review.reason = 'budget'
  } else review.outcome = best.html !== original ? 'fixed' : 'passed'
  deps.emit(review.outcome, { counts: review.after })
  return { html: best.html, review }
}

// ---------------------------------------------------------------- the deck

/** The summary of a deck's slide reviews: counts only. */
export function summarizeReviews(reviews: SlideReview[], mode: ReviewMode): DeckReviewSummary {
  const s: DeckReviewSummary = { checked: 0, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode }
  for (const r of reviews) {
    if (r.outcome === 'skipped') {
      s.skipped++
      continue
    }
    s.checked++
    if (r.outcome === 'fixed') s.fixed++
    if (r.outcome === 'issues') s.issues++
    for (const [k, n] of Object.entries(r.after)) if (n) s.remaining[k] = (s.remaining[k] ?? 0) + n
    for (const k of r.visionRules ?? []) s.remaining[k] = (s.remaining[k] ?? 0) + 1
  }
  return s
}

/** DECK_VISUAL_REVIEW as the review sees it: off | lint (`check`) | full. */
export function reviewModeOf(env: Record<string, string | undefined> = process.env): ReviewMode {
  const m = visualReviewMode(env)
  return m === 'check' ? 'lint' : m === 'full' ? 'full' : 'off'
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
const VISION_MAX_TOKENS = 600
const VISION_TIMEOUT_MS = 8_000
const USAGE_KIND = 'deck_review'

export interface DeckReviewerOptions {
  token: string | null | undefined
  /** the deck's model: it writes the fixes (same author, same voice) */
  model: string | undefined
  template?: (DsTemplate & Record<string, unknown>) | null
  docVersion?: SlideDocVersion
  signal?: AbortSignal
  env?: Record<string, string | undefined>
  now?: () => number
}

/** The reviewer of one deck, or null when the review is off (the pipeline then runs exactly as before). Never throws. */
export async function createDeckReviewer(opts: DeckReviewerOptions): Promise<DeckReviewer | null> {
  const env = opts.env ?? process.env
  const mode = reviewModeOf(env)
  if (mode === 'off') return null
  const limits = budgetFromEnv(env)
  const budget = createBudget(limits, opts.now)
  const own = new AbortController()
  const signal = opts.signal ? AbortSignal.any([opts.signal, own.signal]) : own.signal
  let host: SlideRenderHost | null = null
  try {
    host = await reviewDeps.getHost(env)
    if (!(await host.available())) host = null
  } catch (e) {
    logger.warn('deck review: no render host', { err: e })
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

  const fix: FixFn = async (html, findings, sig) => {
    const { text, usage } = await completeWithUsage(opts.token as string, model, buildFixMessages({ dsContract }, html, findings) as never, { maxTokens: Math.min(FIX_MAX_TOKENS, ceiling), temperature: 0.2, signal: sig, usageKind: USAGE_KIND })
    add(usage)
    return { html: text, usage }
  }
  const vision: VisionFn | null = visionModel
    ? async (png, sig) => {
        visionCalls++
        const guard = AbortSignal.any([sig, AbortSignal.timeout(VISION_TIMEOUT_MS)])
        try {
          const { text, usage } = await completeWithUsage(opts.token as string, visionModel, buildVisionMessages(`data:image/png;base64,${png.toString('base64')}`) as never, { maxTokens: VISION_MAX_TOKENS, temperature: 0, signal: guard, usageKind: USAGE_KIND })
          add(usage)
          const issues = parseVisionIssues(text)
          return issues ? { issues, usage } : null
        } catch {
          return null // garbage, a timeout or a gateway error: the lint result stands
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
        emit('skipped', { reason: 'renderer_unavailable' })
        out = { html, review }
      } else {
        try {
          out = await reviewSlide({ html, brief, index }, { host, fix, vision, budget, signal, mode: mode === 'full' ? 'full' : 'lint', emit, template: opts.template as never, docVersion: opts.docVersion })
        } catch (e) {
          // a bug or a surprise here is a lost review, never a lost slide
          logger.warn('deck review: the slide review failed', { err: e })
          emit('skipped', { reason: 'render_failed' })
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
    const skipped = reviews.find((r) => r.reason)?.reason
    if (skipped) attrs.skipped_reason = skipped
    for (const r of reviews) {
      for (const [k, n] of Object.entries(r.before)) attrs[`before_${k}`] = ((attrs[`before_${k}`] as number) ?? 0) + (n ?? 0)
      for (const [k, n] of Object.entries(r.after)) attrs[`after_${k}`] = ((attrs[`after_${k}`] as number) ?? 0) + (n ?? 0)
    }
    finishSpan(startSpan('deck_review', attrs))
  } catch {
    /* telemetry never fails the review */
  }
}
