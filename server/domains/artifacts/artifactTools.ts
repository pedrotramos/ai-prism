// Artifact tools through function-calling (W2-12): the model creates and updates
// decks, spreadsheets and documents by calling a tool, over the Prism engines —
// the per-slide HTML deck generator (deckHtmlGenerate.js), the spreadsheet model
// (blocks.js sanitizeSpreadsheet + shared/sheetModel materializeWorkbook, the
// same model the .xlsx export renders) and the document model (sanitizeDocument
// + docx-export.js renderDocx). No brand path: the deck uses the user's selected
// design system exactly as the text-authored deck does.
//
// Staging (ADR-W2-2-c): a tool NEVER writes a row. It stages its sanitized block
// in the turn's stage (server/domains/artifacts/artifactPersist.js); the answer commit
// (server/db/turnCommit.js) persists it in the answer's one transaction. A
// cancelled turn persists no artifact from a tool call.
//
// update_* keeps the artifact's identity (versioning-v2): it takes the artifact's
// lease for the turn FIRST (a busy artifact is a tool error before any spend), reads
// the caller's own artifact (owner-scoped getters: another user's id reads as "not
// found") and stages the revision with `of` = the id it revises. The tool still
// writes nothing: the answer commit (server/db/turnCommit.ts) makes it vN+1 of that
// same row, in one transaction with the answer, and the previous content stays in
// artifact_versions (history is immutable; the earlier answer's card opens its version).
//
// Errors: invalid arguments and not-found are thrown as plain errors, which the
// turn loop records as tool_result status 'error' without failing the turn; a
// cancel rejects with the signal's own AbortError and ends the turn.
import { sanitizeDeckOutline, sanitizeHtmlDeck, sanitizeSpreadsheet, sanitizeDocument } from '../chat/blocks.ts'
import { materializeWorkbook } from '../../../shared/sheetModel.ts'
import { renderDocx } from '../../docx-export.ts'
import { generateDeckFromOutline } from '../../deckHtmlGenerate.ts'
import { createDeckReviewer, leaseOutcomeOf, reviewLedgerOf, reviewEventOf } from '../../deckReview.ts'
import type { DeckReviewSummary } from '../../deckReview.ts'
import { setArtifactPhase } from './artifactLease.ts'
import type { ArtifactLease } from './artifactLease.ts'
import { deckDocVersion } from '../../../shared/slideDocument.ts'
import { MAX_STAGED_ARTIFACTS } from './artifactPersist.ts'
import type { createArtifactStage } from './artifactPersist.ts'
import { getSelectedDeckTemplate } from '../../db/deckTemplates.ts'
import { getDeck } from '../../db/decks.ts'
import { getDocument } from '../../db/documents.ts'
import { getSpreadsheet } from '../../db/spreadsheets.ts'
import { canonicalRowId } from '../../lib/rowId.ts'
import type { TurnLeases } from '../chat/turnLeases.ts'
import { refusalToolText } from './artifactRefusal.ts'
import { knownCharts, updateChart, readChatChart, isChatChartId, isDeckChartId, isSheetChartId, parseDeckChartId, parseSheetChartId, applyDeckChartEdit, applySheetChartEdit, ChartNotFound } from '../../chartTools.ts'
import type { KnownChart } from '../../chartTools.ts'
import { CHART_TYPES } from '../../../shared/chartSpec.ts'
import type { RefusedEdit } from './artifactRefusal.ts'

export const ARTIFACT_TOOL_KIND = 'artifact'
// the usage_ledger kind of the model calls an artifact tool makes
export const ARTIFACT_USAGE_KIND = 'artifact'

// The serialized arguments of one artifact tool call: the model writes them, so
// they are bounded before any sanitizer iterates them or any generation is spent.
// Above the sanitizers' own caps (document 200k chars, deck 40 slides of 8k, a
// workbook of 8 sheets x 500 rows x 20 columns) with room for JSON overhead.
export const MAX_ARTIFACT_ARGS_CHARS = 2_000_000

type ArtifactKind = 'deck' | 'spreadsheet' | 'document'
interface KnownArtifact {
  id: string
  title: string
}
interface Usage {
  prompt_tokens?: number
  completion_tokens?: number
  input_tokens?: number
  output_tokens?: number
}
// model-supplied tool arguments (JSON), validated field by field in each tool
type ToolArgs = Record<string, unknown>
// the turn's tool context (see invokeArtifactTool)
interface ToolCtx {
  email?: string
  model?: string
  signal?: AbortSignal
  send?: (event: unknown) => void
  artifacts?: ReturnType<typeof createArtifactStage>
  toolCallId?: unknown
  /** the turn's lease registry (server/domains/chat/turnLeases.ts): an update_* takes the artifact's lease before it reads or spends */
  leases?: TurnLeases
  /** the chat this turn belongs to: an artifact of another chat is refused (other_chat) */
  sessionId?: string
  /** the turn's language (`pt` | `en` | `es`, the same `lang` the 3 turn routes resolve): the visual review draws charts in it. Absent = the review's pt fallback */
  lang?: string
}
interface Made {
  block: Record<string, unknown>
  usage?: Usage | null
  summary: string
}
interface Resolver {
  toolName?: string
  action?: string
  artifact?: string
}

const defaultDeps = { getDeck, getSpreadsheet, getDocument, getSelectedDeckTemplate, generateDeckFromOutline, readChart: readChatChart, createDeckReviewer, setArtifactPhase }

// ---------------------------------------------------------------- definitions

const SLIDE_BRIEF = {
  type: 'object',
  properties: {
    kind: {
      type: 'string',
      enum: ['cover', 'divider', 'content', 'cards', 'kpi', 'comparison', 'timeline', 'chart', 'architecture', 'closing'],
      description: 'The slide archetype.',
    },
    kicker: { type: 'string', description: 'Short eyebrow above the headline.' },
    headline: { type: 'string', description: 'The slide title, written as its conclusion.' },
    support: { type: 'string', description: 'One supporting line under the headline.' },
    content: { type: 'string', description: 'The editorial content of the slide: points, figures, labels. Real data only.' },
    footnote: { type: 'string', description: 'Source or footnote.' },
  },
}

const ATTACHED =
  'The server attaches the artifact to your answer where you called the tool; do NOT write a ```prism-block``` for it ' +
  'and do not paste its content. Afterwards tell the user in one or two sentences what you made.'

const DEFS = {
  create_deck: {
    artifact: 'deck',
    action: 'create',
    label: 'Create deck',
    description:
      'Creates a slide deck (presentation) in the user\'s selected design system. Give the plan: a title and one brief ' +
      'per slide; the server writes each slide\'s HTML and streams it to the user. Use when the user asks for a ' +
      'presentation, deck or slides. ' + ATTACHED,
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'The deck title.' },
        audience: { type: 'string', description: 'Audience or footer line (optional).' },
        author: { type: 'string', description: 'Author for the cover (optional).' },
        slides: { type: 'array', items: SLIDE_BRIEF, description: 'One brief per slide, in order (at most 40).' },
      },
      required: ['title', 'slides'],
    },
  },
  update_deck: {
    artifact: 'deck',
    action: 'update',
    label: 'Update deck',
    description:
      'Revises a deck from this chat (its id is listed below). Only the slides you list are rewritten; ' +
      'the others are kept. A slide with an index past the end is appended. Creates a new version of the deck. ' + ATTACHED,
    parameters: {
      type: 'object',
      properties: {
        deck_id: { type: 'string', description: 'The id of the deck to revise.' },
        title: { type: 'string', description: 'A new title (optional).' },
        slides: {
          type: 'array',
          items: { ...SLIDE_BRIEF, properties: { index: { type: 'integer', description: '0-based slide index to replace.' }, ...SLIDE_BRIEF.properties } },
          description: 'The slides to rewrite, each with its index.',
        },
      },
      required: ['deck_id'],
    },
  },
  create_spreadsheet: {
    artifact: 'spreadsheet',
    action: 'create',
    label: 'Create spreadsheet',
    description:
      'Creates an Excel workbook. Each sheet has a name and blocks: {kind:"title"|"section"|"note", text} or ' +
      '{kind:"table", columns:[{header, format?}], rows:[[...]]}; formulas are strings starting with "=". ' + ATTACHED,
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'The workbook title.' },
        sheets: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, purpose: { type: 'string' }, blocks: { type: 'array', items: { type: 'object' } } },
            required: ['name', 'blocks'],
          },
        },
        instructions: { type: 'array', items: { type: 'string' }, description: 'How to use the workbook (optional).' },
      },
      required: ['title', 'sheets'],
    },
  },
  update_spreadsheet: {
    artifact: 'spreadsheet',
    action: 'update',
    label: 'Update spreadsheet',
    description:
      'Revises a workbook from this chat (its id is listed below). A sheet you send replaces the ' +
      'sheet with the same name; a new name adds a sheet; the others are kept. Creates a new version. ' + ATTACHED,
    parameters: {
      type: 'object',
      properties: {
        spreadsheet_id: { type: 'string' },
        title: { type: 'string' },
        sheets: { type: 'array', items: { type: 'object' } },
        instructions: { type: 'array', items: { type: 'string' } },
      },
      required: ['spreadsheet_id'],
    },
  },
  create_document: {
    artifact: 'document',
    action: 'create',
    label: 'Create document',
    description: 'Creates a text document (report, memo, brief) written in Markdown, exportable to DOCX and PDF. ' + ATTACHED,
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        markdown: { type: 'string', description: 'The full document in Markdown.' },
      },
      required: ['title', 'markdown'],
    },
  },
  update_chart: {
    artifact: 'chart',
    action: 'update',
    label: 'Update chart',
    description:
      'Restyles a chart you already made in this chat WITHOUT sending its data again: only the type and the format change, the data stays exactly as it was. ' +
      '`format` is a JSON merge patch over the chart\'s format: a key you send is set, null removes it, an array replaces the whole array, a key you omit is kept ' +
      '(axes, labels, legend, sort, highlight, annotations, numbers, color, title...). `type` changes the chart type when the data fits the new one. ' +
      'A `data` key is refused. A chat chart (id c:…) gives a NEW chart block shown after the original, which stays in the conversation; a chart on a deck slide ' +
      '(id d:…) is changed in place and the deck becomes its next version; so is a chart on a spreadsheet sheet (id s:…), which keeps its table. ' +
      'Do NOT write a ```prism-block``` for it. ' +
      'Afterwards tell the user in one sentence what changed.',
    parameters: {
      type: 'object',
      properties: {
        chart_id: { type: 'string', description: 'The id of the chart to restyle, from the list below.' },
        type: { type: 'string', enum: [...CHART_TYPES], description: 'A new chart type (optional); refused with the types that fit when the data does not.' },
        format: { type: 'object', description: 'A merge patch over the chart format (optional).' },
      },
      required: ['chart_id'],
    },
  },
  update_document: {
    artifact: 'document',
    action: 'update',
    label: 'Update document',
    description:
      'Revises a document from this chat (its id is listed below): send the full revised Markdown. ' +
      'Creates a new version. ' + ATTACHED,
    parameters: {
      type: 'object',
      properties: {
        document_id: { type: 'string' },
        title: { type: 'string' },
        markdown: { type: 'string', description: 'The full revised document in Markdown.' },
      },
      required: ['document_id', 'markdown'],
    },
  },
}

const ID_FIELD: Record<ArtifactKind, string> = { deck: 'deckId', spreadsheet: 'spreadsheetId', document: 'documentId' }
const BLOCK_TYPE: Record<ArtifactKind, string> = { deck: 'deck-html', spreadsheet: 'spreadsheet', document: 'document' }
export const MAX_KNOWN_ARTIFACTS = 8

/**
 * The artifacts of this chat the update tools can revise, newest first, per
 * kind: { deck: [{ id, title }], spreadsheet: [...], document: [...] }. Read
 * from the owner-scoped history's stored blocks (the replay the model sees
 * strips block ids, so the update tools list them in their description). The
 * list is a hint only: update_* re-reads the row through the owner-scoped getter.
 */
export function knownArtifacts(history: { blocks?: unknown }[] = []): Record<ArtifactKind, KnownArtifact[]> & { chart: KnownChart[] } {
  const out: Record<ArtifactKind, KnownArtifact[]> & { chart: KnownChart[] } = { deck: [], spreadsheet: [], document: [], chart: knownCharts(history) }
  const seen = new Set()
  for (let i = (history || []).length - 1; i >= 0; i--) {
    const blocks = history[i]?.blocks
    if (!Array.isArray(blocks)) continue
    for (const b of blocks) {
      for (const [kind, field] of Object.entries(ID_FIELD) as [ArtifactKind, string][]) {
        if (b?.type !== BLOCK_TYPE[kind] || b[field] == null) continue
        const id = String(b[field])
        if (seen.has(`${kind}:${id}`) || out[kind].length >= MAX_KNOWN_ARTIFACTS) continue
        seen.add(`${kind}:${id}`)
        out[kind].push({ id, title: String(b.title || '').replace(/\s+/g, ' ').slice(0, 80) })
      }
    }
  }
  return out
}

function withKnown(description: string, list: Array<KnownArtifact & { type?: string }>, artifact: string): string {
  const lines = list.map((a) => `- ${artifact} id ${a.id}: ${JSON.stringify(a.title)}${a.type ? ` (${a.type})` : ''}`).join('\n')
  return `${description}\nThe ${artifact}s of this chat, newest first:\n${lines}`
}

/**
 * The artifact tools offered on a turn, for each artifact capability the turn
 * has (caps.deck / caps.spreadsheet / caps.document): create_X always, update_X
 * only when the chat already has an X (caps.known, see knownArtifacts), whose
 * ids its description lists. Returns [{ def, resolver }] in a stable order.
 */
export function artifactToolDefs(caps: { known?: Record<string, Array<KnownArtifact & { type?: string }> | undefined>; [cap: string]: unknown } = {}) {
  const out = []
  for (const [name, d] of Object.entries(DEFS)) {
    // update_chart has no capability of its own: a chat that has a chart (caps.known.chart) can restyle it, on any turn
    if (d.artifact !== 'chart' && !caps?.[d.artifact]) continue
    const known = caps.known?.[d.artifact] || []
    if (d.action === 'update' && !known.length) continue
    const description = d.action === 'update' ? withKnown(d.description, known, d.artifact) : d.description
    out.push({
      def: { type: 'function', function: { name, description, parameters: d.parameters } },
      resolver: { kind: ARTIFACT_TOOL_KIND, artifact: d.artifact, action: d.action, ref: { name: d.label } },
    })
  }
  return out
}

// ---------------------------------------------------------------- invocation

class NotFound extends Error {
  declare status: number // assigned in the constructor, as before (no emitted field)
  constructor(what: string, id: string) {
    super(`${what} ${id} not found`)
    this.status = 404
  }
}
// the row was there when the lease was taken and is gone when it is read: the same refusal as any other `gone`
const gone = (ctx: ToolCtx, kind: ArtifactKind, id: string) => refuseEdit(ctx, { kind, id, reason: 'gone' })

// (canonicalRowId lives in lib/rowId.ts: blocks.ts reads the same canonical form for the `of` of a text fence)
export { canonicalRowId }

function rowId(raw: unknown, what: string): string {
  const id = canonicalRowId(raw)
  if (id == null) throw new NotFound(what, JSON.stringify(String(raw ?? '')).slice(0, 40))
  return id
}

/**
 * An update_* that cannot land is REFUSED, before the model is called and before anything is staged (ruling on PR #248, R1): the refusal is recorded in the
 * turn's registry (it emits `artifact_edit_refused` and later gets its notice) and the tool answers the model with what happened and what not to do. A tool
 * never stages a block for an artifact it could not hold: there is no copy to fall back to.
 */
function refuseEdit(ctx: ToolCtx, r: RefusedEdit): Error {
  ctx.leases?.refuse(r)
  return Object.assign(new Error(refusalToolText(r)), { status: r.reason === 'gone' ? 404 : 409 })
}

/**
 * The lease of the artifact a tool revises, taken for the turn BEFORE the source is read or anything is spent. Refused when another edit holds it (the studio's
 * AI edit, another turn, the visual review: busy, with the phase and the time left), and when the caller cannot write it or it is not there (the claim is null:
 * read_only, gone, other_chat, told apart by reading the row under her RLS).
 */
async function holdForRevision(ctx: ToolCtx, kind: ArtifactKind, id: string): Promise<void> {
  if (!ctx.leases) return
  const got = await ctx.leases.acquire(kind, id)
  // busy: the phase and the time left are the lease's; the title (for the notice) is read under the caller's RLS, she may read what she may write
  if (got && 'busy' in got) throw refuseEdit(ctx, { kind, id, reason: 'busy', phase: got.phase, retryAfterMs: got.retryAfterMs, title: (await ctx.leases.classify(kind, id)).title })
  if (!got) throw refuseEdit(ctx, await ctx.leases.classify(kind, id))
}

/** The source this tool revises must be a row of THIS chat. A lease taken on one that is not is given back at once: the turn has no business holding it. */
async function requireSameChat(ctx: ToolCtx, kind: ArtifactKind, id: string, source: { sessionId?: unknown; title?: unknown }): Promise<void> {
  if (ctx.sessionId == null || String(source.sessionId ?? '') === String(ctx.sessionId)) return
  await ctx.leases?.release(kind, id)
  throw refuseEdit(ctx, { kind, id, reason: 'other_chat', title: typeof source.title === 'string' ? source.title : undefined })
}

function abortError(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

const slideHtml = (s: unknown): string =>
  typeof s === 'string' ? s : typeof (s as { html?: unknown } | null)?.html === 'string' ? (s as { html: string }).html : ''

function addUsage(acc: Usage | null | undefined, u?: Usage | null): Usage | null | undefined {
  if (!u) return acc
  return {
    prompt_tokens: (acc?.prompt_tokens || 0) + (u.prompt_tokens || u.input_tokens || 0),
    completion_tokens: (acc?.completion_tokens || 0) + (u.completion_tokens || u.output_tokens || 0),
  }
}

// Materializes `outline` through the Prism deck engine; slide j streams as index
// targets[j] (identity for a new deck). Rejects with the abort reason on cancel.
// With the visual review on, the deck's own lease (`lease`, an update_deck) moves to `reviewing` when the last slide is generated and reviews are still running, and
// the outcome is marked on it before the caller stages the write; a deck being created has no row yet, so its phase rides the stream with a null id.
async function buildSlides(
  token: string | null | undefined,
  ctx: ToolCtx,
  deps: ArtifactDeps,
  outline: unknown,
  { targets, onTitle, deckId, docVersion }: { targets?: number[]; onTitle: (title: string, total: number) => void; deckId?: string; docVersion?: 1 | 2 }
) {
  const template = await deps.getSelectedDeckTemplate(ctx.email, token).catch(() => null)
  const review = await (deps.createDeckReviewer ?? createDeckReviewer)({ token, model: ctx.model, template, docVersion: docVersion ?? 2, locale: ctx.lang, signal: ctx.signal })
  const lease: ArtifactLease | null = review && deckId ? (ctx.leases?.get('deck', deckId) ?? null) : null
  let leaseLost = false
  const at = (j: number) => (targets ? targets[j] : j)
  const built = await deps.generateDeckFromOutline(token, ctx.model, outline, {
    template,
    signal: ctx.signal,
    usageKind: ARTIFACT_USAGE_KIND,
    onTitle,
    onSlide: (html: string, j: number) => ctx.send?.({ type: 'deck_slide', html, index: at(j) }),
    onSlideDelta: (j: number, chunk: string, reset?: boolean) => ctx.send?.({ type: 'deck_slide_delta', index: at(j), attempt: 0, chunk, ...(reset ? { reset: true } : {}) }),
    ...(review
      ? {
          review,
          onSlideReview: (j: number, state: string, extra?: Record<string, unknown>) =>
            ctx.send?.(reviewEventOf(at(j) as number, state, extra)),
          onReviewing: async () => {
            if (lease && !(await (deps.setArtifactPhase ?? setArtifactPhase)(lease, 'reviewing').catch(() => false))) leaseLost = true
            ctx.leases?.announce('deck', deckId ?? null, 'reviewing')
          },
        }
      : {}),
  })
  if (built?.cancelled || ctx.signal?.aborted) throw abortError(ctx.signal)
  if (built?.review) {
    ctx.send?.({ type: 'deck_review_summary', summary: built.review })
    // the outcome is marked on the lease before the write (an amend of the open version, never a version of its own)
    const outcome = leaseOutcomeOf(built.review)
    if (lease && !leaseLost && !(await (deps.setArtifactPhase ?? setArtifactPhase)(lease, 'reviewing', outcome).catch(() => false))) leaseLost = true
    // the final write of the answer records it on the version it makes (the phase call alone has no open version to mark when the version is made by that write)
    if (lease && !leaseLost) lease.review = outcome
    if (leaseLost) throw new Error('the deck lease was lost during the visual review; the edit was not staged')
  }
  return built
}

/** The review of the deck this tool staged goes to the turn's ledger (never into the block: the commit attaches it to the slides it reviewed). */
const recordReview = (ctx: ToolCtx, slides: unknown[], summary: DeckReviewSummary | null | undefined) => {
  if (summary && ctx.artifacts) reviewLedgerOf(ctx.artifacts).record(slides, summary)
}

async function createDeck(token: string | null | undefined, args: ToolArgs, ctx: ToolCtx, deps: ArtifactDeps): Promise<Made> {
  const outline = sanitizeDeckOutline(args)
  if (!outline) throw new Error('create_deck needs a title and at least one slide with a headline or content in slides')
  // the deck has no row yet: the stream says it is being generated with no id (the client derives the lock from the event alone), and idle once built
  ctx.leases?.announce('deck', null, 'generating')
  let built
  try {
    built = await buildSlides(token, ctx, deps, outline, { onTitle: (title, total) => ctx.send?.({ type: 'deck_stream_start', title, total }) })
  } finally {
    ctx.leases?.announce('deck', null, 'idle')
  }
  const deck = sanitizeHtmlDeck({ title: outline.title, audience: outline.audience, author: outline.author, slides: built.slides || [] })
  if (!deck) throw new Error('the deck generation produced no slide')
  recordReview(ctx, deck.slides, built.review)
  return { block: { type: 'deck-html', ...deck }, usage: addUsage(null, built.usage), summary: `Deck "${deck.title}" (${deck.slides.length} slides)` }
}

/**
 * The deck this ANSWER has already staged for artifact `id` (an earlier update_deck or update_chart of the same turn), or null. A later edit of the same deck
 * must build on it: the stage keeps ONE version per deck (they share a key), so an edit that started from the persisted slides would replace the staged deck
 * and drop the earlier edit. update_deck and update_chart (deck figure) both read their base through here, in either order.
 */
function stagedDeckOf(ctx: ToolCtx, id: string): { title?: string; slides: string[] } | null {
  const hit = ctx.artifacts?.entries().reverse().find((e) => e.block.type === 'deck-html' && String(e.block.of ?? '') === id)
  if (!hit || !Array.isArray(hit.block.slides)) return null
  const slides = (hit.block.slides as unknown[]).map(slideHtml)
  return slides.length && slides.every(Boolean) ? { title: typeof hit.block.title === 'string' ? hit.block.title : undefined, slides } : null
}

/** The workbook this ANSWER has already staged for spreadsheet `id` (an earlier update_spreadsheet or update_chart of the same turn), or null: the next edit builds on it. */
function stagedSheetOf(ctx: ToolCtx, id: string): { title?: string; sheets: unknown[]; instructions?: unknown } | null {
  const hit = ctx.artifacts?.entries().reverse().find((e) => e.block.type === 'spreadsheet' && String(e.block.of ?? '') === id)
  if (!hit || !Array.isArray(hit.block.sheets)) return null
  return { title: typeof hit.block.title === 'string' ? hit.block.title : undefined, sheets: hit.block.sheets as unknown[], instructions: hit.block.instructions }
}

async function updateDeck(token: string | null | undefined, args: ToolArgs, ctx: ToolCtx, deps: ArtifactDeps): Promise<Made> {
  const id = rowId(args.deck_id, 'deck')
  await holdForRevision(ctx, 'deck', id)
  const source = await deps.getDeck(ctx.email, token, id)
  if (!source) throw gone(ctx, 'deck', id)
  await requireSameChat(ctx, 'deck', id, source)
  const staged = stagedDeckOf(ctx, id) // an earlier edit of this deck in this answer: build on it, never on the persisted slides
  const base: string[] = staged ? staged.slides : (source.slides || []).map(slideHtml)
  if (!base.length || base.some((h) => !h)) throw new Error(`deck ${id} is in an old format that cannot be revised; create a new deck`)
  const keptTitle = staged?.title ?? source.title
  const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : keptTitle
  const briefs: unknown[] = []
  const targets: number[] = []
  let appendAt = base.length
  for (const s of (Array.isArray(args.slides) ? args.slides : []).slice(0, 40)) {
    const one = sanitizeDeckOutline({ title, slides: [s] })
    if (!one) continue
    const idx = Number.isInteger(s?.index) && s.index >= 0 && s.index < base.length ? s.index : appendAt++
    // the same index twice: the later brief wins, generated once
    const prev = targets.indexOf(idx)
    if (prev >= 0) {
      briefs[prev] = one.slides[0]
      continue
    }
    briefs.push(one.slides[0])
    targets.push(idx)
  }
  if (!briefs.length && title === keptTitle) throw new Error('update_deck needs slides to rewrite or a new title')
  const slides = [...base]
  let usage: ReturnType<typeof addUsage> = null
  let review: DeckReviewSummary | null = null
  // the live build shows the whole revised deck: the kept slides first, then each rewritten one
  ctx.send?.({ type: 'deck_stream_start', title, total: appendAt })
  base.forEach((html, i) => {
    if (!targets.includes(i)) ctx.send?.({ type: 'deck_slide', html, index: i })
  })
  if (briefs.length) {
    const built = await buildSlides(token, ctx, deps, { title, audience: source.audience, author: source.author, slides: briefs }, { targets, onTitle: () => {}, deckId: id, docVersion: deckDocVersion(source) })
    targets.forEach((t, j) => {
      if (built.slides?.[j]) slides[t] = built.slides[j]
    })
    usage = addUsage(null, built.usage)
    review = built.review ?? null
  }
  const deck = sanitizeHtmlDeck({ title, audience: source.audience, author: source.author, slides: slides.filter(Boolean) })
  if (!deck) throw new Error('the revised deck has no slide')
  recordReview(ctx, deck.slides, review)
  return { block: { type: 'deck-html', ...deck, of: id }, usage, summary: `Deck "${deck.title}" revised (${deck.slides.length} slides, ${briefs.length} rewritten)` }
}

/**
 * update_chart on a deck figure (`d:<deckId>:<slide>:<n>`, design-charts CH5): the figure's attribute is rewritten and the deck is staged as vN+1 through the
 * same machinery as update_deck (the turn's lease first: a deck being generated or reviewed is a 409 before anything is read). Everything that is not "this
 * deck, this chat, this figure" (another chat's, another user's, gone, not a chart) is the one not-found of every chart id: the lease is given back and
 * nothing is staged. Two restyles in one answer read the earlier staged version, so both land.
 */
async function updateDeckChart(token: string | null | undefined, args: ToolArgs, ctx: ToolCtx, deps: ArtifactDeps): Promise<Made> {
  const at = parseDeckChartId(args.chart_id)
  if (!at || !ctx.email || ctx.sessionId == null) throw new ChartNotFound()
  const id = at.deckId
  const got = ctx.leases ? await ctx.leases.acquire('deck', id) : undefined
  if (got && 'busy' in got) throw refuseEdit(ctx, { kind: 'deck', id, reason: 'busy', phase: got.phase, retryAfterMs: got.retryAfterMs, title: (await ctx.leases!.classify('deck', id)).title })
  const stagedDeck = stagedDeckOf(ctx, id)
  const giveBack = async (): Promise<never> => {
    if (!stagedDeck) await ctx.leases?.release('deck', id)
    throw new ChartNotFound()
  }
  if (ctx.leases && !got) throw new ChartNotFound()
  const source = await deps.getDeck(ctx.email, token, id)
  if (!source || String(source.sessionId ?? '') !== String(ctx.sessionId)) return giveBack()
  const base: string[] = stagedDeck ? stagedDeck.slides : (source.slides || []).map(slideHtml)
  if (!base.length || base.some((h) => !h)) return giveBack()
  const { chart_id: _id, ...edit } = args
  const r = applyDeckChartEdit(base, String(args.chart_id), edit)
  if (!r.ok) {
    if (r.notFound) return giveBack()
    throw new Error(JSON.stringify({ ok: false, issues: r.issues, ...(r.compatible_types ? { compatible_types: r.compatible_types } : {}) }))
  }
  const deck = sanitizeHtmlDeck({ title: stagedDeck?.title ?? source.title, audience: source.audience, author: source.author, slides: r.slides })
  if (!deck) return giveBack()
  return {
    block: { type: 'deck-html', ...deck, of: id },
    summary: JSON.stringify({ ok: true, chart_id: args.chart_id, ...(r.issues.length ? { issues: r.issues } : {}) }) + ` Deck "${deck.title}"`,
  }
}

function checkWorkbook(spec: Parameters<typeof materializeWorkbook>[0]): void {
  try {
    materializeWorkbook(spec)
  } catch (e) {
    throw new Error(`the workbook cannot be built: ${String((e as { message?: unknown } | null)?.message || e).slice(0, 200)}`)
  }
}

function createSpreadsheet(args: ToolArgs): Made {
  const spec = sanitizeSpreadsheet(args)
  if (!spec) throw new Error('create_spreadsheet needs at least one sheet with a valid block (title/section/note text or a table with columns)')
  checkWorkbook(spec)
  return { block: { type: 'spreadsheet', ...spec }, summary: `Spreadsheet "${spec.title}" (${spec.sheets.length} sheet${spec.sheets.length === 1 ? '' : 's'})` }
}

async function updateSpreadsheet(token: string | null | undefined, args: ToolArgs, ctx: ToolCtx, deps: ArtifactDeps): Promise<Made> {
  const id = rowId(args.spreadsheet_id, 'spreadsheet')
  await holdForRevision(ctx, 'spreadsheet', id)
  const source = await deps.getSpreadsheet(ctx.email, token, id)
  if (!source) throw gone(ctx, 'spreadsheet', id)
  await requireSameChat(ctx, 'spreadsheet', id, source)
  const staged = stagedSheetOf(ctx, id) // an earlier edit of this workbook in this answer (an update_chart): build on it, never on the persisted sheets
  const base = staged ? { ...source, title: staged.title ?? source.title, sheets: staged.sheets, instructions: staged.instructions } : source
  const incoming = Array.isArray(args.sheets) ? args.sheets.filter((s) => s && typeof s === 'object') : []
  const title = typeof args.title === 'string' && args.title.trim() ? args.title : base.title
  if (!incoming.length && title === base.title && !Array.isArray(args.instructions)) {
    throw new Error('update_spreadsheet needs sheets, a new title or new instructions')
  }
  const key = (s: unknown) => String((s as { name?: unknown } | null | undefined)?.name || '').trim().toLowerCase()
  const byName = new Map(incoming.map((s) => [key(s), s]))
  const merged = (base.sheets || []).map((s: unknown) => {
    const repl = byName.get(key(s))
    if (repl) byName.delete(key(s))
    return repl || s
  })
  merged.push(...byName.values())
  const spec = sanitizeSpreadsheet({ title, sheets: merged, instructions: Array.isArray(args.instructions) ? args.instructions : base.instructions })
  if (!spec) throw new Error('the revised workbook has no valid sheet')
  checkWorkbook(spec)
  return { block: { type: 'spreadsheet', ...spec, of: id }, summary: `Spreadsheet "${spec.title}" revised (${spec.sheets.length} sheets)` }
}

/**
 * update_chart on a sheet chart (`s:<spreadsheetId>:<sheet>:<n>`, design-charts CH7): the chart's type and format are rewritten and the workbook is staged as
 * vN+1 through the same machinery as update_spreadsheet (the lease first: a workbook being edited is a 409 before anything is read). The table is not touched.
 * Everything that is not "this workbook, this chat, this chart" is the one not-found of every chart id: the lease is given back and nothing is staged.
 */
async function updateSheetChart(token: string | null | undefined, args: ToolArgs, ctx: ToolCtx, deps: ArtifactDeps): Promise<Made> {
  const at = parseSheetChartId(args.chart_id)
  if (!at || !ctx.email || ctx.sessionId == null) throw new ChartNotFound()
  const id = at.spreadsheetId
  const got = ctx.leases ? await ctx.leases.acquire('spreadsheet', id) : undefined
  if (got && 'busy' in got) throw refuseEdit(ctx, { kind: 'spreadsheet', id, reason: 'busy', phase: got.phase, retryAfterMs: got.retryAfterMs, title: (await ctx.leases!.classify('spreadsheet', id)).title })
  const staged = stagedSheetOf(ctx, id)
  const giveBack = async (): Promise<never> => {
    if (!staged) await ctx.leases?.release('spreadsheet', id)
    throw new ChartNotFound()
  }
  if (ctx.leases && !got) throw new ChartNotFound()
  const source = await deps.getSpreadsheet(ctx.email, token, id)
  if (!source || String(source.sessionId ?? '') !== String(ctx.sessionId)) return giveBack()
  const base: unknown[] = staged ? staged.sheets : source.sheets || []
  const { chart_id: _id, ...edit } = args
  const r = applySheetChartEdit(base, String(args.chart_id), edit)
  if (!r.ok) {
    if (r.notFound) return giveBack()
    throw new Error(JSON.stringify({ ok: false, issues: r.issues, ...(r.compatible_types ? { compatible_types: r.compatible_types } : {}) }))
  }
  const spec = sanitizeSpreadsheet({ title: staged?.title ?? source.title, sheets: r.sheets, instructions: staged ? staged.instructions : source.instructions })
  if (!spec) return giveBack()
  checkWorkbook(spec)
  return {
    block: { type: 'spreadsheet', ...spec, of: id },
    summary: JSON.stringify({ ok: true, chart_id: args.chart_id, ...(r.issues.length ? { issues: r.issues } : {}) }) + ` Spreadsheet "${spec.title}"`,
  }
}

async function checkDocument(doc: unknown): Promise<void> {
  try {
    await renderDocx(doc)
  } catch (e) {
    throw new Error(`the document cannot be exported: ${String((e as { message?: unknown } | null)?.message || e).slice(0, 200)}`)
  }
}

async function createDocument(args: ToolArgs): Promise<Made> {
  const doc = sanitizeDocument({ title: args.title, markdown: args.markdown })
  if (!doc) throw new Error('create_document needs a non-empty markdown')
  await checkDocument(doc)
  return { block: { type: 'document', ...doc }, summary: `Document "${doc.title}"` }
}

async function updateDocument(token: string | null | undefined, args: ToolArgs, ctx: ToolCtx, deps: ArtifactDeps): Promise<Made> {
  const id = rowId(args.document_id, 'document')
  await holdForRevision(ctx, 'document', id)
  const source = await deps.getDocument(ctx.email, token, id)
  if (!source) throw gone(ctx, 'document', id)
  await requireSameChat(ctx, 'document', id, source)
  const title = typeof args.title === 'string' && args.title.trim() ? args.title : source.title
  const doc = sanitizeDocument({ title, markdown: args.markdown })
  if (!doc) throw new Error('update_document needs the full revised markdown')
  await checkDocument(doc)
  return { block: { type: 'document', ...doc, of: id }, summary: `Document "${doc.title}" revised` }
}

const ID_ARG: Record<string, string> = { deck: 'deck_id', spreadsheet: 'spreadsheet_id', document: 'document_id' }

// What makes two calls "the same artifact" within one answer
function sameArtifactKey(resolver: Resolver, args: ToolArgs): string | null {
  if (resolver.artifact === 'chart') {
    // a deck figure is the next version of its DECK: it shares the key of update_deck, so two edits in one answer are one staged deck
    const at = parseDeckChartId(args.chart_id)
    const sh = parseSheetChartId(args.chart_id) // a sheet chart is the next version of its WORKBOOK: it shares the key of update_spreadsheet
    return at ? `deck:update:${at.deckId}` : sh ? `spreadsheet:update:${sh.spreadsheetId}` : isChatChartId(args.chart_id) ? `chart:update:${args.chart_id}` : null
  }
  if (resolver.action === 'update') {
    const id = canonicalRowId(args[ID_ARG[resolver.artifact as string] as string]) // an unknown artifact reads args['undefined'], as before
    return id != null ? `${resolver.artifact}:update:${id}` : null
  }
  const title = typeof args.title === 'string' ? args.title.replace(/\s+/g, ' ').trim().toLowerCase() : ''
  return title ? `${resolver.artifact}:create:${title}` : null
}

const RUN: Record<string, (token: string | null | undefined, args: ToolArgs, ctx: ToolCtx, deps: ArtifactDeps) => Made | Promise<Made>> = {
  'deck:create': (token, args, ctx, deps) => createDeck(token, args, ctx, deps),
  'deck:update': updateDeck,
  'spreadsheet:create': (token, args) => createSpreadsheet(args),
  'spreadsheet:update': updateSpreadsheet,
  'document:create': (token, args) => createDocument(args),
  'document:update': updateDocument,
  'chart:update': (token, args, ctx, deps) =>
    isDeckChartId(args.chart_id) ? updateDeckChart(token, args, ctx, deps) : isSheetChartId(args.chart_id) ? updateSheetChart(token, args, ctx, deps) : updateChart(args, { email: ctx.email, token, sessionId: ctx.sessionId, readChart: deps.readChart }),
}

/**
 * Runs an artifact tool call and stages its artifact. `ctx` is the turn's tool
 * context: { email, model, signal, send, artifacts (the stage), toolCallId }.
 * Returns { resultText, chartCandidates: [], usage? } — `usage` is the token
 * spend of the generation (already in the ledger as kind 'artifact'), so the
 * turn can fold it into the answer's shown cost.
 */
export async function invokeArtifactTool(
  token: string | null | undefined,
  resolver: Resolver | null | undefined,
  args: unknown,
  ctx: ToolCtx = {},
  deps: ArtifactDeps = defaultDeps
) {
  const stage = ctx.artifacts
  if (!stage) throw new Error('artifact tools run only inside a chat turn')
  ctx.signal?.throwIfAborted()
  const name = resolver?.toolName || `${resolver?.action}_${resolver?.artifact}`
  const run = RUN[`${resolver?.artifact}:${resolver?.action}`]
  if (!run) throw new Error(`unknown artifact tool ${name}`)
  const res = resolver as Resolver // `run` exists only for a resolver, so it is set past the check above
  const a = (args && typeof args === 'object' ? args : {}) as ToolArgs
  const serialized = JSON.stringify(a)
  if (serialized.length > MAX_ARTIFACT_ARGS_CHARS) {
    throw new Error(`${name} arguments are too large (${serialized.length.toLocaleString('en-US')} characters; the limit is ${MAX_ARTIFACT_ARGS_CHARS.toLocaleString('en-US')}). Send less content, or split it across several sheets/slides/calls.`)
  }
  const key = `${name}:${serialized}`
  const already = stage.find(key)
  if (already) {
    return { resultText: `This ${res.artifact} was already created in this answer (${already.ref}); it is attached once. ${ATTACHED}`, chartCandidates: [] }
  }
  // the same artifact again in this answer (same title for a create, same source
  // for an update): the new version replaces the staged one, never a second artifact
  const sameAs = sameArtifactKey(res, a)
  // refused before any generation is spent
  if (stage.wouldExceed(sameAs)) throw new Error(`artifact limit reached: at most ${MAX_STAGED_ARTIFACTS} artifacts per answer`)
  const made = await run(token, a, ctx, deps)
  // a cancel that landed while the engine finished: nothing is staged
  ctx.signal?.throwIfAborted()
  const { ref, replaced } = stage.stage(ctx.toolCallId, made.block, key, { sameAs })
  const verb = res.artifact === 'chart' && (isDeckChartId(a.chart_id) || isSheetChartId(a.chart_id)) ? (replaced ? `replaces the earlier version of this ${isSheetChartId(a.chart_id) ? 'workbook' : 'deck'} in this answer` : 'staged as the next version of the same artifact') : res.artifact === 'chart' ? (replaced ? 'replaces the earlier restyle in this answer' : 'staged as a new chart derived from the original') : replaced ? 'replaces the earlier version in this answer' : res.action === 'update' ? 'staged as the next version of the same artifact' : 'created'
  const out: { resultText: string; chartCandidates: never[]; usage?: Usage } = { resultText: `${made.summary} ${verb} (${ref}). ${ATTACHED}`, chartCandidates: [] }
  if (made.usage) out.usage = made.usage
  return out
}

type ArtifactDeps = typeof defaultDeps
