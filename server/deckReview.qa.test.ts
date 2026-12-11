import test from 'node:test'
import assert from 'node:assert/strict'
import { checkContent, createBudget, DEFAULT_LIMITS, reviewSlide } from './deckReview.ts'

const section = (body: string) => `<section>${body}</section>`

const lint = (overflow: boolean) => ({
  v: 1,
  stage: { w: 1280, h: 720 },
  findings: overflow ? [{ rule: 'text_overflow', severity: 'error', path: 'section>p', text: 'overflow', box: { x: 0, y: 0, w: 10, h: 10 }, detail: {} }] : [],
  metrics: { textElements: 1, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 },
  contrastIncomplete: 0,
  ms: 1,
  work: 1,
})

const waitFor = async (condition: () => boolean, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  return condition()
}

test('numeric guard preserves duplicate occurrences, not only distinct values', () => {
  const before = section('<p>Revenue 7</p><p>Margin 7</p><p>Growth 8</p>')
  const after = section('<p>Revenue 7</p><p>Margin 8</p><p>Growth 8</p>')
  assert.notDeepEqual(checkContent({ before, after, briefText: '' }), { ok: true })
})

test('numeric guard preserves the sign of negative values', () => {
  const before = section('<p>Profit -12</p>')
  const after = section('<p>Profit 12</p>')
  assert.notDeepEqual(checkContent({ before, after, briefText: '' }), { ok: true })
})

test('DS image src is immutable even when the asset id and srcset stay unchanged', () => {
  const before = section('<p>Revenue 7</p><img data-ds-asset-id="mark" src="data:image/png;base64,AAAA" alt=""><p>Margin 9</p>')
  const after = before.replace('base64,AAAA', 'base64,BBBB')
  assert.notDeepEqual(checkContent({ before, after, briefText: '' }), { ok: true })
})

test('replacing an existing remote image URL is still a new remote image', () => {
  const before = section('<p>Revenue 7 and margin 9 remain stable</p><img src="https://example.invalid/a.png">')
  const after = before.replace('/a.png', '/b.png')
  assert.notDeepEqual(checkContent({ before, after, briefText: '' }), { ok: true })
})

test('a fix cannot add a script or handler when the original already contains unsafe markup', () => {
  const before = section('<p>Revenue 7 and margin 9 remain stable</p><iframe></iframe>')
  const after = before.replace('</section>', '<img src="data:image/png;base64,AAAA" onerror="alert(1)"></section>')
  assert.notDeepEqual(checkContent({ before, after, briefText: '' }), { ok: true })
})

test('concurrent slide fixes reserve tokens before starting gateway calls', async () => {
  const before = section('<p>Revenue 7 and margin 9 remain stable</p>')
  const candidate = before.replace('<section>', '<section data-fixed>')
  const budget = createBudget({ ...DEFAULT_LIMITS, maxLintFixes: 1, maxVisionFixes: 0, deckFixCalls: 2, tailMs: 1000, deckTokens: 100 })
  const host = { render: async (html: string) => ({ lint: lint(!html.includes('data-fixed')), metrics: { renderMs: 1 } }) } as never
  let fixCalls = 0
  let releaseBoth!: () => void
  const bothFixes = new Promise<void>((resolve) => { releaseBoth = resolve })
  const deps = {
    host,
    budget,
    signal: new AbortController().signal,
    mode: 'lint' as const,
    vision: null,
    emit: () => {},
    fix: async () => {
      fixCalls++
      if (fixCalls === 2) releaseBoth()
      await bothFixes
      return { html: candidate, usage: { prompt_tokens: 60, completion_tokens: 0 } }
    },
  }
  await Promise.all([0, 1].map((index) => reviewSlide({ html: before, brief: {}, index }, deps)))
  assert.ok(budget.tokens <= budget.limits.deckTokens, `spent ${budget.tokens} tokens against a ${budget.limits.deckTokens} cap`)
})

test('missing gateway usage fails closed instead of leaving token budget untouched', () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 1 })
  budget.spend(null)
  assert.equal(budget.canCall(), false, 'an unmetered model call must not authorize more calls')
})

test('tail deadline settles an in-flight fix instead of waiting without a bound', async () => {
  const before = section('<p>Revenue 7 and margin 9 remain stable</p>')
  const candidate = before.replace('<section>', '<section data-fixed>')
  const budget = createBudget({ ...DEFAULT_LIMITS, maxLintFixes: 1, deckFixCalls: 1, tailMs: 25 })
  budget.startTail()
  const host = { render: async (html: string) => ({ lint: lint(!html.includes('data-fixed')), metrics: { renderMs: 1 } }) } as never
  let releaseFix!: () => void
  let markFixStarted!: () => void
  const started = new Promise<void>((resolve) => { markFixStarted = resolve })
  const fixResponse = new Promise<{ html: string; usage: null }>((resolve) => { releaseFix = () => resolve({ html: candidate, usage: null }) })
  let settled = false
  const pending = reviewSlide({ html: before, brief: {}, index: 0 }, {
    host,
    budget,
    signal: new AbortController().signal,
    mode: 'lint',
    vision: null,
    emit: () => {},
    fix: async () => { markFixStarted(); return fixResponse },
  }).finally(() => { settled = true })
  await started
  const settledByDeadline = await waitFor(() => settled, 150)
  releaseFix()
  await pending
  assert.equal(settledByDeadline, true, 'in-flight review must settle when the configured wall-time tail expires')
})

