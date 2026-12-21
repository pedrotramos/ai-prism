// FASE 2 da geração de deck (opção 1 — por slide). Recebe o "deck-outline" que o
// modelo planejou no turno de chat e materializa CADA slide num call próprio, cada
// um com folga sob o teto de max_tokens do modelo. É isto que permite decks tão
// longos quanto o conteúdo pedir: o turno inteiro nunca precisa caber num único
// orçamento de saída (o antigo modo, que truncava e descartava a fence do deck).
//
// Consistência entre slides sem um único call gigante: (1) o DS style contract vai
// em TODO slide (mesma linguagem visual), (2) o slide 0 é gerado primeiro e serve
// de ÂNCORA de estilo para os demais, e (3) cada call recebe o plano completo do
// deck (só as headlines) para saber seu lugar no arco. Os slides 1..N são gerados
// com concorrência limitada e cada um faz streaming (onSlide) assim que fica pronto
// — o cliente posiciona por índice, então a ordem de chegada não importa.
import { streamChat, modelById } from './llm.ts'
import { createSlideStreamer } from './deckSlideStream.ts'
import { SLIDE_MATERIALIZE_POLICY, buildDsStyleContract, pickSpecimens, buildSpecimenSection, applySpecimenSurface, anchorIndex } from './deckHtmlPolicy.ts'
import type { DsTemplate, SlideBrief, DeckOutline, Specimen } from './deckHtmlPolicy.ts'
import { deckTokenNames } from '../shared/deckTokenStyle.ts'
import { canonicalizeAssetIds } from '../shared/deckPlaceholders.ts'
import { stripRemoteCustomProps } from '../shared/cssCustomPropGuard.ts'
import type { DeckReviewer, DeckReviewSummary, SlideReviewState } from './deckReview.ts'

// token counters of a model call, summed per key (numbers only)
type Usage = Record<string, number>
interface SlideContext {
  dsContract: string
  plan: string
  anchorHtml?: string | undefined
  // the DS specimens of THIS slide's kind (pickSpecimens), chosen per slide
  specimens?: Specimen[] | undefined
  dsCssLoaded?: boolean | undefined
  // the custom property names the DS's token style defines: all a specimen surface may reach through var()
  tokens?: ReadonlySet<string> | undefined
  // the DS template: a made-up asset id in the slide snaps to a real asset (S4)
  template?: DsTemplate | null | undefined
}
interface SlideResult {
  html: string
  usage: Usage | null | undefined
  ok: boolean
}
interface GenerateOptions {
  template?: DsTemplate | null | undefined
  onTitle?: ((title: string, total: number) => void) | undefined
  onSlide?: ((html: string, index: number) => void) | undefined
  // live build: the partial slide `index` as sanitized, append-only chunks (a `reset` chunk replaces what was sent), at most 10 a second per slide
  onSlideDelta?: ((index: number, chunk: string, reset?: boolean) => void) | undefined
  signal?: AbortSignal | undefined
  usageKind?: string | undefined
  // the visual review (server/deckReview.ts): absent or null = the pipeline as it was, byte for byte. With one, each cleanly generated slide is reviewed as soon as it
  // is complete (pipelined: generation never waits for a review) and its finished onSlide carries the reviewed html.
  review?: DeckReviewer | null | undefined
  onSlideReview?: ((index: number, state: SlideReviewState, extra?: Record<string, unknown>) => void) | undefined
  // every slide is generated and some reviews are still running (the lease goes to `reviewing`); awaited before the reviews are
  onReviewing?: (() => void | Promise<void>) | undefined
}

// Um slide isolado cabe MUITO abaixo disto (o cap de caracteres por slide é 60k ≈
// ~18k tokens); clampado ao teto do modelo p/ nunca 400ar num endpoint menor.
const SLIDE_GEN_MAX_TOKENS = 16384
// Quantos slides materializar em paralelo. Alto o bastante p/ um deck de 20 slides
// não virar 20 esperas em série; baixo o bastante p/ não estourar rate limit do
// endpoint nem inverter demais a ordem de streaming.
const SLIDE_CONCURRENCY = 4

function slideBudget(model: string): number {
  // llm.js is untyped JS: its catalog entries infer a loose union, maxOut is a number
  const ceiling = (modelById(model)?.maxOut as number | undefined) || 8192
  return Math.min(SLIDE_GEN_MAX_TOKENS, ceiling)
}

// Strip any stray code fence and keep only from the first <section>. Returns '' if
// there's no <section> at all (caller falls back to a minimal slide).
function cleanSlideHtml(raw: unknown): string {
  let s = String(raw || '').replace(/```[a-z]*\n?/gi, '').trim()
  const open = s.search(/<section\b/i)
  if (open < 0) return ''
  s = s.slice(open)
  const close = s.toLowerCase().lastIndexOf('</section>')
  if (close >= 0) s = s.slice(0, close + '</section>'.length)
  return s.trim()
}

// A last-resort slide built directly from the brief, used only when a slide's own
// generation fails or returns no <section> — so a single bad call leaves a plain
// but on-message slide instead of a hole in the deck. Escapes text (no markup
// injected) and leans on the DS tokens the renderer injects at paint time.
function fallbackSlide(brief: SlideBrief): string {
  const esc = (t: unknown) =>
    String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const kicker = brief.kicker ? `<div class="eyebrow" style="text-transform:uppercase;letter-spacing:.08em;color:var(--accent)">${esc(brief.kicker)}</div>` : ''
  const headline = brief.headline ? `<h2 class="title" style="font-family:var(--font-heading);color:var(--primary)">${esc(brief.headline)}</h2>` : ''
  const support = brief.support ? `<p class="support" style="opacity:.8">${esc(brief.support)}</p>` : ''
  const body = brief.content ? `<p style="white-space:pre-wrap">${esc(brief.content)}</p>` : ''
  const footnote = brief.footnote ? `<p class="footnote" style="font-size:.72em;opacity:.6;margin-top:auto">${esc(brief.footnote)}</p>` : ''
  return (
    '<section class="slide" style="display:flex;flex-direction:column;gap:.6em;padding:56px 72px;' +
    'font-family:var(--font-body);color:var(--primary);background:var(--background)">' +
    kicker + headline + support + body + footnote + '</section>'
  )
}

// Compact plan the per-slide calls see for continuity: title + a numbered list of
// every slide's kind + headline. Small (headlines only), so it stays affordable
// even for a long deck.
function planSummary(outline: DeckOutline): string {
  const lines = outline.slides.map((s: SlideBrief, i: number) => {
    const kind = s.kind ? `[${s.kind}] ` : ''
    return `${i + 1}. ${kind}${(s.headline || s.content || '').slice(0, 160)}`
  })
  const head = [outline.title && `Título do deck: ${outline.title}`, outline.audience && `Público/rodapé: ${outline.audience}`, outline.author && `Autor/capa: ${outline.author}`]
    .filter(Boolean)
    .join('\n')
  return `${head ? head + '\n\n' : ''}Plano do deck (${outline.slides.length} slides):\n${lines.join('\n')}`
}

// The brief for one slide, rendered for the user turn of its generation call.
function briefText(brief: SlideBrief, index: number): string {
  const field = (label: string, v: string | undefined) => (v ? `${label}: ${v}\n` : '')
  return (
    `Materialize o slide ${index + 1} (kind: ${brief.kind || 'content'}).\n` +
    field('Kicker', brief.kicker) +
    field('Headline (título = conclusão do slide)', brief.headline) +
    field('Apoio', brief.support) +
    field('Conteúdo', brief.content) +
    field('Nota de rodapé', brief.footnote)
  ).trim()
}

function buildSlideMessages(outline: DeckOutline, brief: SlideBrief, index: number, { dsContract, plan, anchorHtml, specimens, dsCssLoaded }: SlideContext) {
  const examples = buildSpecimenSection(specimens, { dsCssLoaded })
  const system =
    (dsContract ? dsContract + '\n\n' : '') +
    (examples ? examples + '\n\n' : '') +
    SLIDE_MATERIALIZE_POLICY +
    (anchorHtml
      ? '\n\nSLIDE JÁ MATERIALIZADO deste MESMO deck (use como âncora de consistência — mesmas classes, ' +
        'mesma escala tipográfica, mesmo tratamento de cabeçalho/rodapé; NÃO o copie, é outro slide):\n' +
        anchorHtml
      : '')
  const user = `${plan}\n\n---\n${briefText(brief, index)}\n\n<section> do slide ${index + 1}:`
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ]
}

function addUsage(acc: Usage | null, usage: Usage | null | undefined): Usage | null {
  if (!usage) return acc
  acc = acc || {}
  for (const k of Object.keys(usage)) {
    if (typeof usage[k] === 'number') acc[k] = (acc[k] || 0) + usage[k]
  }
  return acc
}

// Generate one slide's HTML. Never throws — on any failure returns a fallback
// slide so the deck keeps its shape. `signal` cancels the model call; a cancelled
// slide returns null (no fallback: the deck is being dropped, not repaired).
async function genOneSlide(
  token: string | null | undefined,
  model: string | undefined,
  outline: DeckOutline,
  index: number,
  ctx: SlideContext,
  maxTokens: number,
  signal: AbortSignal | undefined,
  usageKind: string | undefined,
  onDelta?: ((chunk: string, reset?: boolean) => void) | undefined,
): Promise<SlideResult | null> {
  const brief = outline.slides[index]!
  try {
    const messages = buildSlideMessages(outline, brief, index, ctx)
    // the call streams so the partial slide can be shown as it is written (live build); the text and usage end up as a plain completion's
    const streamer = onDelta ? createSlideStreamer({ onDelta: (d) => !signal?.aborted && onDelta(d.chunk, d.reset) }) : null
    let text = ''
    let usage: Usage | null | undefined = null
    for await (const c of streamChat(token as string, model as string, messages, { maxTokens, temperature: 0.4, signal, usageKind })) {
      if (c.delta) {
        text += c.delta
        streamer?.push(text)
      }
      if (c.usage) usage = c.usage
    }
    if (signal?.aborted) return null
    await streamer?.flush() // one merged delta, at most 10 events/s; the finished slide follows
    if (signal?.aborted) return null
    const clean = cleanSlideHtml(text)
    // the specimen's own surface (a template that is only a body/section variant of the shared sheet) rides on the section, where the model left it unsaid
    // and no custom property of the slide carries a foreign URL: the slide is shown live before it is persisted (the deck sanitizer strips them there)
    const html = clean ? canonicalizeAssetIds(stripRemoteCustomProps(applySpecimenSurface(clean, ctx.specimens?.[0]?.surface || '', ctx.tokens)), ctx.template) : ''
    return { html: html || fallbackSlide(brief), usage, ok: !!html }
  } catch {
    if (signal?.aborted) return null
    return { html: fallbackSlide(brief), usage: null, ok: false }
  }
}

/**
 * Materialize a deck-outline into HTML slides, one model call per slide.
 * Streams each finished slide via onSlide(html, index) and the title via
 * onTitle(title, total) and each slide's partial HTML via onSlideDelta(index, chunk) (live build; the finished onSlide is the source of truth) — total = slides planned, so the Studio can show "slide N of M". Returns { slides: string[], usage, ok, cancelled } where `ok`
 * counts how many slides materialized cleanly (vs. fell back). Never throws.
 * `signal` (the turn's AbortSignal) stops the slide queue: in-flight slide calls
 * are aborted, no new one starts, no further slide is emitted, and the result
 * has cancelled: true (the caller then persists nothing). `usageKind` names the
 * ledger rows of the slide calls (default 'chat'; the artifact tools pass
 * 'artifact', server/domains/artifacts/artifactTools.js).
 */
export async function generateDeckFromOutline(
  token: string | null | undefined, // the caller's token; absent in local mode
  model: string | undefined,
  outlineIn: unknown,
  { template, onTitle, onSlide, onSlideDelta, signal, usageKind, review, onSlideReview, onReviewing }: GenerateOptions = {},
): Promise<{ slides: string[]; usage: Usage | null; ok: number; cancelled: boolean; review: DeckReviewSummary | null }> {
  const outline = outlineIn as DeckOutline // already sanitized by sanitizeDeckOutline (blocks.js) at every call site
  const n = outline.slides.length
  const maxTokens = slideBudget(model as string) // llm.js (JS) types the model as required; modelById tolerates undefined
  // the examples are per slide (pickSpecimens), so the shared contract carries none
  const dsContract = buildDsStyleContract(template, { specimens: false })
  const plan = planSummary(outline)
  const dsCssLoaded = !!template?.dsCss
  const tokens = deckTokenNames(template)
  const ctxFor = (i: number, anchorHtml?: string): SlideContext => ({
    dsContract,
    plan,
    anchorHtml,
    dsCssLoaded,
    tokens,
    template,
    specimens: pickSpecimens(outline.slides[i]?.kind, outline.slides[i], template?.dsCards, { dsCssLoaded, tokens }),
  })
  onTitle?.(outline.title as string, n) // sanitizeDeckOutline rejects an outline without a title

  const slides: string[] = new Array(n)
  let usage: Usage | null = null
  let cleanCount = 0
  const stopped = () => !!signal?.aborted
  const deltaOf = (i: number) => (onSlideDelta ? (chunk: string, reset?: boolean) => onSlideDelta(i, chunk, reset) : undefined)
  const record = (i: number, r: SlideResult | null) => {
    if (!r || stopped()) return
    slides[i] = r.html
    usage = addUsage(usage, r.usage)
    if (r.ok) cleanCount++
    onSlide?.(r.html, i)
  }

  if (!n) return { slides: [], usage: null, ok: 0, cancelled: false, review: null }
  const cancelledResult = () => ({ slides: [], usage, ok: cleanCount, cancelled: true, review: null })
  // a cleanly generated slide goes to its review at once and is recorded when the review settles; a fallback slide, or no reviewer, records right away
  const reviews: Promise<void>[] = []
  let reviewsOpen = 0
  const settle = (i: number, r: SlideResult | null) => {
    if (!r || stopped()) return
    if (!review || !r.ok) return record(i, r)
    reviewsOpen++
    reviews.push(
      review
        .reviewSlide(r.html, outline.slides[i]!, i, (state, extra) => onSlideReview?.(i, state, extra))
        .then((out) => record(i, { ...r, html: out.html }), () => record(i, r))
        .finally(() => void reviewsOpen--),
    )
  }
  if (stopped()) return cancelledResult()

  // The first content slide first (sequential): it anchors headers, footers and type scale for the rest (a cover or divider sets none of them).
  const anchor = anchorIndex(outline)
  const first = await genOneSlide(token, model, outline, anchor, ctxFor(anchor), maxTokens, signal, usageKind, deltaOf(anchor))
  if (!first || stopped()) return cancelledResult()
  settle(anchor, first)
  const anchorHtml = first.ok ? first.html : undefined

  // The rest with bounded concurrency in deck order (the cover first), each anchored to the first content slide and shown its own kind's specimens.
  const rest = Array.from({ length: n }, (_, i) => i).filter((i) => i !== anchor)
  let next = 0
  async function worker() {
    for (;;) {
      if (stopped()) return
      const i = rest[next++]
      if (i === undefined) return
      settle(i, await genOneSlide(token, model, outline, i, ctxFor(i, anchorHtml), maxTokens, signal, usageKind, deltaOf(i)))
    }
  }
  const workers = []
  for (let w = 0; w < Math.min(SLIDE_CONCURRENCY, rest.length); w++) workers.push(worker())
  await Promise.all(workers)
  if (stopped()) return cancelledResult()

  if (review) {
    // every slide is generated: the tail clock starts, and while reviews are still running the deck is `reviewing`
    review.startTail()
    if (reviewsOpen > 0) await onReviewing?.()
    await Promise.all(reviews)
    if (stopped()) return cancelledResult()
    usage = addUsage(usage, review.usage())
  }
  return { slides, usage, ok: cleanCount, cancelled: false, review: review ? review.summary() : null }
}
