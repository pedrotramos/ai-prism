// The artifact tools and the visual review (T7): create_deck / update_deck hand the generator a reviewer, forward its events, move the lease to `reviewing` and
// stage the sealed summary. With the review off nothing of this runs: the tools are what T6 shipped.
//   node --test server/domains/artifacts/artifactTools.review.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { artifactToolDefs, invokeArtifactTool } from './artifactTools.ts'
import { createArtifactStage, applyStagedArtifacts } from './artifactPersist.ts'
import { extractPrismBlocks } from '../chat/blocks.ts'
import { reviewLedgerOf, attachReviews } from '../../deckReview.ts'
import { contentOf } from '../../db/turnCommit.ts'

type Loose = any
const KNOWN = { deck: [{ id: '9', title: 'Old' }] }
const resolverFor = (name: string) => artifactToolDefs({ deck: true, known: KNOWN }).find((d) => d.def.function.name === name)!.resolver
const SUMMARY = { checked: 2, fixed: 1, issues: 0, skipped: 0, remaining: {}, mode: 'lint' }
const lease = { email: 'a@test.invalid', token: 'tok', kind: 'deck', id: '9', claim: 'c-9', revision: 1 }

function setup(opts: { review?: Loose; getDeck?: Loose } = {}) {
  const events: Loose[] = []
  const phases: Loose[][] = []
  const announced: Loose[][] = []
  const generated: Loose[] = []
  const deps: Loose = {
    getSelectedDeckTemplate: async () => ({ id: 't1' }),
    getDeck: opts.getDeck ?? (async () => ({ id: '9', sessionId: '1', title: 'Old', slides: ['<section class="slide"><h2>A</h2></section>'], format: 'html' })),
    getSpreadsheet: async () => null,
    getDocument: async () => null,
    readChart: async () => null,
    createDeckReviewer: async () => opts.review ?? null,
    setArtifactPhase: async (...a: unknown[]) => (phases.push(a), true),
    generateDeckFromOutline: async (_t: unknown, _m: unknown, outline: Loose, o: Loose) => {
      generated.push(o)
      o.onTitle?.(outline.title, outline.slides.length)
      const slides = outline.slides.map((s: Loose) => `<section class="slide"><h2>${s.headline}</h2></section>`)
      o.onSlideReview?.(0, 'checking')
      slides.forEach((h: string, i: number) => o.onSlide?.(h, i))
      o.onReviewing?.()
      o.onSlideReview?.(0, 'fixed', { counts: { text_overflow: 0 } })
      return { slides, usage: { prompt_tokens: 1, completion_tokens: 1 }, ok: slides.length, cancelled: false, review: opts.review ? SUMMARY : null }
    },
  }
  const leases = {
    get: () => lease,
    acquire: async () => ({ lease }),
    announce: (...a: unknown[]) => void announced.push(a),
    releaseAll: async () => {},
    refuse: () => {},
    release: async () => {},
    isRefused: () => false,
    classify: async (kind: string, id: string) => ({ kind, id, reason: 'gone' }),
  }
  const ctx: Loose = { email: 'a@test.invalid', sessionId: '1', model: 'm1', toolCallId: 'c1', send: (e: unknown) => events.push(e), artifacts: createArtifactStage(), leases }
  return { deps, ctx, events, phases, announced, generated }
}
const reviewer = () => ({ mode: 'lint', reviewSlide: async () => null, startTail() {}, summary: () => SUMMARY, usage: () => null })

test('create_deck: the reviewer reaches the generator, its events go out, the phase moves to reviewing, the staged block carries the sealed summary', async () => {
  const s = setup({ review: reviewer() })
  await invokeArtifactTool('tok', resolverFor('create_deck'), { title: 'T', slides: [{ kind: 'content', headline: 'H' }] }, s.ctx, s.deps)
  assert.ok(s.generated[0].review, 'the reviewer is handed to the generator')
  assert.equal(s.generated[0].usageKind, 'artifact', 'slide generation keeps its ledger kind')
  assert.ok(s.events.some((e) => e.type === 'deck_slide_review' && e.state === 'checking' && e.index === 0))
  assert.ok(s.events.some((e) => e.type === 'deck_slide_review' && e.state === 'fixed' && e.counts?.text_overflow === 0))
  assert.ok(s.events.some((e) => e.type === 'deck_review_summary' && e.summary.fixed === 1))
  assert.deepEqual(s.announced.map((a) => a[2]), ['generating', 'reviewing', 'idle'], 'no id yet: the phase rides the stream with a null id')
  assert.ok(s.announced.every((a) => a[1] === null))
  const blocks = extractPrismBlocks(applyStagedArtifacts('{{toolcall:c1}}', s.ctx.artifacts)).blocks as Loose[]
  assert.equal(blocks[0].review, undefined, 'the block itself carries no claim: the summary stays in the server\'s memory')
  assert.equal(blocks[0].reviewSeal, undefined)
  // at commit time the server attaches it to the content it reviewed, from the turn's own ledger
  const attached = attachReviews(blocks, reviewLedgerOf(s.ctx.artifacts)) as Loose[]
  assert.deepEqual(attached[0].review, SUMMARY)
  assert.deepEqual(contentOf(attached[0]).deck!.meta.review, SUMMARY, 'and the commit stores it in meta.review')
  assert.equal(attachReviews(blocks, reviewLedgerOf(createArtifactStage()))[0]!.review, undefined, 'another turn\'s ledger does not know this deck')
})

test('a fence the model writes cannot claim a review, with or without a seal, and the commit never stores one', () => {
  const fence = '```prism-block\n' + JSON.stringify({ type: 'deck-html', title: 'x', slides: ['<section class="slide"><h2>a</h2></section>'], review: SUMMARY, reviewSeal: 'f'.repeat(64) }) + '\n```'
  const b = extractPrismBlocks(fence).blocks as Loose[]
  assert.equal(b[0].review, undefined)
  assert.equal(contentOf(b[0]).deck!.meta.review, undefined)
  const after = attachReviews(b, reviewLedgerOf(createArtifactStage())) as Loose[]
  assert.equal(after[0].review, undefined)
  assert.equal(contentOf(after[0]).deck!.meta.review, undefined)
})

test('update_deck: the lease goes to `reviewing`, then is marked with the outcome before the staged version is written', async () => {
  const s = setup({ review: reviewer() })
  await invokeArtifactTool('tok', resolverFor('update_deck'), { deck_id: '9', slides: [{ index: 0, headline: 'A2' }] }, s.ctx, s.deps)
  assert.deepEqual(s.phases.map((p) => [p[1], p[2]]), [['reviewing', undefined], ['reviewing', 'fixed']], 'reviewing when the last slide is generated, then the outcome')
  assert.equal(s.phases[0]![0], lease)
  assert.ok(s.announced.some((a) => a[0] === 'deck' && a[1] === '9' && a[2] === 'reviewing'))
  assert.ok(s.events.some((e) => e.type === 'deck_review_summary'))
})

test('update_deck: a review with nothing fixed is marked `passed`', async () => {
  const s = setup({ review: { ...reviewer(), summary: () => ({ ...SUMMARY, fixed: 0 }) } })
  const orig = s.deps.generateDeckFromOutline
  s.deps.generateDeckFromOutline = async (...a: Loose[]) => ({ ...(await orig(...a)), review: { ...SUMMARY, fixed: 0 } })
  await invokeArtifactTool('tok', resolverFor('update_deck'), { deck_id: '9', slides: [{ index: 0, headline: 'A2' }] }, s.ctx, s.deps)
  assert.deepEqual(s.phases.at(-1)!.slice(1, 3), ['reviewing', 'passed'])
})

test('update_deck: a lease that is lost during the review ends the tool with an error (nothing is staged)', async () => {
  const s = setup({ review: reviewer() })
  s.deps.setArtifactPhase = async () => false
  await assert.rejects(invokeArtifactTool('tok', resolverFor('update_deck'), { deck_id: '9', slides: [{ index: 0, headline: 'A2' }] }, s.ctx, s.deps), /lease|busy|lost/i)
  assert.equal(s.ctx.artifacts.size, 0)
})

test('review off: the tools are what T6 shipped — no phase call, no review event, no review key on the block', async () => {
  const s = setup()
  await invokeArtifactTool('tok', resolverFor('update_deck'), { deck_id: '9', slides: [{ index: 0, headline: 'A2' }] }, s.ctx, s.deps)
  assert.equal(s.phases.length, 0)
  assert.equal(s.generated[0].review ?? null, null)
  assert.ok(!s.events.some((e) => e.type === 'deck_slide_review'))
  assert.ok(!s.events.some((e) => e.type === 'deck_review_summary'))
  const blocks = extractPrismBlocks(applyStagedArtifacts('{{toolcall:c1}}', s.ctx.artifacts)).blocks as Loose[]
  assert.equal(blocks[0].review, undefined)
  assert.ok(!('review' in contentOf(blocks[0]).deck!.meta))
})

test('update_deck marks an unresolved review incomplete instead of passed', async () => {
  const unresolved = { checked: 1, fixed: 0, issues: 1, skipped: 0, remaining: { contrast: 1 }, mode: 'lint' }
  const s = setup({ review: reviewer() })
  s.deps.generateDeckFromOutline = async (_t: unknown, _m: unknown, _outline: Loose, options: Loose) => {
    options.onReviewing?.()
    return { slides: ['<section class="slide"><h2>A2</h2></section>'], usage: null, ok: 0, cancelled: false, review: unresolved }
  }
  await invokeArtifactTool('tok', resolverFor('update_deck'), { deck_id: '9', slides: [{ index: 0, headline: 'A2' }] }, s.ctx, s.deps)
  assert.equal(s.phases.at(-1)?.[2], 'incomplete')
})

test('update_deck: a review that checked nothing (every slide skipped) is `incomplete`, never `passed`', async () => {
  const s = setup({ review: reviewer() })
  const orig = s.deps.generateDeckFromOutline
  s.deps.generateDeckFromOutline = async (...a: Loose[]) => ({ ...(await orig(...a)), review: { checked: 0, fixed: 0, issues: 0, skipped: 1, remaining: {}, mode: 'lint' } })
  await invokeArtifactTool('tok', resolverFor('update_deck'), { deck_id: '9', slides: [{ index: 0, headline: 'A2' }] }, s.ctx, s.deps)
  assert.equal(s.phases.at(-1)?.[2], 'incomplete')
})
