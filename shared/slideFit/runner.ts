// Node-side driver of the fit (design-deck-generation §5.2): the search over the scale lattice, one in-page `fitSlide` apply and one
// geometry-only lint per measurement. Deterministic, 0 tokens, and bounded: at most `scales.length` measurements, and the result is
// never worse than scale 1. The page is left painted with the chosen result, so the host's final lint and PNG see the fitted slide.
import { lintSlide } from '../slideLint/lintSlide.ts'
import { score } from '../slideLint/types.ts'
import type { EvaluatingPage } from '../slideLint/runner.ts'
import { fitSlide, type FitSlideArgs } from './fitSlide.ts'
import type { FitOptions, FitPatchEntry, FitProbe, FitResult } from './types.ts'

/** Sources of the two in-page functions, evaluated as `${SCRIPT}(document, args)`. */
export const FIT_SCRIPT = `(${fitSlide.toString()})`
const LINT = `(${lintSlide.toString()})`

export const DEFAULT_SCALES: readonly number[] = [1, 0.94, 0.88, 0.82, 0.76, 0.7, 0.64]
type Target = NonNullable<FitOptions['targets']>[number]
const ALL_TARGETS: Target[] = ['text_overflow', 'out_of_bounds', 'text_overlap']

/** First is 1, descending, each in (0, 1]; anything else is dropped. Nothing usable falls back to the defaults. */
export function sanitizeScales(s: unknown): number[] {
  const ok = Array.isArray(s) ? s.filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0 && x <= 1) : []
  const out = [...new Set([1, ...ok])].sort((a, b) => b - a)
  return ok.length ? out : [...DEFAULT_SCALES]
}

const num = (v: unknown, d: number, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d)

type Charts = boolean | 'width'
interface Measured { idx: number; charts: Charts; score: number; entries?: FitPatchEntry[] }

export async function fitInPage(page: EvaluatingPage, opts: FitOptions = {}): Promise<FitResult> {
  const scales = sanitizeScales(opts.scales)
  const n = scales.length
  const targets = new Set<string>((Array.isArray(opts.targets) && opts.targets.length ? opts.targets : ALL_TARGETS).filter((t) => ALL_TARGETS.includes(t)))
  const base = { minBodyPx: num(opts.minBodyPx, 18, 1, 200), minTextPx: num(opts.minTextPx, 13, 1, 200), dsFloorPx: num(opts.dsFloorPx, 200, 1, 200), slackPx: num(opts.slackPx, 0, 0, 200) }
  const call = (a: FitSlideArgs) => page.evaluate<FitProbe>(`${FIT_SCRIPT}(document, ${JSON.stringify({ ...base, ...a })})`)
  const lint = async (): Promise<number> => {
    const rep = await page.evaluate<{ findings: Array<{ rule: string; severity: 'error' | 'warn' }> }>(
      `${LINT}(document, ${JSON.stringify({ dsFontFamilies: [], only: [...targets] })})`,
    )
    return score({ findings: rep.findings.filter((f) => targets.has(f.rule)) })
  }

  let steps = 0
  const cands: Measured[] = []
  const measure = async (idx: number, charts: Charts): Promise<{ m: Measured; probe: FitProbe }> => {
    const probe = await call({ mode: 'apply', scale: scales[idx], charts })
    const s = await lint()
    steps++
    return { m: { idx, charts, score: s + probe.slackHits, entries: probe.entries }, probe }
  }

  const cap = await call({ mode: 'capture' })
  const hasCharts = cap.charts > 0

  // 1. the slide as it is
  const raw = (await measure(0, false)).m
  cands.push(raw)
  let chosen: Measured | null = raw.score === 0 ? raw : null

  // 1b. a clean slide still gets its oversized figures sized to their cell (a drawing wider than its cell is a defect even when nothing spills yet): one in-page
  // probe, no lint; only when a figure is oversized is the width-sized slide measured, and it is kept only if it stays clean
  if (chosen && hasCharts && steps < n) {
    const probe = await call({ mode: 'apply', scale: 1, charts: 'width' })
    if (probe.charts > 0) {
      const m = (await measure(0, 'width')).m
      cands.push(m)
      if (m.score === 0) chosen = m
    }
  }

  // 2. chart figures sized to their cell, text untouched
  if (!chosen && hasCharts && steps < n) {
    const probe = await call({ mode: 'apply', scale: 1, charts: true })
    if (probe.charts > 0) {
      const s = await lint()
      steps++
      const m = { idx: 0, charts: true, score: s + probe.slackHits }
      cands.push(m)
      if (m.score === 0) chosen = m
    }
  }

  // 3. the largest clean scale of the lattice (binary search, text and charts)
  if (!chosen) {
    let lo = 1
    let hi = n - 1
    let found: Measured | null = null
    while (lo <= hi && steps < n) {
      const mid = (lo + hi) >> 1
      const { m } = await measure(mid, hasCharts)
      cands.push(m)
      if (m.score === 0) { found = m; hi = mid - 1 } else lo = mid + 1
    }
    // 4. verify: the page is deterministic, but a wrap jump or a late font must not leave a slide we call clean dirty
    if (found && steps < n) {
      const again = await measure(found.idx, found.charts)
      if (again.m.score !== 0) found = null
    }
    chosen = found
    // nothing clean: spend what is left of the budget on the unmeasured values, larger scales first, so the minimum is the lattice's and ties go up
    if (!chosen) {
      for (let idx = 1; idx < n && steps < n; idx++) {
        if (cands.some((c) => c.idx === idx && c.charts === hasCharts)) continue
        cands.push((await measure(idx, hasCharts)).m)
      }
    }
  }

  const before = raw.score
  if (!chosen) {
    // nothing clean: the minimum score, ties to the larger scale (then to the untouched slide)
    chosen = [...cands].sort((a, b) => a.score - b.score || a.idx - b.idx || Number(!!a.charts) - Number(!!b.charts))[0]!
  }

  // leave the page painted with the choice and collect its patch
  let patch: FitPatchEntry[] = []
  // the slide as it is: its patch is what the floor lift wrote (none when no text sat under the floor), already returned by that measurement
  if (chosen.idx === 0 && !chosen.charts) { await call({ mode: 'apply', scale: 1, charts: false }); patch = chosen.entries ?? [] }
  else patch = (await call({ mode: 'apply', scale: scales[chosen.idx], charts: chosen.charts, final: true })).entries

  const outcome: FitResult['outcome'] = chosen.score === 0 ? (patch.length ? 'fitted' : 'clean') : 'over_capacity'
  return { scale: scales[chosen.idx]!, outcome, steps, before, after: chosen.score, patch }
}
