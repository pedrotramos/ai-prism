// F4 parity (design-deck-generation §7 F4): the fitted slide is what the deck carries on EVERY path that reviews a deck, not only in the loop's unit tests.
//   - the three turn routes (/chat, /continue, /regenerate) share ONE path: turn.ts `materializeDeckOutline` -> `generateDeckFromOutline` with the turn's reviewer
//   - the artifact tools (create_deck / update_deck) hand the same reviewer to the same generator
//   - the Studio's AI edit (routes/decks.ts) is covered against the real app in deckReview.tweak.test.ts
// The render host is a stub that fits when it is asked to (no Chromium); the model is the fake gateway. 0 fix calls are made: a fit-clean slide costs none.
//   node --test server/deckReview.fit.parity.test.ts
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { startFakeGateway } from '../scripts/fake-gateway.mjs'

type Loose = any
process.env.LOCAL_DEV_MODE = '1'
process.env.APPKIT_BOOT = '1'

let gw: Loose
let deck: Loose
let review: Loose
let tools: Loose
let persist: Loose
let blocks: Loose
before(async () => {
  gw = await startFakeGateway({ port: 0 })
  process.env.DATABRICKS_HOST = gw.url
  deck = await import('./deckHtmlGenerate.ts')
  review = await import('./deckReview.ts')
  tools = await import('./artifactTools.ts')
  persist = await import('./artifactPersist.ts')
  blocks = await import('./blocks.ts')
})
after(async () => {
  await gw?.close()
})

const MODEL = 'databricks-claude-sonnet-5-5'
const OUTLINE = { title: 'Fitted deck', slides: Array.from({ length: 3 }, (_, i) => ({ kind: 'content', headline: `Slide ${i + 1}` })) }
const LINT = { v: 1, stage: { w: 1280, h: 720 }, findings: [], metrics: { textElements: 1, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 }, contrastIncomplete: 0, ms: 1, work: 1 }
const fixCalls = () => gw.requests.filter((r: Loose) => JSON.stringify(r.body ?? '').includes('corrige problemas VISUAIS')).length

function fitHost() {
  const asked: boolean[] = []
  const host = {
    available: async () => true,
    close: async () => {},
    render: async (html: string, o: Loose = {}) => {
      asked.push(!!o.fit)
      return {
        lint: LINT,
        ...(o.fit ? { fit: { scale: 0.88, outcome: 'fitted', steps: 3, before: 10, after: 0, patch: [] }, html: html.replace('<section', '<section data-prism-fit="0.88"') } : {}),
        png: Buffer.from('PNG'),
        metrics: { queuedMs: 0, renderMs: 2, requestsBlocked: 0 },
      }
    },
  }
  return { host, asked }
}
async function withHost<T>(env: Record<string, string>, fn: (h: ReturnType<typeof fitHost>) => Promise<T>): Promise<T> {
  const h = fitHost()
  const saved = review.reviewDeps.getHost
  review.reviewDeps.getHost = async () => h.host
  try {
    return await fn(h)
  } finally {
    review.reviewDeps.getHost = saved
  }
}
const reviewer = (env: Record<string, string>) => review.createDeckReviewer({ token: 't', model: MODEL, env: { DECK_VISUAL_REVIEW: 'check', ...env } })

test('turn routes (/chat, /continue, /regenerate share materializeDeckOutline): the deck the turn writes carries the fitted slides, and the summary says how many', async () => {
  await withHost({}, async ({ asked }) => {
    const before = fixCalls()
    const r = await reviewer({})
    const built: Loose = await deck.generateDeckFromOutline('t', MODEL, OUTLINE, { review: r })
    assert.equal(built.slides.length, 3)
    for (const html of built.slides) assert.match(html, /data-prism-fit="0\.88"/)
    assert.equal(built.review.fitted, 3)
    assert.ok(asked.length >= 3 && asked.every(Boolean), 'every render asked for the fit')
    assert.equal(fixCalls() - before, 0, 'fit-clean slides cost no fix call')
  })
})

test('turn routes: DECK_FIT=off writes the slides exactly as generated and says nothing of a fit', async () => {
  await withHost({}, async ({ asked }) => {
    const r = await reviewer({ DECK_FIT: 'off' })
    const built: Loose = await deck.generateDeckFromOutline('t', MODEL, OUTLINE, { review: r })
    for (const html of built.slides) assert.doesNotMatch(html, /data-prism-fit/)
    assert.equal('fitted' in built.review, false)
    assert.ok(asked.length >= 3 && asked.every((a) => !a))
  })
})

test('the three turn routes have ONE review path in turn.ts: a single reviewer, built where the deck is materialized (so a change here is on all three)', () => {
  const src = readFileSync(new URL('./turn.ts', import.meta.url), 'utf8')
  assert.equal((src.match(/createDeckReviewer\(/g) ?? []).length, 1)
  assert.equal((src.match(/await materializeDeckOutline\(/g) ?? []).length, 1)
  assert.equal((src.match(/generateDeckFromOutline\(/g) ?? []).length, 1)
})

test('tool path: create_deck stages the fitted slides (the same reviewer, the same generator)', async () => {
  await withHost({}, async ({ asked }) => {
    const staged = persist.createArtifactStage()
    const events: Loose[] = []
    const ctx: Loose = { email: 'a@test.invalid', sessionId: '1', model: MODEL, toolCallId: 'c1', send: (e: unknown) => events.push(e), artifacts: staged }
    const deps: Loose = {
      getSelectedDeckTemplate: async () => null,
      getDeck: async () => null,
      getSpreadsheet: async () => null,
      getDocument: async () => null,
      readChart: async () => null,
      createDeckReviewer: (o: Loose) => review.createDeckReviewer({ ...o, env: { DECK_VISUAL_REVIEW: 'check' } }),
      generateDeckFromOutline: deck.generateDeckFromOutline,
      setArtifactPhase: async () => true,
    }
    const resolver = tools.artifactToolDefs({ deck: true, known: {} }).find((d: Loose) => d.def.function.name === 'create_deck').resolver
    await tools.invokeArtifactTool('tok', resolver, { title: 'T', slides: [{ kind: 'content', headline: 'H' }] }, ctx, deps)
    const bs = blocks.extractPrismBlocks(persist.applyStagedArtifacts('{{toolcall:c1}}', staged)).blocks as Loose[]
    assert.equal(bs[0].type, 'deck-html')
    assert.match(String(bs[0].slides[0]), /data-prism-fit="0\.88"/)
    assert.ok(events.some((e) => e.type === 'deck_review_summary' && e.summary.fitted === 1))
    assert.ok(asked.length >= 1 && asked.every(Boolean))
  })
})
