// A chat edit that cannot be applied is REFUSED, visibly: never copied (versioning-v2, architect ruling on PR #248, design-versioning.md §12 deltas e-g).
//
// The invariant: a block that names an existing artifact (`of`: an update_* tool, or a text fence with "of") lands on that artifact as vN+1, or it lands
// NOWHERE. It never becomes a new row. This module is the pure half of that rule, shared by the tools, the fence pass and the commit:
//
//   REFUSAL_REASONS   the closed set: busy (another holder has a live lease), read_only (the caller can read it but not write it), gone (deleted, or never
//                     there for this caller: a stranger's artifact reads as gone, nothing is confirmed), other_chat (it belongs to another conversation)
//   refusalNotice(s)  the localized paragraph (pt, en, es) that is persisted with the assistant message, in the style of the other turn notices
//   refusalEvent      the `artifact_edit_refused` stream event: ids and reason only, busy adds the phase and the time left; never a title, a claim or content
//   refusalToolText   what the update_* tool hands back to the MODEL (English, instructions): what happened and what not to do
//   applyEditRefusals the fence pass: a fence naming a refused artifact, or a same-kind fence bound by a refused tool call of the turn, is dropped and the
//                     {{block:N}} placeholders are renumbered
//
// No database, no gateway: the classification of a refusal (which reason) reads the row and lives in server/db/artifactRevise.ts.
import type { ArtifactPhase, VersionedKind } from '../../../shared/artifactVersions.ts'

export const REFUSAL_REASONS = Object.freeze(['busy', 'read_only', 'gone', 'other_chat'] as const)
export type RefusalReason = (typeof REFUSAL_REASONS)[number]

/** One artifact edit that did not land. `title` is the head title the CALLER can read (never one she cannot): it is for the notice only, never for the event. */
export interface RefusedEdit {
  kind: VersionedKind
  id: string
  reason: RefusalReason
  /** busy only: the phase the lease shows, and how long until it lapses */
  phase?: Exclude<ArtifactPhase, 'idle'>
  retryAfterMs?: number
  title?: string
}

// ---------------------------------------------------------------- the notice (persisted with the message)

type Lang = 'pt' | 'en' | 'es'
const KIND_WORD: Record<Lang, Record<VersionedKind, string>> = {
  pt: { deck: 'este deck', spreadsheet: 'esta planilha', document: 'este documento' },
  en: { deck: 'this deck', spreadsheet: 'this spreadsheet', document: 'this document' },
  es: { deck: 'este deck', spreadsheet: 'esta hoja de cálculo', document: 'este documento' },
}
const PHASE_WORD: Record<Lang, Record<'generating' | 'reviewing', string>> = {
  pt: { generating: 'gerando', reviewing: 'em revisão visual' },
  en: { generating: 'generating', reviewing: 'in visual review' },
  es: { generating: 'generándose', reviewing: 'en revisión visual' },
}

/** One short line from a title: no markup, no newlines, no placeholder syntax, bounded. The title is user-controlled text that lands in the answer. */
function safeTitle(title: string | undefined): string {
  const t = String(title ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\{\{|\}\}/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[«»“”"`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return t.length > 80 ? `${t.slice(0, 79)}…` : t
}

const langOf = (lang: unknown): Lang => (lang === 'en' || lang === 'es' ? lang : 'pt')

/** The paragraph for one refusal, in the turn's language (pt, en or es; anything else is pt). One line, no markup. */
export function refusalNotice(r: RefusedEdit, lang: unknown = 'pt'): string {
  const l = langOf(lang)
  const what = KIND_WORD[l][r.kind]
  const title = safeTitle(r.title)
  const phase = r.phase ? PHASE_WORD[l][r.phase === 'reviewing' ? 'reviewing' : 'generating'] : PHASE_WORD[l].generating
  if (l === 'en') {
    const name = title ? `“${title}”` : what
    switch (r.reason) {
      case 'busy':
        return `ℹ️ I did not change ${name}: it is being edited right now (${phase}). Nothing was changed; ask again in a moment or use Regenerate.`
      case 'read_only':
        return `ℹ️ I did not change ${name}: you can view ${title ? what : 'it'} but not edit it. Ask its owner, or ask for a copy.`
      case 'other_chat':
        return `ℹ️ I did not change ${name}: it belongs to another chat. Open it there to edit it.`
      default:
        return `ℹ️ I did not change ${what}: it no longer exists.`
    }
  }
  if (l === 'es') {
    const name = title ? `«${title}»` : what
    switch (r.reason) {
      case 'busy':
        return `ℹ️ No modifiqué ${name}: se está editando ahora (${phase}). No se cambió nada; pídelo de nuevo en un momento o usa Regenerar.`
      case 'read_only':
        return `ℹ️ No modifiqué ${name}: puedes verlo pero no editarlo. Pídeselo a su dueño, o pide una copia.`
      case 'other_chat':
        return `ℹ️ No modifiqué ${name}: pertenece a otra conversación. Ábrelo allí para editarlo.`
      default:
        return `ℹ️ No modifiqué ${what}: ya no existe.`
    }
  }
  const name = title ? `«${title}»` : what
  switch (r.reason) {
    case 'busy':
      return `ℹ️ Não alterei ${name}: ele está sendo editado agora (${phase}). Nada foi mudado; peça de novo em instantes ou use Regenerar.`
    case 'read_only':
      return `ℹ️ Não alterei ${name}: você pode ver, mas não editar. Peça ao dono, ou peça uma cópia.`
    case 'other_chat':
      return `ℹ️ Não alterei ${name}: ele pertence a outra conversa. Abra-o lá para editar.`
    default:
      return `ℹ️ Não alterei ${what}: ele não existe mais.`
  }
}

/** One paragraph per refused artifact, in order, deduplicated by (kind, id). Empty when nothing was refused. */
export function refusalNotices(list: readonly RefusedEdit[], lang: unknown = 'pt'): string {
  const seen = new Set<string>()
  const out: string[] = []
  for (const r of list) {
    const key = `${r.kind}:${r.id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(refusalNotice(r, lang))
  }
  return out.join('\n\n')
}

// ---------------------------------------------------------------- the event and the tool text

/** The `artifact_edit_refused` event (stable name: item 28 may count it). Ids and reason only; phase and retryAfterMs for busy. No title, no claim, no content. */
export function refusalEvent(r: RefusedEdit) {
  return {
    type: 'artifact_edit_refused' as const,
    artifactKind: r.kind,
    artifactId: r.id,
    reason: r.reason,
    ...(r.reason === 'busy' && r.phase ? { phase: r.phase } : {}),
    ...(r.reason === 'busy' && r.retryAfterMs != null ? { retryAfterMs: r.retryAfterMs } : {}),
  }
}

const TOOL_SENTENCE: Record<RefusalReason, (r: RefusedEdit) => string> = {
  busy: (r) => `it is being edited right now (${r.phase ?? 'generating'})`,
  read_only: () => 'you can read it but not edit it',
  gone: () => 'it was not found',
  other_chat: () => 'it belongs to another chat',
}

/** What an update_* tool returns to the model when the edit cannot land: what happened, and what not to do about it. Never a title. */
export function refusalToolText(r: RefusedEdit): string {
  return `${r.kind} ${r.id} was not changed: ${TOOL_SENTENCE[r.reason](r)}. Do not write this ${r.kind} in your answer and do not create a new one unless the user asks for a copy.`
}

// ---------------------------------------------------------------- the fence pass

const KIND_OF_BLOCK: Record<string, VersionedKind> = { 'deck-html': 'deck', spreadsheet: 'spreadsheet', document: 'document' }
type Block = Record<string, any> // an open bag: the block shapes belong to blocks.ts

/** The turn's lease registry, as the fence pass uses it (server/domains/chat/turnLeases.ts). */
export interface RefusalLeases {
  acquire(kind: VersionedKind, id: string): Promise<{ lease: unknown } | { busy: true; phase: 'generating' | 'reviewing'; retryAfterMs: number } | null>
  classify(kind: VersionedKind, id: string): Promise<RefusedEdit>
  refuse(r: RefusedEdit): void
  isRefused(kind: VersionedKind, id: string): boolean
  refusedOfKind(kind: VersionedKind): RefusedEdit[]
}

/**
 * Removes blocks from an answer: their {{block:N}} placeholders go (the paragraph break stays) and the rest are renumbered to match the shorter list.
 * Pure on its inputs.
 */
export function dropBlocks(content: string, blocks: readonly Block[], drop: ReadonlySet<number>): { content: string; blocks: Block[] } {
  if (!drop.size) return { content, blocks: [...blocks] }
  const next = new Map<number, number>()
  const kept: Block[] = []
  blocks.forEach((b, i) => {
    if (drop.has(i)) return
    next.set(i, kept.length)
    kept.push(b)
  })
  const out = String(content ?? '')
    .replace(/\{\{block:(\d+)\}\}/g, (_m, n: string) => (next.has(Number(n)) ? `{{block:${next.get(Number(n))}}}` : ''))
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { content: out, blocks: kept }
}

/**
 * The fence pass, after the answer's blocks are parsed: nothing here may turn an edit into a new artifact.
 *   - a block naming an artifact (`of`) keeps it only if the turn can hold that artifact's lease; otherwise the refusal is recorded (with its reason) and the
 *     block is DROPPED, never converted;
 *   - a block of a versioned kind WITHOUT `of`, in a turn whose update_* tool of that kind was refused, is the model writing the artifact inline after the tool
 *     said no: it is dropped too (one refused artifact of that kind or several; turn-scoped evidence, no title heuristic). Tool-staged blocks are never touched
 *     (`staged` is set by the parser from the server's own record of the fences it injected, never from the block's JSON), and a kind nobody refused is never touched.
 * `leases` null (a headless run): a block naming an artifact is dropped, since nothing can hold its lease.
 */
export async function applyEditRefusals(content: string, blocks: readonly Block[], leases: RefusalLeases | null): Promise<{ content: string; blocks: Block[] }> {
  const toolRefusedKinds = new Set<VersionedKind>()
  for (const k of ['deck', 'spreadsheet', 'document'] as const) if (leases?.refusedOfKind(k).length) toolRefusedKinds.add(k)
  const drop = new Set<number>()
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!
    const kind = KIND_OF_BLOCK[b?.type]
    if (!kind) continue
    const of = b.of as { kind?: VersionedKind; id?: string } | undefined
    if (of) {
      const ofKind = of.kind ?? kind
      const id = String(of.id)
      if (!leases) {
        drop.add(i)
        continue
      }
      if (leases.isRefused(ofKind, id)) {
        drop.add(i)
        continue
      }
      const got = await leases.acquire(ofKind, id)
      if (got && 'lease' in got) continue // the turn holds it: the commit lands this block as vN+1
      drop.add(i)
      if (got && 'busy' in got) leases.refuse({ kind: ofKind, id, reason: 'busy', phase: got.phase, retryAfterMs: got.retryAfterMs, title: (await leases.classify(ofKind, id)).title })
      else leases.refuse(await leases.classify(ofKind, id))
      continue
    }
    if (!b.staged && toolRefusedKinds.has(kind)) drop.add(i)
  }
  return dropBlocks(content, blocks, drop)
}
