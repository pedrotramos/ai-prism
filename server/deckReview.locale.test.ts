// Locale parity of the check render on the two tool paths (T9 QA r2): create_deck / update_deck hand the reviewer the turn's language (`ctx.lang`), so the
// render host draws a chart with that language's strings and number formats, like the client does. Real createDeckReviewer, real chart resolver, stub host.
//   node --test server/deckReview.locale.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { artifactToolDefs, invokeArtifactTool } from './domains/artifacts/artifactTools.ts'
import { createArtifactStage } from './domains/artifacts/artifactPersist.ts'
import { createDeckReviewer, reviewDeps } from './deckReview.ts'
import { resolveSlideCharts } from './slideRender/charts.ts'
import { encodeChartAttr } from '../shared/deckChartPlaceholders.ts'

type Loose = any
const SPEC = { v: 2, type: 'bar', data: { series: [{ name: 'R', data: [{ label: 'A', value: 1234.5 }, { label: 'B', value: 2345.6 }] }] }, format: { numbers: { decimals: 1 } } }
const CHART = `<section class="slide"><h2>T</h2><figure class="prism-chart" data-size="half" data-prism-chart='${encodeChartAttr(SPEC)}'></figure></section>`
const clean = { v: 1, stage: { w: 1280, h: 720 }, findings: [], metrics: { textElements: 1, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 }, contrastIncomplete: 0, ms: 1, work: 1 }
const FORMAT = { en: />1,000\.0<\/text>/, es: />1000,0<\/text>/, pt: />1\.000,0<\/text>/ }

/** A host that draws a chart the way the real one does, with the options the review passes it, and records what it drew. */
function localeHost(seen: string[]) {
  return {
    available: async () => true,
    close: async () => {},
    render: async (_html: string, o: Loose = {}) => {
      seen.push((await resolveSlideCharts(CHART, null, { locale: o.locale })).html)
      return { lint: clean, png: Buffer.from('PNG'), metrics: { queuedMs: 0, renderMs: 1, requestsBlocked: 0 } }
    },
  }
}

const KNOWN = { deck: [{ id: '9', title: 'Old' }] }
const resolverFor = (name: string) => artifactToolDefs({ deck: true, known: KNOWN }).find((d) => d.def.function.name === name)!.resolver
const lease = { email: 'a@test.invalid', token: 'tok', kind: 'deck', id: '9', claim: 'c-9', revision: 1 }

async function viaTool(toolName: 'create_deck' | 'update_deck', lang: string | undefined) {
  const seen: string[] = []
  const prevHost = reviewDeps.getHost
  const prevMode = process.env.DECK_VISUAL_REVIEW
  process.env.DECK_VISUAL_REVIEW = 'check'
  reviewDeps.getHost = async () => localeHost(seen) as never
  try {
    const deps: Loose = {
      getSelectedDeckTemplate: async () => ({ id: 't1' }),
      getDeck: async () => ({ id: '9', sessionId: '1', title: 'Old', slides: [CHART], format: 'html' }),
      getSpreadsheet: async () => null,
      getDocument: async () => null,
      readChart: async () => null,
      createDeckReviewer,
      setArtifactPhase: async () => true,
      generateDeckFromOutline: async (_t: unknown, _m: unknown, outline: Loose, o: Loose) => {
        const brief = outline.slides[0] ?? { kind: 'content', headline: 'H' }
        const out = await o.review.reviewSlide(CHART, brief, 0, () => {})
        return { slides: [out.html], usage: { prompt_tokens: 1, completion_tokens: 1 }, ok: 1, cancelled: false, review: o.review.summary() }
      },
    }
    const leases = { get: () => lease, acquire: async () => ({ lease }), announce: () => {}, releaseAll: async () => {}, refuse: () => {}, release: async () => {}, isRefused: () => false, classify: async (k: string, id: string) => ({ kind: k, id, reason: 'gone' }) }
    const ctx: Loose = { email: 'a@test.invalid', sessionId: '1', model: 'm1', toolCallId: 'c1', send: () => {}, artifacts: createArtifactStage(), leases, ...(lang ? { lang } : {}) }
    const args = toolName === 'create_deck' ? { title: 'T', slides: [{ kind: 'content', headline: 'H' }] } : { deck_id: '9', slides: [{ index: 0, headline: 'H2' }] }
    await invokeArtifactTool('tok', resolverFor(toolName), args, ctx, deps)
  } finally {
    reviewDeps.getHost = prevHost
    if (prevMode === undefined) delete process.env.DECK_VISUAL_REVIEW
    else process.env.DECK_VISUAL_REVIEW = prevMode
  }
  return seen
}

for (const toolName of ['create_deck', 'update_deck'] as const) {
  for (const lang of ['en', 'es'] as const) {
    test(`${toolName}: a ${lang} turn's chart is drawn with ${lang} number formats in the check render`, async () => {
      const seen = await viaTool(toolName, lang)
      assert.ok(seen.length >= 1, 'the host was called')
      assert.match(seen[0]!, FORMAT[lang])
    })
  }
  test(`${toolName}: with no language on the turn the documented fallback (pt) is used`, async () => {
    const seen = await viaTool(toolName, undefined)
    assert.match(seen[0]!, FORMAT.pt)
  })
}
