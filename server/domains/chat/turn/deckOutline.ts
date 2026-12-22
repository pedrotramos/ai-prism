import { extractDeckOutline } from '../blocks.ts'
import { createDeckReviewer, reviewEventOf, reviewLedgerOf } from '../../../deckReview.ts'
import { generateDeckFromOutline } from '../../../deckHtmlGenerate.ts'
import type { Loose } from './types.ts'

// Deck generation Phase 2 (opção 1 — por slide). When the turn's answer carries a
// compact `deck-outline` plan, materialize each slide in its own bounded model
// call and splice a `deck-html` fence over the outline span, so the rest of the
// pipeline (extractPrismBlocks → commitTurnAnswer → `blocks` event) is unchanged.
// Each finished slide streams via deck_stream_start/deck_slide (the client's
// live-build events). Shared by EVERY turn-producing route (chat, continue,
// regenerate): the model plans the deck identically on all of them, so all must
// run the expansion — otherwise the `deck-outline` block is dropped and the Studio
// spins on "Building the slides…" forever (the reported regenerate bug). Returns
// the (possibly rewritten) answer; folds the per-slide token spend into `usage`.
// A truncated outline is salvaged upstream (extractDeckOutline), so a
// reasoning-heavy model that ran out of budget still yields a shorter real deck.
export async function materializeDeckOutline({ req, res, send, model, answer, caps, template, usage, signal, reviews, locale }: Loose) {
  if (!caps?.deck || res.writableEnded || signal?.aborted) return answer
  const found = extractDeckOutline(answer)
  if (!found) return answer
  // the turn's signal stops the slide queue (no new slide call, in-flight ones
  // aborted); the caller sees the cancel and persists nothing
  // the visual review (DECK_VISUAL_REVIEW: `full` in app.yaml, off when the variable is unset): null leaves the expansion exactly as it was
  const review = await createDeckReviewer({ token: req.token, model, template, docVersion: 2, locale, signal })
  // a deck being created has no row yet: its phase rides the stream with a null id (the lock the client derives from it)
  const phase = (p: string) => review && send({ type: 'artifact_phase', artifactKind: 'deck', artifactId: null, phase: p })
  phase('generating')
  let built
  try {
    built = await generateDeckFromOutline(req.token, model, found.outline, {
      template,
      signal,
      onTitle: (title: Loose, total: Loose) => send({ type: 'deck_stream_start', title, total }),
      onSlide: (html: Loose, index: Loose) => send({ type: 'deck_slide', html, index }),
      onSlideDelta: (index: number, chunk: string, reset?: boolean) => send({ type: 'deck_slide_delta', index, attempt: 0, chunk, ...(reset ? { reset: true } : {}) }),
      ...(review
        ? {
            review,
            onSlideReview: (index: number, state: string, extra?: Record<string, unknown>) =>
              send(reviewEventOf(index, state, extra)),
            onReviewing: () => phase('reviewing'),
          }
        : {}),
    })
  } finally {
    phase('idle')
  }
  if (built.review) send({ type: 'deck_review_summary', summary: built.review })
  // the summary stays in the server's memory, bound to the slides it reviewed; the commit attaches it (attachReviews), the fence never carries it
  if (built.review) reviewLedgerOf(reviews).record(built.slides, built.review)
  if (built.cancelled || !built.slides.length) return answer
  const fence =
    '```prism-block\n' +
    JSON.stringify({
      type: 'deck-html',
      title: found.outline.title,
      audience: found.outline.audience,
      author: found.outline.author,
      slides: built.slides,
    }) +
    '\n```'
  if (built.usage && usage) {
    usage.prompt_tokens += built.usage.prompt_tokens || built.usage.input_tokens || 0
    usage.completion_tokens += built.usage.completion_tokens || built.usage.output_tokens || 0
  }
  return answer.slice(0, found.start) + fence + answer.slice(found.end)
}
