// The chart gate through the REAL review path (T9 QA r1): the real Chromium host, `reviewSlide`, the outcome. A slide with a chart the resolver cannot draw must be
// `skipped` (`chart_unrendered`) and make the deck `incomplete`, never `passed`; a drawn chart is reviewed like any slide.
//   node --test server/deckReview.charts.test.ts
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { reviewSlide, createBudget, DEFAULT_LIMITS, summarizeReviews, leaseOutcomeOf } from './deckReview.ts'
import { createChromiumHost } from './slideRender/chromiumHost.ts'
import { encodeChartAttr } from '../shared/deckChartPlaceholders.ts'

let host: ReturnType<typeof createChromiumHost>
let usable = false
before(async () => {
  for (const sandbox of [true, false]) {
    host = createChromiumHost({ sandbox })
    if (await host.available()) return void (usable = true)
    await host.close()
  }
})
after(async () => void (await host?.close()))

const BAR = { v: 2, type: 'bar', data: { series: [{ name: 'Receita', data: [{ label: 'Norte', value: 10 }, { label: 'Sul', value: 30 }] }] }, format: { title: 'Sul lidera' } }
const MAP = { v: 2, type: 'choropleth', data: { geo: [['SP', 10], ['RJ', 20]] } }
const slide = (fig: string) => `<section style="padding:40px;background:#fff"><h2 style="font:700 32px sans-serif;margin:0 0 16px">Receita por região</h2>${fig}</section>`
const fig = (spec: string) => `<figure class="prism-chart" data-size="half" data-prism-chart='${spec}'></figure>`
const run = (html: string) => reviewSlide({ html, brief: { kind: 'content', headline: 'Receita por região' }, index: 0 }, { host, fix: async () => null, vision: null, budget: createBudget(DEFAULT_LIMITS), signal: new AbortController().signal, mode: 'lint', emit: () => {} } as never)

for (const [name, html] of [
  ['an unsupported chart type (removed by the resolver)', slide(fig('{"v":2,"type":"nope"}'))],
  ['a map without its geometry (left as a placeholder)', slide(fig(encodeChartAttr(MAP)))],
  ['one drawn chart next to an unsupported one', slide(fig(encodeChartAttr(BAR)) + fig('{"v":2,"type":"nope"}'))],
] as const) {
  test(`real review path: ${name} skips the slide, the deck is incomplete, never passed`, async (t) => {
    if (!usable) return t.skip('[infra-skip: no Chromium or Chrome available]')
    const r = await run(html)
    assert.equal(r.review.outcome, 'skipped')
    assert.equal(r.review.reason, 'chart_unrendered')
    assert.equal(leaseOutcomeOf(summarizeReviews([r.review], 'lint')), 'incomplete')
  })
}

test('real review path: a drawn chart is reviewed, not skipped', async (t) => {
  if (!usable) return t.skip('[infra-skip: no Chromium or Chrome available]')
  const r = await run(slide(fig(encodeChartAttr(BAR))))
  assert.notEqual(r.review.outcome, 'skipped')
})
