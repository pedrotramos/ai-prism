#!/usr/bin/env node
// Deck visual baseline (design-slides §7.2, task T3): generate real decks through the local server, freeze
// them, measure every slide with the slide checker, and write the report that BEFORE/AFTER compares.
//
//   node scripts/deck-visual-baseline.mjs generate --server http://127.0.0.1:8731 --ds-dir <bundle> --ds ref \
//        --runs 3 --out <dir> [--profile <databricks profile>] [--only id,id] [--budget 150] [--concurrency 3]
//      --budget is a finite positive US$ amount (anything else is refused). A turn starts only if the cap minus what is spent and what the in-flight
//      turns reserved covers ITS bound (20 rounds x the model's context x max output, at list price, from MODEL_LIMITS: ~US$ 14.55 for sonnet 5.5).
//      The SSE of every in-flight deck is metered, and the moment settled + in-flight spend reaches the cap (or a turn passes its own bound) EVERY
//      in-flight request is aborted at once (stopped_at_cap, exit 3) and nothing from those decks is frozen. GUARANTEE: spend never exceeds the cap by
//      more than what was metered before the abort reached the gateway (events already read; bytes still in flight are billed by the gateway, not
//      seen here). Any excess is recorded as overCapUsd, never hidden.
//      the two in-repo design systems: --ds-dir scripts/fixtures/deck-baseline/control-ds --ds ctl, and
//      --ds-dir scripts/fixtures/ds-specimens/neutral --ds neutral (synthetic, no fonts); any other bundle is local-only evidence
//   node scripts/deck-visual-baseline.mjs measure  --in <dir> --doc legacy|v2 [--out <dir>]   # `--fit` re-measures with shared/slideFit applied (offline, 0 tokens)
//   node scripts/deck-visual-baseline.mjs sample   --in <dir> [--n 30] [--seed 7]     # writes labels.json to fill in
//   node scripts/deck-visual-baseline.mjs report   --in <dir> [--notes <file>] [--before <dir>] [--pptx-ds a,b]   # report.md (the .pptx sample is 5 decks each of the in-repo DS ctl and neutral; --pptx-ds overrides) from report.json (+ labels.json); with --before (an AFTER run) it carries the §7.2 BEFORE/AFTER targets table
//
// `generate` needs a running server (LOCAL_DEV_MODE, a throwaway Postgres) whose DATABRICKS_HOST is the gateway; the
// bearer for every request comes from `databricks auth token -p <profile>` (never printed, never written). The cost
// of each deck is read back from the server's own usage_ledger (PG* env), so the cap is enforced on what was billed.
// Frozen decks are evidence (`.kilobrain/.../deck-baseline/`), never committed except the 10-deck golden subset.
//
// The pure half (metrics, stats, budget, precision, report) is exported and unit-tested in
// scripts/deck-visual-baseline.test.mjs; the CLI half only runs when this file is the entry point.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GUARD_REASONS, REJECT_REASONS } from '../server/deckReviewReasons.ts'
import { setsChartBox } from '../shared/slideFit/chartBox.ts'

// ---------------------------------------------------------------------------------------------------------------
// pure: per-slide and per-deck metrics
// ---------------------------------------------------------------------------------------------------------------

/** The numeric metrics every slide and deck carries (summed into the deck, averaged into the set). */
export const METRIC_KEYS = ['overflow', 'textOverflow', 'outOfBounds', 'emptySlide', 'textTooSmall', 'misalignment', 'overlap', 'contrast', 'contrastIncomplete', 'fontFallback', 'brokenAssets', 'inkFallback', 'errors', 'warns', 'advisoryContrast', 'advisoryTextTooSmall']

/** The live hard cap of the Tier-2 benchmark (design-deck-generation §6, decision Q4): US$ 150. */
export const DEFAULT_CAP_USD = 150
/** The cap a cost file was generated under (`generate --budget` records it); a file without one is reported against the live cap. */
export const benchmarkCapUsd = (costs) => (costs && Number.isFinite(costs.capUsd) ? costs.capUsd : DEFAULT_CAP_USD)

/** A LintReport → the buckets §7.2 and §6 name. `overflow` is the combined legacy bucket (text_overflow + text out_of_bounds) the §7.2 BEFORE reports measured; `textOverflow` and `outOfBounds` are the same findings split. `contrast` counts axe violations; `contrastIncomplete` is undecidable-by-code and counted apart. */
export function slideMetrics(report) {
  const m = Object.fromEntries(METRIC_KEYS.map((k) => [k, 0]))
  for (const f of report.findings || []) {
    // DS-native (advisory) findings are the brand's own (design-deck-generation §14.2 D-T1): counted apart, never in the blocking buckets, errors or warns
    if (f.detail?.advisory === 'ds_native') {
      if (f.rule === 'contrast') m.advisoryContrast++
      else if (f.rule === 'text_too_small') m.advisoryTextTooSmall++
      continue
    }
    // out_of_bounds is an error for TEXT and a warning for image/SVG/canvas bleed (lintSlide): only text is overflow
    if (f.rule === 'text_overflow') {
      m.overflow++
      m.textOverflow++
    } else if (f.rule === 'out_of_bounds' && f.severity === 'error') {
      m.overflow++
      m.outOfBounds++
    } else if (f.rule === 'empty_slide') m.emptySlide++
    else if (f.rule === 'text_too_small') m.textTooSmall++
    else if (f.rule === 'misalignment' || f.rule === 'spacing') m.misalignment++
    else if (f.rule === 'text_overlap') m.overlap++
    else if (f.rule === 'contrast') m.contrast++
    else if (f.rule === 'font_fallback') m.fontFallback++
    else if (f.rule === 'broken_asset') m.brokenAssets++
    if (f.severity === 'error') m.errors++
    else m.warns++
  }
  m.contrastIncomplete = report.contrastIncomplete || 0
  // text lines whose ink could not be measured (text_overlap kept its conservative geometry there)
  m.inkFallback = Object.values(report.inkFallback || {}).reduce((a, n) => a + (Number(n) || 0), 0)
  m.colorDecls = report.metrics?.colorDecls ?? 0
  m.tokenColorDecls = report.metrics?.tokenColorDecls ?? 0
  return m
}

/** The engine's last-resort slide (server/deckHtmlGenerate.ts fallbackSlide): its fixed section style is the signature. */
export function isFallbackSlide(html) {
  return /<section\b[^>]*style="[^"]*display:\s*flex;\s*flex-direction:\s*column;\s*gap:\s*\.6em;\s*padding:\s*56px 72px;\s*font-family:\s*var\(--font-body\)/i.test(String(html || ''))
}

/** The slide's findings that are geometry (the fit's and the review's job): text overflow, text out of bounds, overlap, empty, too small. */
const geometryOf = (m) => (m.textOverflow || 0) + (m.outOfBounds || 0) + (m.overlap || 0) + (m.emptySlide || 0) + (m.textTooSmall || 0)

/**
 * `review_incomplete`, by cause, ALWAYS on (design-deck-generation §6): counted from the measured slides, so it exists with or without a
 * review run. geometry / contrast (violations or axe-incomplete) / asset (broken) are slides still carrying that finding; `skipped` is what
 * the review itself gave up on (its summary, else the slide states). `total` is their sum; a deck is incomplete when it is above 0.
 */
export function reviewIncompleteCauses(slides, meta = {}) {
  const c = { geometry: 0, contrast: 0, contrast_by_vision: 0, contrast_unverified: 0, asset: 0, skipped: 0 }
  slides.forEach((s, i) => {
    if (geometryOf(s.m) > 0) c.geometry++
    if ((s.m.contrast || 0) > 0) c.contrast++
    // independent of the violations: a slide can carry both, and each is its own cause
    if ((s.m.contrastIncomplete || 0) > 0) {
      // S11/H1: axe could not decide; the vision pass looked at the slide. Only the slides it did NOT verify (failed, skipped, absent, no review) are incomplete
      if (meta.review?.slides?.[s.index ?? i]?.vision === 'ok') c.contrast_by_vision++
      else c.contrast_unverified++
    }
    if ((s.m.brokenAssets || 0) > 0) c.asset++
  })
  const r = meta.review
  c.skipped = r?.summary?.skipped ?? Object.values(r?.slides || {}).filter((x) => x.state === 'skipped').length
  return { ...c, total: c.geometry + c.contrast + c.contrast_unverified + c.asset + c.skipped }
}

/** The rules the fit targets (FitOptions.targets): its Tier 1 numbers count these, not empty_slide / text_too_small, which it never tries to clear. */
const fitTargetsOf = (m) => (m.textOverflow || 0) + (m.outOfBounds || 0) + (m.overlap || 0)

/**
 * Tier 1 (design-deck-generation §6) for one measured slide. A slide "had a finding" when the lint of the UNTOUCHED slide (0 slack) found a fit-target
 * rule (`fit.pre`); the fit's own score also counts its no-font-files slack hits, so it is not evidence of a geometry finding. It "comes out clean"
 * when the lint of the final (last-pass) slide finds none; every other one is a residual, which must carry `over_capacity` (another outcome is a bug of
 * the fit, counted apart). A slide with no pre-fit finding that the fit still does not call clean is slack-only (its own row, not in the denominator),
 * and one that has a finding only after the fit is `introduced`.
 */
function tier1Count(acc, s) {
  const out = { ...acc, slides: acc.slides + 1 }
  const final = fitTargetsOf(s.m)
  if (!(s.fit.pre > 0)) {
    if (final > 0) out.introduced++
    else if (s.fit.outcome !== 'clean') out.residualSlackOnly++
    return out
  }
  out.withFinding++
  if (final === 0) out.cleaned++
  else {
    out.residual++
    if (s.fit.outcome !== 'over_capacity') out.residualNotOverCapacity++
  }
  return out
}

/** slides: [{ html, m, fit? }] (m from slideMetrics; fit = { outcome } when `measure --fit` ran) + what the generate step recorded about the deck. */
export function deckMetrics(slides, meta = {}) {
  const d = Object.fromEntries(METRIC_KEYS.map((k) => [k, 0]))
  let color = 0
  let token = 0
  let fallbackSlides = 0
  let geometrySlides = 0
  let geometryFindings = 0
  let fitMix = null
  const fit = { slides: 0, withFinding: 0, cleaned: 0, residual: 0, residualNotOverCapacity: 0, residualSlackOnly: 0, introduced: 0 }
  for (const s of slides) {
    geometryFindings += geometryOf(s.m)
    if (geometryOf(s.m) > 0) geometrySlides++
    if (s.fit?.outcome) {
      fitMix ||= { clean: 0, fitted: 0, over_capacity: 0 }
      fitMix[s.fit.outcome] = (fitMix[s.fit.outcome] || 0) + 1
      Object.assign(fit, tier1Count(fit, s))
    }
    for (const k of METRIC_KEYS) d[k] += s.m[k] || 0
    color += s.m.colorDecls || 0
    token += s.m.tokenColorDecls || 0
    if (isFallbackSlide(s.html)) fallbackSlides++
  }
  const reviewIncomplete = reviewIncompleteCauses(slides, meta)
  return {
    slides: slides.length,
    ...d,
    geometrySlides,
    geometryFindings,
    fitMix,
    ...(fitMix ? { fitTier1: fit } : {}),
    reviewIncomplete,
    reviewIncompleteDeck: reviewIncomplete.total > 0,
    fallbackSlides,
    missingSlides: Math.max(0, (meta.expectedSlides || 0) - slides.length),
    adherence: color ? token / color : 1,
    zeroErrors: d.errors === 0,
    firstVisibleMs: meta.timings?.firstVisibleMs ?? null,
    totalMs: meta.timings?.totalMs ?? null,
    promptTokens: meta.usage?.prompt_tokens ?? 0,
    completionTokens: meta.usage?.completion_tokens ?? 0,
    ...reviewMetrics(meta),
  }
}

/** Mirrors server/deckReview.ts leaseOutcomeOf: `incomplete` unless the review is fully clean; `fixed` when it changed a slide, else `passed`. null = no review ran. */
export function reviewOutcomeOf(summary) {
  if (!summary) return null
  if (summary.issues > 0 || summary.skipped > 0 || summary.checked === 0 || Object.values(summary.remaining || {}).some((n) => n > 0)) return 'incomplete'
  return summary.fixed > 0 ? 'fixed' : 'passed'
}

/**
 * `rejected` reasons that are NOT content-guard verdicts (design-deck-generation §5.2 SlideReview.rejected): derived from the server's own lists
 * (server/deckReviewReasons.ts), so a reason added there cannot be misclassified here. `no_section` (a structural refusal) and `cancelled` (a stop, not a
 * refusal) are the two this harness keeps out of the guard count on purpose; any key the server does not list still counts as a guard violation.
 */
const NON_GUARD_REASONS = new Set([...REJECT_REASONS.filter((r) => !GUARD_REASONS.includes(r)), 'no_section', 'cancelled'])

function reviewMetrics(meta) {
  const r = meta.review
  const ru = meta.reviewUsage
  const reasons = {}
  for (const sl of Object.values(r?.slides || {})) if (sl.state === 'skipped') reasons[sl.reason || 'unknown'] = (reasons[sl.reason || 'unknown'] || 0) + 1
  // §6 cost rows. null = not measured (no review ran, or the engine does not report it yet): never a fake 0
  const rs = Object.values(r?.slides || {})
  const reported = rs.filter((x) => x.rejected)
  const rejected = reported.length || r?.summary?.rejected ? {} : null
  for (const x of reported) for (const [k, n] of Object.entries(x.rejected)) rejected[k] = (rejected[k] || 0) + n
  for (const [k, n] of Object.entries(r?.summary?.rejected || {})) if (!reported.length) rejected[k] = (rejected[k] || 0) + n
  const guardViolations = rejected ? Object.entries(rejected).filter(([k]) => !NON_GUARD_REASONS.has(k)).reduce((a, [, n]) => a + n, 0) : null
  const withVerdict = rs.filter((x) => VISION_VERDICTS.includes(x.vision))
  const visionFailed = withVerdict.length ? withVerdict.filter((x) => x.vision === 'failed').length : Number.isInteger(r?.summary?.vision?.failed) ? r.summary.vision.failed : null
  return {
    reviewFixCalls: r ? rs.reduce((a, x) => a + (x.fixes || 0), 0) : null,
    reviewSlidesChecked: r?.summary?.checked ?? (r ? rs.length : null),
    reviewRejected: rejected,
    reviewGuardViolations: guardViolations,
    reviewCondensed: r?.summary?.condensed ?? (rs.some((x) => x.condensed) ? rs.filter((x) => x.condensed).length : null),
    reviewOutcome: reviewOutcomeOf(r?.summary),
    reviewTailMs: r?.tailMs ?? null,
    reviewSkipReasons: reasons,
    reviewFixed: r?.summary?.fixed ?? 0,
    reviewSkipped: r?.summary?.skipped ?? 0,
    // S11: slides whose vision call failed. null = the run has no verdicts (no review, or an engine older than S11): never a fake 0
    reviewVisionFailed: visionFailed,
    reviewIssues: r?.summary?.issues ?? 0,
    // DS-native items the review left alone (D-T1): null = no review ran, never a fake 0
    reviewAdvisory: r?.summary ? (Number.isInteger(r.summary.advisory) && r.summary.advisory > 0 ? r.summary.advisory : 0) : null,
    reviewTokens: ru ? (ru.prompt_tokens || 0) + (ru.completion_tokens || 0) : 0,
    reviewUsd: ru?.usd ?? 0,
  }
}

// S11: the verdicts the server may emit per slide (server/deckReview.ts VisionVerdict)
const VISION_VERDICTS = ['ok', 'issues', 'skipped', 'failed']

const num = (v) => typeof v === 'number' && Number.isFinite(v)

const TARGET_LABELS = {
  overflow: 'Overflow: mean -80% and >= 90% of decks at 0',
  misalignment: 'Misalignment: mean -50%',
  contrast: 'Contrast: 0 in >= 95% of decks',
  noRegression: 'Control DS: no regression (overflow, misalignment, contrast, errors: mean not above BEFORE)',
  adherence: 'Adherence does not drop (mean, 0.02 tolerance)',
  firstVisible: 'Live first element <= 3 s (median)',
  reviewTail: 'Review tail p50 <= 30 s and p95 <= 90 s',
  tokens: 'Tokens per deck <= +35% (whole turn, review included)',
}

/**
 * The §7.2 targets, per DS, BEFORE vs AFTER (each argument is `{ [ds]: { decks } }` with the deck metrics of `deckMetrics`). A row says what it measured, the two
 * values, whether the target was met and whether it is `measurable` at all (a baseline of ~0 cannot show a -50%).
 */
export function compareSets(before, after) {
  const rows = []
  // the turn's `usage` event already sums every ledger kind of the turn, `deck_review` included (checked against usage_ledger): the review share is a part of it, never added on top
  const tok = (d) => (d.promptTokens || 0) + (d.completionTokens || 0)
  for (const ds of Object.keys(after)) {
    const b = setStats((before[ds]?.decks) || [], ['overflow', 'misalignment', 'contrast', 'errors', 'adherence', 'firstVisibleMs', 'reviewTailMs'])
    const a = setStats(after[ds].decks, ['overflow', 'misalignment', 'contrast', 'errors', 'adherence', 'firstVisibleMs', 'reviewTailMs'])
    const bt = setStats((before[ds]?.decks || []).map((d) => ({ t: tok(d) })), ['t']).t
    const at = setStats(after[ds].decks.map((d) => ({ t: tok(d) })), ['t']).t
    const row = (id, o) => rows.push({ ds, id, label: TARGET_LABELS[id], measurable: true, ...o })
    const cut = (k, frac) => (b[k].mean === 0 ? a[k].mean === 0 : a[k].mean <= b[k].mean * (1 - frac))
    row('overflow', { before: { mean: b.overflow.mean, pctZero: b.overflow.pctZero }, after: { mean: a.overflow.mean, pctZero: a.overflow.pctZero }, met: cut('overflow', 0.8) && a.overflow.pctZero >= 90, measurable: b.overflow.mean >= 0.5 })
    row('misalignment', { before: { mean: b.misalignment.mean }, after: { mean: a.misalignment.mean }, met: cut('misalignment', 0.5), measurable: b.misalignment.mean >= 0.5 })
    row('contrast', { before: { mean: b.contrast.mean, pctZero: b.contrast.pctZero }, after: { mean: a.contrast.mean, pctZero: a.contrast.pctZero }, met: a.contrast.pctZero >= 95 })
    if (ds === 'ctl') {
      const keys = ['overflow', 'misalignment', 'contrast', 'errors']
      row('noRegression', { before: Object.fromEntries(keys.map((k) => [k, b[k].mean])), after: Object.fromEntries(keys.map((k) => [k, a[k].mean])), met: keys.every((k) => a[k].mean <= b[k].mean + 1e-9) })
    }
    row('adherence', { before: { mean: b.adherence.mean }, after: { mean: a.adherence.mean }, met: a.adherence.mean >= b.adherence.mean - 0.02 })
    row('firstVisible', { before: { median: b.firstVisibleMs.median }, after: { median: a.firstVisibleMs.median, p95: a.firstVisibleMs.p95 }, met: a.firstVisibleMs.median !== null && a.firstVisibleMs.median <= 3000 })
    row('reviewTail', { before: {}, after: { median: a.reviewTailMs.median, p95: a.reviewTailMs.p95, n: a.reviewTailMs.n }, met: a.reviewTailMs.n > 0 && a.reviewTailMs.median <= 30000 && a.reviewTailMs.p95 <= 90000 })
    row('tokens', { before: { mean: bt.mean }, after: { mean: at.mean }, met: at.mean <= bt.mean * 1.35 })
  }
  return rows
}

const ABS_LABELS = {
  reviewIncomplete: '0 decks with the review incomplete',
  geometry: '0 geometry findings on 100% of slides, every expected slide measured (text_overflow, text out_of_bounds, text_overlap, empty_slide, text_too_small)',
  fixCalls: 'Fix calls per slide <= 1.44 (today)',
  contentGuard: 'Content guard violations = 0',
  textTooSmall: '`text_too_small` = 0 (the engine introduces none)',
  reviewTail: 'Review tail p95 <= 90 s',
  fitMix: 'Fit outcome mix (clean / fitted / over_capacity); every residual is over_capacity',
  fitTier1: 'Tier 1: >= 95% of the slides with layout findings come out clean by fit alone; every residual is over_capacity',
}

/** The Tier 1 roll-up of a set's decks (null when no deck ran with `--fit`): slides with findings, how many came out clean, the residual by prompt. */
export function tier1Of(decks) {
  const run = decks.filter((d) => d.fitTier1)
  if (!run.length) return null
  const t = { decks: run.length, slides: 0, withFinding: 0, cleaned: 0, residual: 0, residualNotOverCapacity: 0, residualSlackOnly: 0, introduced: 0, residualByPrompt: {} }
  for (const d of run) {
    for (const k of ['slides', 'withFinding', 'cleaned', 'residual', 'residualNotOverCapacity', 'residualSlackOnly', 'introduced']) t[k] += d.fitTier1[k]
    if (d.fitTier1.residual) t.residualByPrompt[d.id] = (t.residualByPrompt[d.id] || 0) + d.fitTier1.residual
  }
  t.pctClean = t.withFinding ? (100 * t.cleaned) / t.withFinding : 100
  return t
}

/**
 * The §6 targets that need no BEFORE: one measured set per DS (`{ [ds]: { decks } }`) is enough, so the report never depends on `--before`.
 * `value` is what was counted (null = not measured), `met` is true/false, or null when the number cannot decide it (no fit run, no review tail).
 * Targets that need a live run (fix calls per slide, content-guard violations) are Tier 2 and read from the review summaries there.
 */
export function absoluteTargets(sets) {
  const rows = []
  for (const [ds, set] of Object.entries(sets)) {
    const decks = set.decks || []
    const sum = (f) => decks.reduce((a, d) => a + (f(d) || 0), 0)
    const row = (id, o) => rows.push({ ds, id, label: ABS_LABELS[id], ...o })
    const incompleteDecks = decks.filter((d) => d.reviewIncompleteDeck).length
    row('reviewIncomplete', { value: incompleteDecks, of: decks.length, met: incompleteDecks === 0 })
    // full coverage first: a slide the harness did not measure (missingSlides) is not a clean slide, so the target cannot be MET on a partial set
    const geo = sum((d) => d.geometrySlides)
    const missing = sum((d) => d.missingSlides)
    const measured = sum((d) => d.slides)
    row('geometry', { value: geo, of: measured, findings: sum((d) => d.geometryFindings), missing, met: missing > 0 || measured === 0 ? false : geo === 0, incomplete: missing > 0 || measured === 0 })
    const rev = decks.filter((d) => d.reviewFixCalls != null && d.reviewSlidesChecked)
    const calls = rev.reduce((a, d) => a + d.reviewFixCalls, 0)
    const checked = rev.reduce((a, d) => a + d.reviewSlidesChecked, 0)
    row('fixCalls', { value: checked ? calls / checked : null, n: rev.length, met: checked ? calls / checked <= 1.44 : null })
    const guarded = decks.filter((d) => d.reviewGuardViolations != null)
    const viol = guarded.reduce((a, d) => a + d.reviewGuardViolations, 0)
    row('contentGuard', { value: guarded.length ? viol : null, n: guarded.length, met: guarded.length ? viol === 0 : null })
    const small = sum((d) => d.textTooSmall)
    row('textTooSmall', { value: small, met: small === 0 })
    const tail = setStats(decks, ['reviewTailMs']).reviewTailMs
    row('reviewTail', { value: tail.p95, n: tail.n, met: tail.n ? tail.p95 <= 90000 : null })
    const mixed = decks.filter((d) => d.fitMix)
    const mix = mixed.length ? mixed.reduce((a, d) => ({ clean: a.clean + (d.fitMix.clean || 0), fitted: a.fitted + (d.fitMix.fitted || 0), over_capacity: a.over_capacity + (d.fitMix.over_capacity || 0) }), { clean: 0, fitted: 0, over_capacity: 0 }) : null
    row('fitMix', { value: mix, met: null })
    const t1 = tier1Of(decks)
    row('fitTier1', { value: t1, met: t1 ? t1.pctClean >= 95 && t1.residualNotOverCapacity === 0 && t1.introduced === 0 : null })
  }
  return rows
}

/** The design systems that live in the repo (`control-ds` as `ctl`, `ds-specimens/neutral`): the only ones the default `.pptx` sample draws from. */
export const IN_REPO_DS = ['ctl', 'neutral']

/**
 * The decks QA rasterises to `.pptx` PNGs (`scripts/pptx-to-png.sh`) and compares with the HTML contact sheet: `n` in total, an equal share per
 * IN-REPO DS (§6: 5 each), never the local-only corporate set (`ref`) even when it is in `sets`. Spread evenly over each DS's decks (sorted by
 * prompt, run), so it is the same list every time. `dss` overrides the DS list (the explicit `--pptx-ds`). A DS missing from `sets` simply
 * contributes nothing: `pptxSampleMissing` names it so the report says so instead of substituting another DS.
 */
export function pptxRasterSample(sets, n = 10, dss = IN_REPO_DS) {
  const out = []
  dss.forEach((ds, i) => {
    const decks = [...(sets[ds]?.decks || [])].sort((a, b) => (a.id === b.id ? a.run - b.run : a.id < b.id ? -1 : 1))
    const k = Math.min(decks.length, Math.floor(n / dss.length) + (i < n % dss.length ? 1 : 0))
    for (let j = 0; j < k; j++) {
      const d = decks[Math.floor((j * decks.length) / k)]
      out.push({ ds, id: d.id, run: d.run })
    }
  })
  return out
}

/** The in-repo DS (or the explicit list) that has no decks in `sets`: the sample for it is unavailable and the report says so. */
export const pptxSampleMissing = (sets, dss = IN_REPO_DS) => dss.filter((ds) => !(sets[ds]?.decks || []).length)

/** mean / median / p95 (nearest rank) / share at zero over the decks that have the metric; `pctZeroErrors` over all decks. */
export function setStats(decks, keys) {
  const out = { decks: decks.length }
  for (const k of keys) {
    const v = decks.map((d) => d[k]).filter(num).sort((a, b) => a - b)
    const n = v.length
    out[k] = n
      ? {
          n,
          mean: v.reduce((a, b) => a + b, 0) / n,
          median: n % 2 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2,
          p95: v[Math.max(0, Math.ceil(0.95 * n) - 1)],
          pctZero: (100 * v.filter((x) => x === 0).length) / n,
        }
      : { n: 0, mean: null, median: null, p95: null, pctZero: null }
  }
  out.pctZeroErrors = decks.length ? (100 * decks.filter((d) => d.zeroErrors).length) / decks.length : null
  return out
}

// ---------------------------------------------------------------------------------------------------------------
// pure: one turn's SSE events
// ---------------------------------------------------------------------------------------------------------------

const slideHtml = (s) => (typeof s === 'string' ? s : typeof s?.html === 'string' ? s.html : '')

/** events: [{ t (ms since the request), event }] → what the turn produced. */
export function collectTurn(events) {
  const r = { sessionId: null, kind: 'none', title: null, slides: [], usage: null, firstVisibleMs: null, totalMs: null, error: null, review: null }
  let lastDeltaAt = null
  const live = new Map()
  let deckBlock = null
  let questions = false
  for (const { t, event: e } of events) {
    r.totalMs = t
    if (e.type === 'meta' && e.sessionId != null) r.sessionId = e.sessionId
    else if (e.type === 'deck_stream_start') r.title = e.title ?? r.title
    else if (e.type === 'deck_slide_review') {
      r.review ||= { summary: null, slides: {}, tailMs: null }
      const cur = (r.review.slides[e.index] ||= { state: e.state, fixes: 0 })
      cur.state = e.state
      if (e.state === 'fixed' || e.attempt > 0) cur.fixes = Math.max(cur.fixes, e.attempt || 1)
      if (e.state === 'skipped' && e.reason) cur.reason = e.reason
      // F1 (SlideReview.rejected / condensed) rides on the review events when the engine has it; absent = not measured
      if (e.rejected && typeof e.rejected === 'object') cur.rejected = e.rejected
      if (e.condensed) cur.condensed = true
      // S11: the terminal event carries the vision verdict and the axe-incomplete count; an event without them leaves them absent (never a fake value)
      if (VISION_VERDICTS.includes(e.vision)) cur.vision = e.vision
      if (Number.isInteger(e.contrastIncomplete) && e.contrastIncomplete >= 0) cur.contrastIncomplete = e.contrastIncomplete
    } else if (e.type === 'deck_review_summary') {
      r.review ||= { summary: null, slides: {}, tailMs: null }
      r.review.summary = e.summary
      r.review.tailMs = lastDeltaAt === null ? null : t - lastDeltaAt
    } else if (e.type === 'deck_slide_delta') {
      lastDeltaAt = t
      if (r.firstVisibleMs === null) r.firstVisibleMs = t
    } else if (e.type === 'deck_slide') {
      if (r.firstVisibleMs === null) r.firstVisibleMs = t
      live.set(e.index, e.html)
    } else if (e.type === 'blocks') {
      for (const b of e.blocks || []) {
        if (b?.type === 'deck-html' && Array.isArray(b.slides)) deckBlock = b
        else if (b?.type === 'deck-questions') questions = true
      }
    } else if (e.type === 'usage') r.usage = e.usage
    else if (e.type === 'error') r.error = String(e.error || 'error')
  }
  if (deckBlock) {
    r.kind = 'deck'
    r.slides = deckBlock.slides.map(slideHtml)
    r.title = deckBlock.title ?? r.title
  } else if (live.size) {
    r.kind = 'deck'
    r.slides = [...live.entries()].sort((a, b) => a[0] - b[0]).map(([, h]) => h)
  } else if (questions) r.kind = 'questions'
  return r
}

// ---------------------------------------------------------------------------------------------------------------
// pure: money
// ---------------------------------------------------------------------------------------------------------------

/** The model's list price (server/llm.ts MODELS: sonnet 5.5 is $2 in / $10 out per million tokens). */
export const SONNET_5_5_PRICE = { inPerM: 2, outPerM: 10 }

export function estimateCostUsd(usage, price = SONNET_5_5_PRICE) {
  if (!usage) return 0
  return ((usage.prompt_tokens || 0) * price.inPerM + (usage.completion_tokens || 0) * price.outPerM) / 1e6
}

/**
 * Spend tracker with a hard cap, safe under concurrency: `canStart(est)` RESERVES `est` when it says yes (spent + reserved + est
 * never crosses the cap), and `add(actual, reserved)` settles the reservation to what the deck really cost. A caller that
 * cannot know the actual cost settles with the reservation itself (fail closed).
 */
export class BudgetGuard {
  constructor({ capUsd, safety = 1.5, firstDeckUsd = 2 }) {
    // a cap that is not a finite positive number is no cap: canStart() refuses everything (parseBudget refuses it at the CLI)
    this.capUsd = capUsd
    this.safety = safety
    this.firstDeckUsd = firstDeckUsd
    this.spent = 0
    this.reserved = 0
    this.worst = 0
  }
  add(usd, reservedUsd = 0) {
    this.reserved = Math.max(0, this.reserved - reservedUsd)
    this.spent += usd
    if (usd > this.worst) this.worst = usd
  }
  /** The worst deck so far (the first-deck default before any), times the margin. */
  expected() {
    return (this.worst || this.firstDeckUsd) * this.safety
  }
  canStart(est = this.expected()) {
    if (!(Number.isFinite(this.capUsd) && this.capUsd > 0) || !Number.isFinite(est) || est < 0) return false
    if (this.spent + this.reserved + est > this.capUsd) return false
    this.reserved += est
    return true
  }
  /** What one turn that holds `own` of the reservation may still spend: the cap minus what is spent and what the OTHER in-flight turns reserved. */
  allowance(own = 0) {
    return Math.max(0, this.capUsd - this.spent - (this.reserved - own))
  }
}

/** `--budget`: a finite positive number of US$, anything else is refused (a NaN cap would compare false and let every deck start). */
export function parseBudget(raw) {
  const n = typeof raw === 'number' ? raw : /^\s*\d+(\.\d+)?\s*$/.test(String(raw)) ? Number(raw) : NaN
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--budget must be a finite positive number of US$, got ${JSON.stringify(raw)}`)
  return n
}

/**
 * The limits the bound is computed from. They mirror the app (a test reads both source files and fails on drift): `maxOutTokens` is `maxOut` of the
 * benchmark model in server/llm.ts MODELS (the `max_tokens` of every request), `maxRounds` is MAX_ROUNDS of server/domains/chat/modelToolLoop.ts (requests per
 * turn), `contextTokens` is the most prompt one request can carry (the model's 200 k window: the loop re-sends its growing context every round).
 */
export const MODEL_LIMITS = { maxOutTokens: 32768, maxRounds: 20, contextTokens: 200_000 }

/**
 * The most ONE generation turn can spend (US$), from those limits at list price: every round at a full context and a full output. It is a ceiling no
 * real turn comes near (the biggest frozen deck turn cost a small fraction), and that is the point: a turn is only started when the cap minus what
 * the in-flight turns reserved covers it, so what is in flight cannot cross the cap by construction.
 */
export const TURN_BOUND_USD = MODEL_LIMITS.maxRounds * estimateCostUsd({ prompt_tokens: MODEL_LIMITS.contextTokens, completion_tokens: MODEL_LIMITS.maxOutTokens })

/**
 * Counts one turn's spend while its SSE is read. `usage` events are authoritative (the cost of the usage seen at list price); between them the
 * streamed bytes are a conservative completion-token estimate (1 token per 3 bytes of SSE, JSON overhead included, so it over-counts). `watch`
 * returns true as soon as the turn's cumulative spend (`baseUsd` of the earlier turns of the same deck + this one) reaches `allowanceUsd`:
 * the caller aborts the request there. Pure, so it is unit-tested without a server.
 */
export class TurnMeter {
  constructor({ allowanceUsd, baseUsd = 0, price = SONNET_5_5_PRICE }) {
    this.allowanceUsd = allowanceUsd
    this.baseUsd = baseUsd
    this.price = price
    this.usageUsd = 0
    this.streamBytes = 0
  }
  /** The deck's next turn: what this one cost folds into the base, so one meter follows the whole deck. */
  endTurn() {
    this.baseUsd = this.usd
    this.usageUsd = 0
    this.streamBytes = 0
  }
  get usd() {
    return this.baseUsd + Math.max(this.usageUsd, estimateCostUsd({ prompt_tokens: 0, completion_tokens: Math.ceil(this.streamBytes / 3) }, this.price))
  }
  watch(event, bytes = 0) {
    this.streamBytes += bytes
    if (event?.type === 'usage' && event.usage) this.usageUsd = estimateCostUsd(event.usage, this.price)
    return this.usd >= this.allowanceUsd
  }
}

/**
 * The cap, enforced across ALL in-flight decks (not per turn). Every deck opens a handle (its TurnMeter + the abort of its current request); on every
 * event the gate adds what the settled decks spent (`guard.spent`) to what every in-flight meter has seen, and the moment that total reaches the cap
 * (or one deck passes its own reservation) it aborts EVERY in-flight request. Guarantee: spend never exceeds the cap by more than what was metered
 * before the abort reached the gateway (the events already on the wire; bytes in flight are billed by the gateway, not seen here).
 */
export class CapGate {
  constructor({ capUsd, guard }) {
    this.capUsd = capUsd
    this.guard = guard
    this.active = new Set()
    this.hit = false
  }
  open(meter, ac) {
    const h = { meter, ac }
    this.active.add(h)
    if (this.hit) ac.abort()
    return h
  }
  close(h) {
    this.active.delete(h)
  }
  inflightUsd() {
    let t = 0
    for (const h of this.active) t += h.meter.usd
    return t
  }
  /** true once the cap is reached: the caller stops reading; every in-flight request has already been aborted. */
  watch(h, event, bytes) {
    const own = h.meter.watch(event, bytes)
    if (!this.hit && (own || this.guard.spent + this.inflightUsd() >= this.capUsd)) {
      this.hit = true
      for (const x of this.active) x.ac.abort()
    }
    return this.hit
  }
}

// ---------------------------------------------------------------------------------------------------------------
// pure: the DS snapshot hash and the hand-labelled precision
// ---------------------------------------------------------------------------------------------------------------

const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v)

/** 16 hex chars of sha256 over the key-sorted JSON of the template the engine used. */
export function hashDs(template) {
  return createHash('sha256').update(JSON.stringify(canon(template))).digest('hex').slice(0, 16)
}

/** labels: [{ slide, findings: [{ rule, verdict: 'tp'|'fp', note? }] }] */
export function precisionOf(labels) {
  let tp = 0
  let fp = 0
  const byRule = {}
  const wrong = []
  for (const l of labels) {
    for (const f of l.findings || []) {
      if (f.verdict !== 'tp' && f.verdict !== 'fp') throw new Error(`unlabelled finding ${f.rule} on ${l.slide}`)
      const b = (byRule[f.rule] ||= { tp: 0, fp: 0 })
      b[f.verdict]++
      if (f.verdict === 'tp') tp++
      else {
        fp++
        wrong.push({ slide: l.slide, rule: f.rule, note: f.note || '' })
      }
    }
  }
  const findings = tp + fp
  return { slides: labels.length, findings, tp, fp, precision: findings ? tp / findings : null, byRule, wrong }
}

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** n slides that HAVE findings (precision needs findings to judge), half per DS, round-robin over decks, seeded. */
export function pickLabelSample(slides, n, seed) {
  const rnd = mulberry32(seed)
  const shuffle = (a) => {
    const x = [...a]
    for (let i = x.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1))
      ;[x[i], x[j]] = [x[j], x[i]]
    }
    return x
  }
  const cand = slides.filter((s) => s.findings > 0)
  const dss = [...new Set(cand.map((s) => s.ds))].sort()
  const queues = dss.map((ds) => {
    const byDeck = new Map()
    for (const s of shuffle(cand.filter((c) => c.ds === ds))) {
      if (!byDeck.has(s.deck)) byDeck.set(s.deck, [])
      byDeck.get(s.deck).push(s)
    }
    return shuffle([...byDeck.values()])
  })
  const take = (decks, k) => {
    const out = []
    while (out.length < k && decks.some((d) => d.length)) for (const d of decks) if (d.length && out.length < k) out.push(d.shift())
    return out
  }
  const picked = []
  dss.forEach((_, i) => picked.push(...take(queues[i], Math.floor(n / dss.length) + (i < n % dss.length ? 1 : 0))))
  // a DS short of candidates hands its quota to the others
  for (let i = 0; picked.length < n && i < queues.length; i++) picked.push(...take(queues[i], n - picked.length))
  return picked.slice(0, n)
}

// ---------------------------------------------------------------------------------------------------------------
// pure: the report
// ---------------------------------------------------------------------------------------------------------------

const f1 = (v) => (v === null || v === undefined ? '–' : v.toFixed(1))
const f2 = (v) => (v === null || v === undefined ? '–' : v.toFixed(2))
const sec = (ms) => (ms === null || ms === undefined ? '–' : (ms / 1000).toFixed(1))
const REPORT_ROWS = [
  ['overflow', 'Overflow, combined (text_overflow + text out_of_bounds; the §7.2 bucket; image/SVG bleed is not counted)'],
  ['textOverflow', 'Text overflow'],
  ['outOfBounds', 'Out of bounds (text)'],
  ['emptySlide', 'Empty slide'],
  ['textTooSmall', 'Text too small (blocking)'],
  ['advisoryTextTooSmall', 'Text too small, DS-native (advisory)'],
  ['misalignment', 'Misalignment (misalignment + spacing)'],
  ['overlap', 'Text overlap'],
  ['contrast', 'Contrast violations (axe, blocking)'],
  ['advisoryContrast', 'Contrast, DS-native (advisory)'],
  ['contrastIncomplete', 'Contrast incomplete (axe, goes to vision)'],
  ['fontFallback', 'Font fallback'],
  ['brokenAssets', 'Broken assets'],
  ['inkFallback', 'Text lines without a measured ink box (overlap check conservative there)'],
  ['fallbackSlides', 'Fallback slides (engine last resort)'],
  ['missingSlides', 'Missing slides vs. the brief'],
  ['errors', 'Errors (all rules)'],
]
const TIME_ROWS = [['firstVisibleMs', 'Time to first visible element (s)'], ['totalMs', 'Total generation time (s)']]
const TOKEN_ROWS = [['promptTokens', 'Prompt tokens'], ['completionTokens', 'Completion tokens']]

export function renderReport({ doc, model, generatedAt, sets, cost, precision, contactSheetNotes, comparison, pptxSample, pptxDs }) {
  const L = []
  // `--doc legacy` is the T3 BEFORE baseline; `--doc v2` is the AFTER measurement of the final engine
  L.push(`# Deck visual baseline (${doc === 'v2' ? 'AFTER' : 'BEFORE'})`, '')
  if (comparison) L.push(comparison, '')
  L.push(`- Generated: ${generatedAt}  ·  model: \`${model}\` (default effort)  ·  measured with \`--doc ${doc}\` + \`shared/slideLint\``)
  L.push(`- Decks: ${Object.entries(sets).map(([k, s]) => `${k} ${s.decks.length}`).join(', ')}`)
  for (const [k, s] of Object.entries(sets)) L.push(`- DS \`${k}\` snapshot hash: \`${s.dsHash}\``)
  L.push('- Timing caveats: decks were generated up to 3 at a time (`--concurrency`), so the durations are per-request wall time under that load, not serial throughput. "Time to first visible element" is the first `deck_slide_delta` event reaching the client (paintable sanitized HTML), a proxy: no browser frame was measured.')
  L.push('')
  // the §6 targets come from this set alone: the report does not need `--before`
  const abs = absoluteTargets(sets)
  if (abs.length) {
    L.push('## Targets (§6)', '', '| DS | Target | measured | met |', '|---|---|---|:-:|')
    for (const r of abs) {
      const v = r.id === 'geometry' ? `${r.value} of ${r.of} measured slides with a finding; ${r.findings} findings${r.missing ? `; ${r.missing} expected slides NOT measured` : ''}` : r.id === 'fixCalls' ? (r.value === null ? 'not measured (needs a review run: Tier 2)' : `${f2(r.value)} (${r.n} decks)`) : r.id === 'contentGuard' ? (r.value === null ? 'not measured (needs the engine rejected counts: F1, Tier 2)' : `${r.value} (${r.n} decks)`) : r.id === 'fitMix' ? (r.value ? `clean ${r.value.clean}, fitted ${r.value.fitted}, over_capacity ${r.value.over_capacity}` : 'not measured (`measure --fit`)') : r.id === 'fitTier1' ? (r.value ? `${r.value.cleaned} of ${r.value.withFinding} slides with fit-target findings (untouched slide, 0 slack) clean after the fit (${r.value.pctClean.toFixed(1)}%); ${r.value.residual} residual, ${r.value.residualNotOverCapacity} of them NOT over_capacity; ${r.value.introduced} introduced; ${r.value.residualSlackOnly} slack-only (apart)` : 'not measured (`measure --fit`)') : r.id === 'reviewTail' ? (r.n ? `p95 ${sec(r.value)} s (${r.n} decks)` : 'no review tail recorded') : r.of !== undefined ? `${r.value} of ${r.of}` : String(r.value)
      L.push(`| ${r.ds} | ${r.label} | ${v} | ${r.met === null ? 'not measured' : r.incomplete ? 'NOT MET (incomplete)' : r.met ? 'MET' : 'MISSED'} |`)
    }
    L.push('')
  }
  for (const [ds, set] of Object.entries(sets)) {
    const t1 = tier1Of(set.decks || [])
    if (!t1) continue
    L.push(`## Tier 1: the fit alone, offline (DS \`${ds}\`)`, '', `- ${t1.decks} decks, ${t1.slides} slides re-measured with the fit applied (no model call).`)
    L.push(`- Slides with fit-target findings (text_overflow, out_of_bounds, text_overlap) before the fit: **${t1.withFinding}**; clean after: **${t1.cleaned}** (**${t1.pctClean.toFixed(1)}%**, target >= 95%).`)
    L.push(`- Residual: ${t1.residual}; of those NOT marked \`over_capacity\`: ${t1.residualNotOverCapacity} (must be 0). Findings that appear only after the fit: ${t1.introduced} (must be 0).`)
    L.push(`- Slack-only (no geometry finding on the untouched slide, 0 slack, but the fit does not call it clean because of the no-font-files slack; NOT in the denominator): ${t1.residualSlackOnly}.`)
    const byPrompt = Object.entries(t1.residualByPrompt).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    L.push(`- Residual by prompt: ${byPrompt.length ? byPrompt.map(([id, n]) => `${id} ${n}`).join(', ') : 'none'}.`, '')
  }
  const keys = [...REPORT_ROWS, ...TIME_ROWS, ...TOKEN_ROWS].map((r) => r[0]).concat('adherence', 'slides')
  const stats = Object.fromEntries(Object.entries(sets).map(([k, s]) => [k, setStats(s.decks, keys)]))
  for (const [k, s] of Object.entries(stats)) {
    L.push(`## DS \`${k}\` (${s.decks} decks)`, '')
    L.push(`**Decks with 0 errors: ${f1(s.pctZeroErrors)}%**`, '')
    L.push('| Metric (per deck) | mean | median | p95 | % decks at 0 |', '|---|---:|---:|---:|---:|')
    for (const [key, label] of REPORT_ROWS) L.push(`| ${label} | ${f2(s[key].mean)} | ${f1(s[key].median)} | ${f1(s[key].p95)} | ${f1(s[key].pctZero)}% |`)
    L.push(`| Adherence (token / colour declarations) | ${f2(s.adherence.mean)} | ${f2(s.adherence.median)} | ${f2(s.adherence.p95)} | – |`)
    for (const [key, label] of TIME_ROWS) L.push(`| ${label} | ${sec(s[key].mean)} | ${sec(s[key].median)} | ${sec(s[key].p95)} | – |`)
    for (const [key, label] of TOKEN_ROWS) L.push(`| ${label} | ${Math.round(s[key].mean ?? 0)} | ${Math.round(s[key].median ?? 0)} | ${Math.round(s[key].p95 ?? 0)} | – |`)
    const inc = sets[k].decks.map((d) => d.reviewIncomplete || {})
    const tot = (c) => inc.reduce((a, x) => a + (x[c] || 0), 0)
    // §6 cost and outcome rows: counted from the review events of each deck; `not measured` where the run has no data (offline measure of a run without review / without F1)
    const dk = sets[k].decks
    const known = (f) => dk.map((d) => d[f]).filter((v) => v !== null && v !== undefined)
    const sumKnown = (f) => known(f).reduce((a, v) => a + v, 0)
    const rejTot = {}
    for (const d of dk) for (const [r, n] of Object.entries(d.reviewRejected || {})) rejTot[r] = (rejTot[r] || 0) + n
    const tk = setStats(dk, ['reviewTokens', 'reviewTailMs'])
    const fm = dk.filter((d) => d.fitMix).reduce((a, d) => ({ clean: a.clean + (d.fitMix.clean || 0), fitted: a.fitted + (d.fitMix.fitted || 0), over_capacity: a.over_capacity + (d.fitMix.over_capacity || 0) }), { clean: 0, fitted: 0, over_capacity: 0 })
    L.push('')
    L.push('Review cost and outcome (§6; `not measured` = no data in this run):', '', '| Metric | value |', '|---|---|')
    L.push(`| Fit outcome mix | ${dk.some((d) => d.fitMix) ? `clean ${fm.clean}, fitted ${fm.fitted}, over_capacity ${fm.over_capacity}` : 'not measured'} |`)
    L.push(`| Condensed (slides) | ${known('reviewCondensed').length ? sumKnown('reviewCondensed') : 'not measured'} |`)
    L.push(`| Rejected by reason | ${known('reviewRejected').length ? Object.entries(rejTot).map(([r, n]) => `${r} ${n}`).join(', ') || 'none' : 'not measured'} |`)
    L.push(`| Review tokens per deck (mean / p95) | ${tk.reviewTokens.n && tk.reviewTokens.mean > 0 ? `${Math.round(tk.reviewTokens.mean)} / ${Math.round(tk.reviewTokens.p95)}` : 'not measured'} |`)
    L.push(`| Review tail p50 / p95 (s) | ${tk.reviewTailMs.n ? `${sec(tk.reviewTailMs.median)} / ${sec(tk.reviewTailMs.p95)}` : 'not measured'} |`, '')
    L.push('Review incomplete by cause (always on, counted from the measured slides; `skipped` from the review summary):', '', '| Review incomplete: geometry | contrast | contrast unverified | asset | skipped | decks incomplete |', '|---:|---:|---:|---:|---:|---:|')
    L.push(`| ${tot('geometry')} | ${tot('contrast')} | ${tot('contrast_unverified')} | ${tot('asset')} | ${tot('skipped')} | ${sets[k].decks.filter((d) => d.reviewIncompleteDeck).length} of ${sets[k].decks.length} |`, '')
    // S11/H1: axe-incomplete contrast the vision pass resolved is reported, never counted as incomplete; vision failures are shown, `not measured` when the run has no verdicts
    L.push(`Contrast by vision (axe-incomplete slides the vision pass verified, not incomplete): ${tot('contrast_by_vision')}`, '')
    L.push(`Vision failed (slides whose vision call or reply broke; not a pass): ${known('reviewVisionFailed').length ? sumKnown('reviewVisionFailed') : 'not measured'}`, '')
  }
  L.push('## Per deck', '', '| DS | prompt | run | slides | overflow | oob | empty | too small | misalign | overlap | contrast | font | assets | fallback | incomplete | advisory | adherence | first (s) | total (s) | tokens in/out |', '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|')
  for (const [k, s] of Object.entries(sets)) {
    for (const d of s.decks) {
      L.push(`| ${k} | ${d.id} | ${d.run} | ${d.slides} | ${d.overflow} | ${d.outOfBounds ?? 0} | ${d.emptySlide ?? 0} | ${d.textTooSmall ?? 0} | ${d.misalignment} | ${d.overlap} | ${d.contrast} | ${d.fontFallback} | ${d.brokenAssets} | ${d.fallbackSlides} | ${d.reviewIncomplete?.total ?? 0} | ${(d.advisoryContrast ?? 0) + (d.advisoryTextTooSmall ?? 0)} / ${d.reviewAdvisory ?? 'n/m'} | ${f2(d.adherence)} | ${sec(d.firstVisibleMs)} | ${sec(d.totalMs)} | ${d.promptTokens}/${d.completionTokens} |`)
    }
  }
  L.push('')
  if (cost) {
    L.push('## Tokens and cost', '')
    L.push(`- Prompt tokens: ${cost.promptTokens}  ·  completion tokens: ${cost.completionTokens}`)
    L.push(`- Billed (local usage_ledger, every call of the turn incl. intent classifier): **US$ ${Number(cost.usd).toFixed(2)}**`)
    L.push(`- Estimate from the deck usage events at list price: US$ ${Number(cost.estimatedUsd).toFixed(2)}  ·  cap US$ ${cost.capUsd}`)
    L.push(`- Hard cap: ${cost.stoppedAtCap ? '**stopped_at_cap**: every in-flight request was aborted when cumulative spend reached the cap (nothing from those decks is frozen)' : 'not reached'}. A turn starts only if the cap minus the in-flight reservations covers its bound (from the model limits); spend never exceeds the cap by more than what was metered before the abort reached the gateway. Overrun past the cap: US$ ${Number(cost.overCapUsd || 0).toFixed(2)}${cost.overCapUsd ? ' (metered before the abort; recorded as overCapUsd, never hidden)' : ''}.`, '')
  }
  if (precision) {
    L.push('## Checker precision (hand-labelled)', '')
    L.push(`Checker precision: ${precision.precision === null ? '–' : (precision.precision * 100).toFixed(1) + '%'} (${precision.tp} correct of ${precision.findings} findings on ${precision.slides} slides; target ≥ 90%)`, '')
    L.push('| Rule | correct | wrong |', '|---|---:|---:|')
    for (const [r, b] of Object.entries(precision.byRule).sort()) L.push(`| ${r} | ${b.tp} | ${b.fp} |`)
    L.push('')
    if (precision.wrong.length) {
      L.push('Wrong findings:', '')
      for (const w of precision.wrong) L.push(`- \`${w.slide}\` ${w.rule}: ${w.note || '(no note)'}`)
      L.push('')
    }
  }
  const sample = pptxSample || pptxRasterSample(sets, 10)
  const missingDs = pptxSampleMissing(sets, pptxDs || IN_REPO_DS)
  if (sample.length || missingDs.length) {
    L.push('## .pptx raster sample', '', 'Export these decks to `.pptx`, rasterise each with `scripts/pptx-to-png.sh` (macOS, PowerPoint) and compare it with its HTML contact sheet (the export is a second render surface):', '')
    for (const d of sample) L.push(`- \`${d.ds}/${d.id}-r${d.run}\``)
    if (missingDs.length) L.push('', `**Sample unavailable for ${missingDs.map((d) => `\`${d}\``).join(', ')}: no decks of that in-repo DS in this run** (the local-only corporate DS is never substituted).`)
    L.push('')
  }
  if (contactSheetNotes) L.push('## Contact sheets (looked at)', '', contactSheetNotes, '')
  return L.join('\n')
}

// ---------------------------------------------------------------------------------------------------------------
// CLI half: only when this file is the entry point
// ---------------------------------------------------------------------------------------------------------------

const HERE = fileURLToPath(new URL('.', import.meta.url))
export const MODEL = 'databricks-claude-sonnet-5-5'
const FOLLOW_UP = 'Decida por mim em todas as perguntas e gere agora o deck completo, sem mais perguntas. / Decide for me on every question and generate the complete deck now, no more questions.'

function arg(argv, name, def) {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : def
}
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const writeJson = (p, v) => writeFileSync(p, JSON.stringify(v, null, 2))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let tokenCache = { at: 0, value: '' }
/** The user's bearer from the CLI profile, cached for 10 min. Never printed or written. */
function bearer(profile) {
  if (Date.now() - tokenCache.at < 10 * 60_000 && tokenCache.value) return tokenCache.value
  const r = spawnSync('databricks', ['auth', 'token', '-p', profile, '-o', 'json'], { encoding: 'utf8' })
  const tok = r.status === 0 ? JSON.parse(r.stdout).access_token : ''
  if (!tok) throw new Error(`no token from profile ${profile}`)
  tokenCache = { at: Date.now(), value: tok }
  return tok
}

async function api(server, profile, email, method, path, body) {
  const res = await fetch(`${server}${path}`, {
    method,
    headers: { 'x-forwarded-email': email, 'x-forwarded-access-token': bearer(profile), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : {}
}

function walk(root) {
  const out = []
  for (const name of readdirSync(root)) {
    if (name === '.DS_Store' || name === 'uploads') continue
    const full = join(root, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else out.push(full)
  }
  return out
}

async function importDs(dir) {
  const { importDesignSystemBundle } = await import('../client/src/lib/dsImport.ts')
  const entries = walk(dir).map((full) => ({
    path: relative(dir, full).split('\\').join('/'),
    text: async () => readFileSync(full, 'utf8'),
    bytes: async () => new Uint8Array(readFileSync(full)),
  }))
  return importDesignSystemBundle(entries, { onProgress: () => {} })
}

/** One /api/chat turn as SSE → { events (timed), error }. A stream that breaks keeps what it already delivered (session id, usage). */
async function turn(server, profile, email, payload, signalMs = 15 * 60_000, watch = null, ac = new AbortController()) {
  const form = new FormData()
  form.set('payload', JSON.stringify(payload))
  const t0 = Date.now()
  const events = []
  let capStop = false
  try {
    const res = await fetch(`${server}/api/chat`, {
      method: 'POST',
      headers: { 'x-forwarded-email': email, 'x-forwarded-access-token': bearer(profile) },
      body: form,
      signal: AbortSignal.any([AbortSignal.timeout(signalMs), ac.signal]),
    })
    if (!res.ok || !res.body) throw new Error(`/api/chat → ${res.status} ${(await res.text()).slice(0, 200)}`)
    const { sseData } = await import('../shared/sse.ts')
    const dec = new TextDecoder()
    let buf = ''
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true })
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const data = sseData(block)
        if (data === null) continue
        let ev
        try {
          ev = JSON.parse(data)
        } catch {
          continue
        }
        events.push({ t: Date.now() - t0, event: ev })
        // the meter sees every event as it arrives: the turn is cut the moment its cumulative spend reaches the allowance
        if (watch && watch(ev, block.length + 2)) {
          capStop = true
          return { events, error: 'stopped: the turn reached the budget cap', capStop }
        }
      }
    }
    return { events, error: null, capStop }
  } catch (e) {
    // the shared controller was aborted by the cap gate (another deck reached it): this request is cut too
    return { events, error: String(e.message || e), at: Date.now() - t0, capStop: capStop || (watch !== null && ac.signal.aborted && e?.name !== 'TimeoutError') }
  }
}

async function ledgerSum(pool, sessionId, email) {
  if (!pool || sessionId == null) return null
  const r = await pool.query('SELECT COALESCE(SUM(cost_usd),0)::float AS usd, COUNT(*) FILTER (WHERE cost_usd IS NULL)::int AS unpriced FROM usage_ledger WHERE session_id = $1 AND user_email = $2', [sessionId, email])
  // the share the visual review spent (kind `deck_review`), apart from the turn's own calls
  const k = await pool.query("SELECT COALESCE(SUM(cost_usd),0)::float AS usd, COALESCE(SUM(prompt_tokens),0)::int AS prompt_tokens, COALESCE(SUM(completion_tokens),0)::int AS completion_tokens FROM usage_ledger WHERE session_id = $1 AND user_email = $2 AND kind = 'deck_review'", [sessionId, email])
  return { ...r.rows[0], review: k.rows[0] }
}

async function generate(argv) {
  const server = arg(argv, 'server')
  const dsDir = arg(argv, 'ds-dir')
  const ds = arg(argv, 'ds')
  const out = resolve(arg(argv, 'out'))
  const runs = Number(arg(argv, 'runs', '3'))
  const profile = arg(argv, 'profile', 'fe-vm-lojinha-do-tio-pedro')
  const email = arg(argv, 'email', process.env.DATABRICKS_USER_EMAIL || 'baseline@local.test')
  const cap = parseBudget(arg(argv, 'budget', String(DEFAULT_CAP_USD)))
  const conc = Number(arg(argv, 'concurrency', '3'))
  const only = (arg(argv, 'only', '') || '').split(',').filter(Boolean)
  if (!server || !dsDir || !ds || !argv.includes('--out')) throw new Error('usage: generate --server URL --ds-dir DIR --ds NAME --out DIR [--runs 3] [--only ids] [--budget 150] [--concurrency 3] [--profile P]')
  const prompts = readJson(join(HERE, 'fixtures/deck-baseline/prompts.json')).filter((p) => !only.length || only.includes(p.id))
  const dsOut = join(out, ds)
  mkdirSync(dsOut, { recursive: true })

  // the DS: import the bundle with the app's own importer, store it, select it, and freeze what the render bundle returns
  let tplFile = join(dsOut, 'template.json')
  let template
  if (existsSync(tplFile)) template = readJson(tplFile)
  else {
    const patch = await importDs(dsDir)
    delete patch._importReport
    const { template: created } = await api(server, profile, email, 'POST', '/api/deck-templates', { ...patch, name: `baseline-${ds}` })
    await api(server, profile, email, 'POST', `/api/deck-templates/${created.id}/select`, {})
    template = (await api(server, profile, email, 'GET', '/api/deck-templates/selected')).template
    writeJson(tplFile, template)
  }
  const dsHash = hashDs(template)
  writeJson(join(dsOut, 'ds.json'), { ds, dsHash, source: dsDir.startsWith('/') ? dsDir.split('/').slice(-2).join('/') : dsDir, name: template.name })
  // make sure THIS ds is the selected one (a resumed run, or the other DS ran in between)
  const list = (await api(server, profile, email, 'GET', '/api/deck-templates')).templates || []
  const mine = list.find((t) => t.name === `baseline-${ds}`)
  if (!mine) throw new Error(`template baseline-${ds} is not in the server (delete ${tplFile} to re-import)`)
  await api(server, profile, email, 'POST', `/api/deck-templates/${mine.id}/select`, {})

  let pool = null
  try {
    const pg = await import('pg')
    pool = new pg.default.Pool({ max: 2 })
    await pool.query('SELECT 1')
  } catch (e) {
    console.error('no ledger access: the cap runs on list-price token estimates (an upper bound) and on the full reservation for a deck with no usage seen:', e.message)
    pool = null
  }
  const guard = new BudgetGuard({ capUsd: cap })
  const gate = new CapGate({ capUsd: cap, guard })  // cap: parseBudget already refused anything but a finite positive number
  const costFile = join(out, 'cost.json')
  const costs = existsSync(costFile) ? readJson(costFile) : { decks: {} }
  costs.capUsd = cap
  for (const c of Object.values(costs.decks)) guard.add(c.usd + (c.overCapUsd || 0))

  const jobs = []
  for (let run = 1; run <= runs; run++) for (const p of prompts) jobs.push({ p, run, file: join(dsOut, `${p.id}-r${run}.json`) })
  const todo = jobs.filter((j) => !existsSync(j.file))
  console.error(`[${ds}] ${jobs.length - todo.length} decks already frozen, ${todo.length} to generate (spent so far US$ ${guard.spent.toFixed(2)} of ${cap})`)
  let stopped = false
  const worker = async () => {
    while (todo.length && !stopped) {
      // reserve BEFORE the deck starts: the larger of the learned estimate and the conservative per-turn bound, so what is in flight can never cross the cap
      const reserve = Math.max(guard.expected(), TURN_BOUND_USD)
      if (!guard.canStart(reserve)) {
        stopped = true
        console.error(`[${ds}] STOP: spent ${guard.spent.toFixed(2)} + in flight ${guard.reserved.toFixed(2)} + expected ${reserve.toFixed(2)} would cross the US$ ${cap} cap`)
        return
      }
      const job = todo.shift()
      const { p, run } = job
      const tag = `${ds}/${p.id}-r${run}`
      let sessionId = null
      let followups = 0
      const usage = { prompt_tokens: 0, completion_tokens: 0 }
      let usageSeen = false
      let t
      let capStop = false
      let meterUsd = 0
      let reserved = reserve
      const allowance = guard.allowance(reserve)
      const ac = new AbortController()
      const meter = new TurnMeter({ allowanceUsd: reserve })
      const handle = gate.open(meter, ac)
      const watch = (e, b) => gate.watch(handle, e, b)
      try {
        const acc = (u) => {
          if (!u) return
          usageSeen = true
          usage.prompt_tokens += u.prompt_tokens || 0
          usage.completion_tokens += u.completion_tokens || 0
        }
        const first = await turn(server, profile, email, { prompt: p.prompt, model: MODEL, temperature: 0.7 }, undefined, watch, ac)
        capStop = first.capStop
        meterUsd = meter.usd
        t = collectTurn(first.events)
        if (first.error && !t.error) t.error = first.error
        sessionId = t.sessionId
        acc(t.usage)
        if (t.kind === 'questions' && sessionId != null && !first.error) {
          followups = 1
          // the follow-up is a second turn with its own bound: it starts only if the cap still covers it
          meter.endTurn()
          if (!guard.canStart(TURN_BOUND_USD)) throw Object.assign(new Error('stopped: no budget left for the follow-up turn'), { capStop: true })
          reserved += TURN_BOUND_USD
          meter.allowanceUsd = meter.baseUsd + TURN_BOUND_USD
          const more = await turn(server, profile, email, { prompt: FOLLOW_UP, sessionId, model: MODEL, temperature: 0.7 }, undefined, watch, ac)
          capStop = more.capStop
          meterUsd = meter.usd
          const t2 = collectTurn(more.events)
          if (more.error && !t2.error) t2.error = more.error
          acc(t2.usage)
          t = { ...t2, firstVisibleMs: t.firstVisibleMs ?? (t2.firstVisibleMs === null ? null : t.totalMs + t2.firstVisibleMs), totalMs: t.totalMs + (t2.totalMs ?? 0) }
        }
      } catch (e) {
        if (e?.capStop) capStop = true
        t = { kind: 'none', slides: [], title: null, error: String(e.message || e), firstVisibleMs: null, totalMs: null }
      }
      gate.close(handle)
      meterUsd = Math.max(meterUsd, meter.usd)
      if (gate.hit) capStop = true
      // billed cost: the ledger when it answers, never less than the list-price estimate of the usage seen. When nothing is known
      // about what the gateway billed (no usage event and no ledger rows) the whole reservation is charged: fail closed.
      const led = await ledgerSum(pool, sessionId, email).catch(() => null)
      const est = estimateCostUsd(usage)
      let usd = Math.max(led?.usd || 0, est)
      const unknown = !usageSeen && !(led && led.usd > 0)
      if (unknown && !capStop) usd = Math.max(usd, reserved)
      // a turn cut at the cap: what it was seen to spend counts, never more than its allowance; the excess it reported past it is recorded apart (overCapUsd), never hidden
      usd = Math.max(usd, meterUsd)
      let overCapUsd = 0
      if (capStop && usd > allowance) {
        overCapUsd = usd - allowance
        usd = allowance
      }
      guard.add(usd + overCapUsd, reserved)
      if (capStop) {
        stopped = true
        for (const x of gate.active) x.ac.abort()
        costs.stoppedAtCap = true
      }
      costs.overCapUsd = Math.max(0, guard.spent - cap)
      costs.decks[`${ds}/${p.id}-r${run}`] = { usd, ...(capStop ? { stoppedAtCap: true, overCapUsd } : {}), reviewUsd: led?.review?.usd ?? null, ledgerUsd: led?.usd ?? null, unpriced: led?.unpriced ?? null, estimatedUsd: est, chargedReservation: unknown, ledger: !!pool }
      writeJson(costFile, costs)
      const deck = {
        id: p.id, run, ds, dsHash, model: MODEL, lang: p.lang, prompt: p.prompt, expectedSlides: p.slides, sessionId,
        kind: t.kind, title: t.title, slides: t.slides, followups, error: t.error,
        timings: { firstVisibleMs: t.firstVisibleMs, totalMs: t.totalMs }, usage, review: t.review ?? null, reviewUsage: led?.review ?? null, generatedAt: new Date().toISOString(),
      }
      // a failed or empty turn is frozen as an attempt, never silently retried: the report counts it. A turn cut at the cap is NOT frozen:
      // it is partial, and a re-run with a larger --budget redoes it.
      if (!capStop) writeJson(job.file, deck)
      console.error(`[${tag}] ${t.kind} ${t.slides.length}/${p.slides} slides${t.error ? ' ERROR ' + t.error.slice(0, 80) : ''} · ${sec(t.totalMs)}s · US$ ${usd.toFixed(2)} (total ${guard.spent.toFixed(2)})`)
    }
  }
  await Promise.all(Array.from({ length: conc }, async (_, i) => { await sleep(i * 1500); await worker() }))
  await pool?.end()
  console.error(`[${ds}] done${stopped ? ' (STOPPED at the cap)' : ''}; spent US$ ${guard.spent.toFixed(2)}${guard.spent > cap ? ` (US$ ${(guard.spent - cap).toFixed(2)} over the cap, recorded as overCapUsd)` : ''}`)
  writeJson(costFile, costs)
  if (stopped) process.exitCode = 3
}

function loadDecks(inDir) {
  const sets = {}
  for (const ds of readdirSync(inDir).sort()) {
    const dir = join(inDir, ds)
    if (!statSync(dir).isDirectory() || !existsSync(join(dir, 'ds.json'))) continue
    const meta = readJson(join(dir, 'ds.json'))
    const decks = readdirSync(dir).filter((f) => /-r\d+\.json$/.test(f)).sort().map((f) => ({ file: f, ...readJson(join(dir, f)) }))
    sets[ds] = { meta, template: readJson(join(dir, 'template.json')), decks }
  }
  return sets
}

/**
 * `measure --fit` (F5b): the deterministic fit of `shared/slideFit` run on every mounted slide BEFORE the final lint and PNG, so the report
 * measures the same frozen HTML after the fit (the A/B design). 0 tokens, offline. Fails closed: when `shared/slideFit` cannot be loaded the
 * flag throws, it never silently measures without the fit. `importer` is injectable for the test.
 * Returns { fitLoop(raw, tpl, paint, page, onFirstPaint) → { fit: FitResult, html? } }: `html` is the slide with the fit's patch applied (`applyFitPatch`), undefined when nothing changed.
 */
export async function loadFitHook(importer = (p) => import(p)) {
  let mod
  try {
    mod = await importer('../shared/slideFit/index.ts')
  } catch (e) {
    throw new Error(`measure --fit needs shared/slideFit (F3) and it could not be loaded: ${e?.message || e}`)
  }
  for (const k of ['fitInPage', 'applyFitPatch', 'stampForFit']) {
    if (typeof mod?.[k] !== 'function') throw new Error(`measure --fit needs shared/slideFit (F3): \`${k}\` is missing`)
  }
  const MAX_FIT_PASSES = 2
  return {
    /**
     * MIRRORS `fitLoop` of server/slideRender/chromiumHost.ts (F4), in the same order: stamp, paint (charts resolved, then mounted), fit in the page, merge the patch;
     * when the fit set a chart box (`data-h`) the in-page measurement only approximated the redraw, so the FITTED html is painted again through the real chart
     * resolver and the fit runs once more on it (at most 2 passes). The outcome is the last pass's, with `before` kept from the first. Not imported: that module
     * needs the server (logger, pool) and F4 is not merged. `onFirstPaint` runs once, on the untouched slide, before any fit (the pre-fit lint).
     */
    fitLoop: async (raw, tpl, paint, page, onFirstPaint) => {
      // the DS ships no font files: the page measures in a fallback font, so the fit keeps the slack the host would (FitOptions.slackPx)
      const fitOpts = { slackPx: (tpl.fontAssets || []).length ? 0 : 24, dsFloorPx: (await import('../shared/slideLint/index.ts')).dsBaselineOf(tpl).floorPx }
      let cur = raw
      let acc = null
      let changed = false
      let settled = false
      for (let pass = 0; pass < MAX_FIT_PASSES && !settled; pass++) {
        const stamped = mod.stampForFit(cur)
        await paint(stamped)
        if (pass === 0 && onFirstPaint) await onFirstPaint()
        const r = await mod.fitInPage(page, fitOpts)
        settled = !setsChartBox(r.patch)
        let merged = r
        if (acc) {
          const scale = Math.round(acc.scale * r.scale * 1000) / 1000
          const outcome = r.outcome === 'over_capacity' ? 'over_capacity' : changed || r.patch.length ? 'fitted' : 'clean'
          merged = { scale, outcome, steps: acc.steps + r.steps, before: acc.before, after: r.after, patch: r.patch.length ? r.patch : acc.patch }
        }
        cur = mod.applyFitPatch(stamped, r.patch.length ? merged : { ...r, patch: [] })
        if (r.patch.length) changed = true
        acc = merged
      }
      if (!settled) await paint(cur)
      return { fit: acc, html: changed ? cur : undefined }
    },
  }
}

async function measure(argv) {
  const inDir = resolve(arg(argv, 'in'))
  const doc = arg(argv, 'doc', 'legacy')
  if (doc !== 'legacy' && doc !== 'v2') throw new Error('--doc legacy|v2')
  const fitHook = argv.includes('--fit') ? await loadFitHook() : null
  const outDir = resolve(arg(argv, 'out', inDir))
  const { chromium } = await import('@playwright/test')
  const { buildSlideDocument } = await import('../shared/slideDocument.ts')
  const { lintInPage, dsBaselineOf } = await import('../shared/slideLint/index.ts')
  const { resolveDeckCharts } = await import('../shared/deckChartPlaceholders.ts')
  const { renderChartSvg } = await import('../shared/chart/svg.ts')
  const { chartThemeFromTemplate } = await import('../shared/chart/theme.ts')
  const { DEFAULT_CHART_STRINGS } = await import('../shared/chart/describe.ts')
  const sets = loadDecks(inDir)
  let browser
  try {
    browser = await chromium.launch()
  } catch {
    browser = await chromium.launch({ channel: 'chrome' })
  }
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, serviceWorkers: 'block' })
  const result = { doc, measuredAt: new Date().toISOString(), sets: {} }
  const sheetPage = await ctx.newPage()
  try {
    for (const [ds, set] of Object.entries(sets)) {
      const tpl = set.template
      // the DS's own baseline (shared/slideLint/dsBaseline.ts): its smallest text and its palette are the brand's, so findings on them are advisory, reported apart. `--no-ds-baseline`: strict, as before
      const dsBaseline = argv.includes('--no-ds-baseline') ? undefined : dsBaselineOf(tpl)
      const fonts = [...new Set([...(tpl.fontAssets || []).map((f) => f.family), tpl.headingFont, tpl.bodyFont].filter(Boolean))]
      const theme = chartThemeFromTemplate(tpl)
      const decksOut = []
      for (const deck of set.decks) {
        const slidesDir = join(outDir, 'slides', ds, `${deck.id}-r${deck.run}`)
        mkdirSync(slidesDir, { recursive: true })
        const per = []
        for (let i = 0; i < deck.slides.length; i++) {
          const raw = deck.slides[i]
          const page = await ctx.newPage()
          const paint = async (src) => {
            const html = resolveDeckCharts(src, theme, { render: (s, c) => renderChartSvg(s, c), strings: DEFAULT_CHART_STRINGS, locale: deck.lang || 'pt' })
            await page.setContent(buildSlideDocument(html, tpl, { version: doc === 'v2' ? 2 : 1, mode: 'check' }), { waitUntil: 'load' })
            await page.evaluate('document.fonts.ready.then(() => true)')
          }
          try {
            let pre = null
            const fitted = fitHook
              ? await fitHook.fitLoop(raw, tpl, paint, page, async () => {
                // the untouched slide, measured with 0 slack: the only honest "had a geometry finding" (the fit's own score also counts its slack)
                pre = fitTargetsOf(slideMetrics(await lintInPage(page, { dsFontFamilies: fonts, ...(dsBaseline ? { dsBaseline } : {}) })))
              })
              : (await paint(raw), null)
            const rep = await lintInPage(page, { dsFontFamilies: fonts, ...(dsBaseline ? { dsBaseline } : {}) })
            const png = join(slidesDir, `${i + 1}.png`)
            await page.screenshot({ path: png, clip: { x: 0, y: 0, width: 1280, height: 720 } })
            if (fitted?.html) writeFileSync(join(slidesDir, `${i + 1}.fitted.html`), fitted.html)
            per.push({ html: raw, m: slideMetrics(rep), ...(fitted?.fit ? { fit: { outcome: fitted.fit.outcome, scale: fitted.fit.scale, steps: fitted.fit.steps, before: fitted.fit.before, after: fitted.fit.after, pre } } : {}), findings: rep.findings, png: relative(outDir, png) })
          } finally {
            await page.close()
          }
        }
        // contact sheet: a grid of the deck's slides with the finding counts under each
        const sheetDir = join(outDir, 'contact', ds)
        mkdirSync(sheetDir, { recursive: true })
        const sheet = join(sheetDir, `${deck.id}-r${deck.run}.png`)
        if (per.length) {
          const cols = per.length > 6 ? 4 : per.length > 3 ? 3 : 2
          const cells = per.map((s, i) => `<figure><img src="data:image/png;base64,${readFileSync(join(outDir, s.png)).toString('base64')}"><figcaption>${i + 1} · ${s.findings.length ? s.findings.map((f) => f.rule).join(', ') : 'clean'}</figcaption></figure>`).join('')
          await sheetPage.setViewportSize({ width: cols * 440 + 20, height: 400 })
          await sheetPage.setContent(`<style>body{margin:10px;font:12px system-ui;background:#eee}main{display:grid;grid-template-columns:repeat(${cols},430px);gap:10px}img{width:430px;height:242px;display:block;border:1px solid #999}figcaption{padding:2px 0;color:#222}</style><main>${cells}</main>`)
          await sheetPage.screenshot({ path: sheet, fullPage: true })
        }
        decksOut.push({
          id: deck.id, run: deck.run, ds, kind: deck.kind, error: deck.error, followups: deck.followups,
          ...deckMetrics(per, { expectedSlides: deck.expectedSlides, timings: deck.timings, usage: deck.usage, review: deck.review, reviewUsage: deck.reviewUsage }),
          contactSheet: relative(outDir, sheet),
          perSlide: per.map((s, i) => ({ index: i + 1, png: s.png, metrics: s.m, findings: s.findings, ...(s.fit ? { fit: s.fit } : {}) })),
        })
        console.error(`[${ds}/${deck.id}-r${deck.run}] ${per.length} slides, errors ${decksOut.at(-1).errors}`)
      }
      result.sets[ds] = { dsHash: set.meta.dsHash, decks: decksOut }
    }
  } finally {
    await browser.close()
  }
  mkdirSync(outDir, { recursive: true })
  writeJson(join(outDir, 'report.json'), result)
  writeReport(outDir, inDir, arg(argv, 'notes'), arg(argv, 'before'), arg(argv, 'pptx-ds'))
}

function writeReport(outDir, inDir, notesFile, beforeDir, pptxDs) {
  const res = readJson(join(outDir, 'report.json'))
  const costs = existsSync(join(inDir, 'cost.json')) ? readJson(join(inDir, 'cost.json')) : null
  let cost = null
  if (costs) {
    const all = Object.values(costs.decks)
    const decks = Object.values(res.sets).flatMap((s) => s.decks)
    cost = {
      usd: all.reduce((a, c) => a + (c.ledgerUsd ?? c.usd), 0),
      estimatedUsd: all.reduce((a, c) => a + c.estimatedUsd, 0),
      capUsd: benchmarkCapUsd(costs),
      stoppedAtCap: !!costs.stoppedAtCap,
      overCapUsd: costs.overCapUsd || 0,
      promptTokens: decks.reduce((a, d) => a + d.promptTokens, 0),
      completionTokens: decks.reduce((a, d) => a + d.completionTokens, 0),
    }
  }
  const labels = existsSync(join(outDir, 'labels.json')) ? readJson(join(outDir, 'labels.json')) : null
  const precision = labels ? precisionOf(labels.slides) : null
  const notes = notesFile && existsSync(notesFile) ? readFileSync(notesFile, 'utf8') : ''
  // AFTER report: the §7.2 targets table against the BEFORE measurement is part of the report itself
  const beforeFile = beforeDir ? join(resolve(beforeDir), 'report.json') : null
  const comparison = beforeFile && existsSync(beforeFile) ? renderComparison(readJson(beforeFile).sets, res.sets).replace(/^## /gm, '### ').replace(/^# /m, '## ') : ''
  const md = renderReport({ doc: res.doc, model: MODEL, generatedAt: res.measuredAt, sets: res.sets, cost, precision, contactSheetNotes: notes, comparison, pptxDs: pptxDs ? pptxDs.split(',') : undefined, pptxSample: pptxRasterSample(res.sets, 10, pptxDs ? pptxDs.split(',') : IN_REPO_DS) })
  writeFileSync(join(outDir, 'report.md'), md)
  console.error(`wrote ${join(outDir, 'report.md')}`)
}

const fv = (v, d = 2) => (v === null || v === undefined ? '–' : Number(v).toFixed(d))
const cell = (o) => Object.entries(o || {}).map(([k, v]) => `${k} ${k === 'median' || k === 'p95' ? sec(v) + ' s' : typeof v === 'number' ? fv(v) : v}`).join(', ') || '–'

/** BEFORE/AFTER markdown: the targets table per DS, then the review outcome counts and skip reasons per DS (AFTER). */
export function renderComparison(before, after) {
  const L = ['# Deck visual review: BEFORE vs AFTER (§7.2)', '']
  const rows = compareSets(before, after)
  for (const ds of Object.keys(after)) {
    const mine = rows.filter((r) => r.ds === ds)
    L.push(`## DS \`${ds}\``, '', '| Target | BEFORE | AFTER | met | note |', '|---|---|---|:-:|---|')
    for (const r of mine) {
      const b = r.id === 'noRegression' ? cell(r.before) : cell(r.before)
      L.push(`| ${r.label} | ${b} | ${cell(r.after)} | ${r.met ? 'MET' : 'MISSED'} | ${r.measurable ? '' : 'baseline too low to measure this target'} |`)
    }
    const decks = after[ds].decks
    const out = {}
    const reasons = {}
    for (const d of decks) {
      out[d.reviewOutcome || 'no review'] = (out[d.reviewOutcome || 'no review'] || 0) + 1
      for (const [k, n] of Object.entries(d.reviewSkipReasons || {})) reasons[k] = (reasons[k] || 0) + n
    }
    L.push('', `Review outcomes (decks): ${Object.entries(out).map(([k, n]) => `${k} ${n}`).join(', ')}. Skipped slides by reason: ${Object.entries(reasons).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}.`, '')
  }
  return L.join('\n')
}

function compare(argv) {
  const b = readJson(join(resolve(arg(argv, 'before')), 'report.json')).sets
  const a = readJson(join(resolve(arg(argv, 'after')), 'report.json')).sets
  const md = renderComparison(b, a)
  writeFileSync(join(resolve(arg(argv, 'after')), 'compare.md'), md)
  console.error(md)
}

function sample(argv) {
  const dir = resolve(arg(argv, 'in'))
  const n = Number(arg(argv, 'n', '30'))
  const seed = Number(arg(argv, 'seed', '7'))
  const res = readJson(join(dir, 'report.json'))
  const slides = []
  for (const [ds, set] of Object.entries(res.sets)) {
    for (const d of set.decks) for (const s of d.perSlide) slides.push({ ds, deck: `${d.id}-r${d.run}`, index: s.index, findings: s.findings.length, png: s.png, list: s.findings })
  }
  const picked = pickLabelSample(slides, n, seed)
  writeJson(join(dir, 'labels.json'), {
    seed,
    instructions: 'For every finding set verdict to "tp" (the finding is real and visible on the slide PNG) or "fp" (not a real defect), with a note for each fp.',
    slides: picked.map((s) => ({
      slide: `${s.ds}/${s.deck}/${s.index}`,
      png: s.png,
      findings: s.list.map((f) => ({ rule: f.rule, severity: f.severity, path: f.path, text: f.text || '', box: f.box, detail: f.detail, verdict: null, note: '' })),
    })),
  })
  console.error(`wrote ${join(dir, 'labels.json')} with ${picked.length} slides`)
}

const [cmd, ...rest] = process.argv.slice(2)
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const run = { generate, measure, sample, compare, report: (a) => writeReport(resolve(arg(a, 'in')), resolve(arg(a, 'in')), arg(a, 'notes'), arg(a, 'before'), arg(a, 'pptx-ds')) }[cmd]
  if (!run) {
    console.error('usage: deck-visual-baseline.mjs generate|measure|sample|report (see the header of this file)')
    process.exit(2)
  }
  Promise.resolve(run(rest)).catch((e) => {
    console.error(String(e.stack || e))
    process.exit(1)
  })
}
