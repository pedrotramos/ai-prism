import test from 'node:test'
import assert from 'node:assert/strict'
import { createBudget, DEFAULT_LIMITS, reviewSlide } from './deckReview.ts'

const cleanReport = {
  v: 1,
  stage: { w: 1280, h: 720 },
  findings: [],
  metrics: { textElements: 1, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 },
  contrastIncomplete: 0,
  ms: 1,
  work: 1,
}

test('vision can keep a visually improved candidate when its lint score stays equal', async () => {
  const original = '<section><h2>Revenue 7</h2><p>Margin 9 remains stable</p></section>'
  const candidate = '<section><h2 style="color:#fff;background:#111">Revenue 7</h2><p>Margin 9 remains stable</p></section>'
  const output = await reviewSlide(
    { html: original, brief: {}, index: 0 },
    {
      host: { render: async () => ({ lint: cleanReport, png: Buffer.from('PNG'), metrics: { renderMs: 1 } }) } as never,
      budget: createBudget(DEFAULT_LIMITS),
      signal: new AbortController().signal,
      mode: 'full',
      vision: async () => ({ issues: [{ rule: 'contrast', severity: 'high', where: 'heading' }] }),
      fix: async () => ({ html: candidate, usage: null }),
      emit: () => {},
    },
  )
  assert.equal(output.html, candidate)
  assert.equal(output.review.vision, 'ok')
})

// D131: a truly absolute ceiling is impossible (the provider counts the input). The contract: the real usage is always recorded (never under-reported); once
// spent plus reserved reaches the cap no call is admitted; the only overshoot is the input-estimate error of the call itself.
test('actual usage above the estimate is recorded in full; the overshoot is the call\'s own input-estimate error, and nothing more is admitted', () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 100 })
  const reservation = budget.reserve({ kind: 'fix', inputTokens: 80, minOutput: 10, maxOutput: 20 })
  assert.ok(reservation)
  assert.equal(reservation.reserved, 100)
  assert.equal(budget.reserve({ kind: 'fix', inputTokens: 1, minOutput: 1, maxOutput: 1 }), null, 'the reservation holds the whole cap: nothing else is admitted meanwhile')
  budget.settle(reservation, { prompt_tokens: 101, completion_tokens: 0 })
  assert.equal(budget.tokens, 101, 'the real usage is recorded, never clamped to the cap')
  assert.ok(budget.tokens - budget.limits.deckTokens <= 101 - 80, 'the overshoot is at most the input-estimate error (actual input 101 vs the 80 estimated)')
  assert.equal(budget.reserved, 0)
  assert.equal(budget.canCall(), false, 'spent is past the cap: no further call')
  assert.equal(budget.reserve({ kind: 'fix', inputTokens: 1, minOutput: 1, maxOutput: 1 }), null)
  assert.equal(budget.reserve({ kind: 'vision', inputTokens: 1, minOutput: 1, maxOutput: 1 }), null)
})

test('usage with either side absent is partial: the whole reservation is charged, both ways round', () => {
  for (const usage of [{ prompt_tokens: 10 }, { completion_tokens: 10 }, { input_tokens: 10 }, { output_tokens: 10 }, {}, null, undefined]) {
    const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 100 })
    const reservation = budget.reserve({ kind: 'fix', inputTokens: 10, minOutput: 5, maxOutput: 20 })!
    budget.settle(reservation, usage as never)
    assert.equal(budget.tokens, reservation.reserved, JSON.stringify(usage))
  }
  const ok = createBudget({ ...DEFAULT_LIMITS, deckTokens: 100 })
  const r = ok.reserve({ kind: 'fix', inputTokens: 10, minOutput: 5, maxOutput: 20 })!
  ok.settle(r, { prompt_tokens: 12, completion_tokens: 7 })
  assert.equal(ok.tokens, 19, 'whole usage (both sides): the real total')
  const alt = createBudget({ ...DEFAULT_LIMITS, deckTokens: 100 })
  const r2 = alt.reserve({ kind: 'fix', inputTokens: 10, minOutput: 5, maxOutput: 20 })!
  alt.settle(r2, { input_tokens: 12, output_tokens: 7 })
  assert.equal(alt.tokens, 19, 'the anthropic-style keys are whole usage too')
})

test('partial token usage fails closed and charges the whole reservation', () => {
  const budget = createBudget({ ...DEFAULT_LIMITS, deckTokens: 100 })
  const reservation = budget.reserve({ kind: 'fix', inputTokens: 10, minOutput: 5, maxOutput: 20 })
  assert.ok(reservation)
  budget.settle(reservation, { prompt_tokens: 10 })
  assert.equal(budget.tokens, reservation.reserved)
})
