// The answer of a chat turn, written in ONE transaction (W2-14).
//
// Order inside the transaction: the session's chart candidates, the artifact
// rows (deck / spreadsheet / document) in block order, the assistant message,
// its tool trace, then the cancel check. withTx commits when the callback
// returns, so a cancel observed before COMMIT rolls back everything the turn
// produced, and a database error on any statement leaves no orphan artifact row.
// The prompt is not written here: it is the turn's input, committed by the route
// before the model runs (a cancelled turn keeps it; /continue answers it).
//
// A deck / spreadsheet / document block that names `of` (an update_* tool, or a text
// fence with "of") is the NEXT VERSION of that artifact, not a second one (item 19,
// versioning-v2): see server/db/artifactRevise.ts. The block is stamped with the
// same id and its versionNo. A block that cannot be revised is REFUSED, never
// inserted as a new artifact (ruling on PR #248, deltas e-h): its savepoint rolls back
// (a draft_seal included), the block is not stored, and a localized notice paragraph
// (pt, en, es) is appended to the answer's content INSIDE this transaction, so the
// message that persists says what did not happen. The final revision of an artifact
// clears its lease.
//
// Invariants (withTx may run the callback TWICE, see server/db/pool.js):
//   - pure on its inputs: the artifact ids are stamped onto a copy of `blocks`,
//     which is what the message stores and what is returned; the caller's
//     `blocks` is never mutated;
//   - database statements only: no gateway call, no SSE send, no usage flush;
//   - the cancel error is the signal's own reason (an AbortError), never
//     wrapped: spErrorAction matches on message text, and a wrapped message
//     carrying e.g. ETIMEDOUT would demote the service principal;
//   - the message is the assistant's.
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { reviseOwnedArtifact } from './artifactRevise.ts'
import { claimRunAnswerTx } from './turnRuns.ts'
import { dropBlocks, refusalNotices } from '../artifactRefusal.ts'
import type { RefusedEdit } from '../artifactRefusal.ts'
import {
  insertOwnedDeck,
  insertOwnedDocument,
  insertOwnedImage,
  insertOwnedMessage,
  insertOwnedSpreadsheet,
  insertOwnedToolCalls,
  updateOwnedChartCandidates,
} from '../ownerScopedWrites.ts'
import type { VersionedKind } from '../../shared/artifactVersions.ts'

type MessageInput = Omit<Parameters<typeof insertOwnedMessage>[2], 'sessionId' | 'role' | 'blocks'> & { role?: unknown }
type ToolTrace = Parameters<typeof insertOwnedToolCalls>[3]

// The blocks that need a row of their own (so their Studio can reload, edit and
// export them independent of the message), and the id each gets stamped with.
// any: an open bag: the block shapes belong to blocks.js (untyped)
type Block = Record<string, any>

/** The lease the turn holds on an artifact it revises (server/turnLeases.ts): the commit writes as its holder. */
export interface LeaseSource {
  get(kind: VersionedKind, id: string): { claim: string; review?: 'passed' | 'fixed' | 'incomplete' } | null
}

/** One artifact the answer made or revised: what the turn announces as `artifact_version` once the answer is committed. */
export interface CommittedVersion {
  kind: VersionedKind
  id: string
  versionNo: number
  source: 'chat_create' | 'chat_edit'
}

const ARTIFACT_BLOCKS: Record<string, { kind: VersionedKind; idField: string }> = {
  'deck-html': { kind: 'deck', idField: 'deckId' },
  spreadsheet: { kind: 'spreadsheet', idField: 'spreadsheetId' },
  document: { kind: 'document', idField: 'documentId' },
}

// the stored shape of each kind, written the same way by the INSERT and by a revision
export function contentOf(b: Block) {
  if (b.type === 'deck-html') {
    // pure-HTML deck: slides is an array of self-contained <section> strings;
    // meta.format='html' marks the format on reload (the Studio render path); meta.docVersion=2 is the slide document the deck renders and exports in
    // (the DS stylesheet layer, design-slides §4.2): older decks have none and stay v1
    return { title: b.title, deck: { slides: b.slides, meta: { audience: b.audience, author: b.author, format: 'html', docVersion: 2, ...(b.review ? { review: b.review } : {}) } } }
  }
  if (b.type === 'spreadsheet') {
    // the whole spec (title + sheets), so the export route can render the .xlsx
    const spec: Record<string, unknown> = { title: b.title, sheets: b.sheets }
    // the workbook's how-to-use notes (sanitizeSpreadsheet keeps them): the export
    // and the AI edit read them from the stored spec, so they must be saved with it
    if (Array.isArray(b.instructions) && b.instructions.length) spec.instructions = b.instructions
    return { title: b.title, spreadsheet: { spec } }
  }
  return { title: b.title, document: { markdown: b.markdown } }
}

type Inserted = { stamp: Record<string, unknown>; version: CommittedVersion | null } | { refused: RefusedEdit } | null

async function insertArtifact(c: DbClient, userEmail: Ident, sessionId: unknown, b: Block, leases: LeaseSource | undefined, final: boolean): Promise<Inserted> {
  const target = ARTIFACT_BLOCKS[b.type]
  if (target) {
    const content = contentOf(b)
    // a chat edit (`of`): the same artifact, the next version, or REFUSED. It is never a new row: that was the duplicate item 19 reports.
    const of = b.of as { kind?: unknown; id?: unknown } | undefined
    if (of) {
      if (of.kind !== target.kind || typeof of.id !== 'string') return { refused: { kind: target.kind, id: String(of.id ?? ''), reason: 'gone' } }
      const done = await reviseOwnedArtifact(c, String(userEmail), sessionId, target.kind, of.id, content, leases?.get(target.kind, of.id) ?? null, { final })
      if ('refused' in done) return done
      return { stamp: { [target.idField]: of.id, versionNo: done.versionNo }, version: { kind: target.kind, id: of.id, versionNo: done.versionNo, source: 'chat_edit' } }
    }
    let id: string
    if (b.type === 'deck-html') id = await insertOwnedDeck(c, userEmail, sessionId, content.title, content.deck!.slides, content.deck!.meta)
    else if (b.type === 'spreadsheet') id = await insertOwnedSpreadsheet(c, userEmail, sessionId, content.title, content.spreadsheet!.spec)
    else id = await insertOwnedDocument(c, userEmail, sessionId, content.title, content.document!.markdown)
    return { stamp: { [target.idField]: id, versionNo: 1 }, version: { kind: target.kind, id, versionNo: 1, source: 'chat_create' } }
  }
  if (b.type === 'image' && b.pendingImage) {
    // generate_image only wrote the bytes to the Volume; its row is written here, in
    // the answer's transaction, so a cancelled or failed turn leaves no chat_images row
    return { stamp: { imageId: await insertOwnedImage(c, userEmail, sessionId, b.pendingImage) }, version: null }
  }
  return null
}

export type TurnAnswerInput = {
  sessionId: string | number
  /** the engine's own run (id and the instance that holds it): the answer is claimed on THAT run only. Absent: no run to arbitrate (legacy boot) */
  run?: { id: string; instanceId: string } | null
  chartState?: { nextId: number; items: unknown[] } | null
  blocks?: Block[]
  message: MessageInput
  toolTrace?: ToolTrace
  leases?: LeaseSource
  refused?: readonly RefusedEdit[]
  lang?: string
}
export type TurnAnswerResult = {
  id: string
  created_at: unknown
  blocks: Block[]
  versions: CommittedVersion[]
  refused: RefusedEdit[]
  content: string
  /** the engine's run had ended and the chat has a newer live run: nothing was written (id is empty) */
  dropped?: true
  /** the engine's run had ended, nothing else was live: the late answer was kept, unclaimed */
  late?: 'kept'
}

/**
 * Writes the answer of a turn as one unit of work.
 *
 * @param {string} userEmail
 * @param {string} userToken
 * @param {{ sessionId: string|number, chartState?: { nextId: number, items: unknown[] } | null,
 *           blocks?: Array<Record<string, any>>, message: Record<string, any>,
 *           toolTrace?: unknown[], leases?: { get(kind, id): { claim: string } | null },
 *           refused?: RefusedEdit[], lang?: string }} answer
 *   `message` is insertOwnedMessage's input without sessionId and blocks (content,
 *   reasoning, model, token counts, variantGroup, mediaProcessing, intentClassify, modelRoute, sources:
 *   the answer's resolved source list, stored in the same row, C2). `leases` are the
 *   artifact leases the turn holds (a revision writes as their holder). `refused` are the edits
 *   the turn already refused (a tool call, a dropped fence): they get their notice in the same
 *   message; `lang` (pt, en, es) is the language of the notices.
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<{ id: string, created_at: Date, blocks: Array<Record<string, any>>, versions: CommittedVersion[], refused: RefusedEdit[], content: string }>}
 *   the message row and the blocks as stored (with their artifact ids and versionNo), the
 *   version each artifact became, every refused edit (the passed-in ones, then those this
 *   commit found) and the content as stored (the notices included). Rejects with the signal's own reason when it aborts
 *   before COMMIT (nothing is written).
 */
export async function commitTurnAnswer(
  userEmail: Ident,
  userToken: Ident,
  answer: TurnAnswerInput,
  { signal }: { signal?: AbortSignal } = {}
): Promise<TurnAnswerResult> {
  const { message } = answer
  if (message?.role != null && message.role !== 'assistant') {
    throw new TypeError(`commitTurnAnswer writes the assistant's answer, not a ${message.role} message`)
  }
  // already cancelled: do not even take a connection
  signal?.throwIfAborted()
  return withTx(userEmail, userToken, (c) => commitTurnAnswerTx(c, userEmail, answer, signal))
}

/** The body of commitTurnAnswer on a client already inside an identity transaction (the unit the arbitration tests drive). */
export async function commitTurnAnswerTx(
  c: DbClient,
  userEmail: Ident,
  answer: TurnAnswerInput,
  signal?: AbortSignal
): Promise<TurnAnswerResult> {
  const { sessionId, chartState, blocks = [], message, toolTrace = [], leases, refused: alreadyRefused = [], lang = 'pt' } = answer
  await c.query('SAVEPOINT turn_answer')
  // a fresh copy on every run of the callback (withTx may rerun it)
  const copies = blocks.map((b) => ({ ...b }))
  const versions: CommittedVersion[] = []
  const refused: RefusedEdit[] = [...alreadyRefused]
  const drop = new Set<number>()
  if (chartState) await updateOwnedChartCandidates(c, userEmail, sessionId, chartState)
  // only the LAST revision of an artifact in this answer clears its lease: an earlier one would take it from the next
  const lastRevision = new Map<string, number>()
  copies.forEach((b, i) => {
    const of = b.of as { kind?: unknown; id?: unknown } | undefined
    if (of && ARTIFACT_BLOCKS[b.type]) lastRevision.set(`${of.kind}:${of.id}`, i)
  })
  for (const [i, b] of copies.entries()) {
    const of = b.of as { kind?: unknown; id?: unknown } | undefined
    const done = await insertArtifact(c, userEmail, sessionId, b, leases, !of || lastRevision.get(`${of.kind}:${of.id}`) === i)
    if (done && 'refused' in done) {
      drop.add(i)
      if (!refused.some((r) => r.kind === done.refused.kind && r.id === done.refused.id)) refused.push(done.refused)
      continue
    }
    if (done) Object.assign(b, done.stamp)
    if (done?.version) versions.push(done.version)
    delete b.pendingImage // the staged insert is spent: never stored on the message
    delete b.of // server-only: it said which artifact this block revises, it is never stored
    delete b.staged // server-only: the mark of a tool-made block
  }
  // a refused block is not stored and leaves no placeholder behind; the notices say what did not happen
  const trimmed = dropBlocks(String(message?.content ?? ''), copies, drop)
  const stored = trimmed.blocks
  const notices = refusalNotices(refused, lang)
  const content = notices ? (trimmed.content ? `${trimmed.content}\n\n${notices}` : notices) : trimmed.content
  const row = await insertOwnedMessage(c, userEmail, {
    ...message,
    content,
    sessionId,
    role: 'assistant',
    blocks: stored.length ? stored : null,
  })
  if (toolTrace.length) await insertOwnedToolCalls(c, userEmail, row.id, toolTrace)
  // the engine and the shutdown salvage (server/db/turnRuns.ts salvageTurnRunTx) arbitrate on turn_runs.message_id: if the salvage got there first,
  // nothing of this answer is kept (artifacts and versions included) and its row is returned
  // the engine and the shutdown salvage (server/db/turnRuns.ts salvageTurnRunTx) arbitrate on turn_runs.message_id of THIS turn's run: if the salvage
  // got there first, nothing of this answer is kept (artifacts and versions included) and its row is returned; if the run is no longer ours and the
  // chat has a newer run, nothing is written at all (a late commit must not add a second assistant row next to the successor's turn)
  const claim = answer.run ? await claimRunAnswerTx(c, String(userEmail), answer.run, sessionId, row.id) : null
  if (claim?.state === 'dropped') {
    await c.query('ROLLBACK TO SAVEPOINT turn_answer')
    return { id: '', created_at: null, blocks: [], versions: [], refused: [...alreadyRefused], content: '', dropped: true }
  }
  if (claim?.state === 'lost') {
    await c.query('ROLLBACK TO SAVEPOINT turn_answer')
    const won = (await c.query(`SELECT id, created_at, content, blocks FROM chat_messages WHERE id = $1`, [claim.messageId])).rows[0]
    return { id: String(won.id), created_at: won.created_at, blocks: (won.blocks as Block[] | null) ?? [], versions: [], refused: [...alreadyRefused], content: String(won.content ?? '') }
  }
  await c.query('RELEASE SAVEPOINT turn_answer')
  // the last check before COMMIT: a cancel observed up to here rolls it all back
  signal?.throwIfAborted()
  // chart blocks come back with their chartId (stamped on the row insertOwnedMessage wrote): the stream announces what the row stores
  return { id: row.id, created_at: row.created_at, blocks: (row.blocks as Block[] | undefined) ?? stored, versions, refused, content, ...(claim?.state === 'kept' ? { late: 'kept' as const } : {}) }
}

