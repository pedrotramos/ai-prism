import test from 'node:test'
import assert from 'node:assert/strict'
import { trace } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { createDeckReviewer, reviewDeps } from './deckReview.ts'

test('a clean budget stop is not reported as a skipped slide', async () => {
  const exporter = new InMemorySpanExporter()
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  trace.disable()
  trace.setGlobalTracerProvider(provider)
  const previousGetHost = reviewDeps.getHost
  reviewDeps.getHost = async () => ({
    available: async () => true,
    close: async () => {},
    render: async () => ({ lint: { findings: [] }, png: Buffer.from('png'), metrics: { renderMs: 1 } }),
  }) as never

  try {
    const reviewer = await createDeckReviewer({
      token: 'unused',
      model: 'databricks-claude-haiku-5-5',
      env: { DECK_VISUAL_REVIEW: 'full', DECK_REVIEW_MAX_TOKENS: '1' },
    })
    assert.ok(reviewer)
    const result = await reviewer.reviewSlide('<section class="slide"><p>clean</p></section>', { kind: 'content' }, 0, () => {})
    reviewer.summary()

    assert.equal(result.review.outcome, 'passed')
    await provider.forceFlush()
    const span = exporter.getFinishedSpans().find((item) => item.name === 'deck_review')
    assert.ok(span)
    assert.equal(span.attributes.skipped, 0)
    assert.equal(span.attributes.skipped_reason, undefined)
  } finally {
    reviewDeps.getHost = previousGetHost
    trace.disable()
  }
})
