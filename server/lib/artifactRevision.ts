// SH4: optimistic concurrency on a spreadsheet or document write (save and AI edit), the same
// contract as decks (lib/deckRevision.ts, N6): the client names the revision it based the write on
// (`If-Match` or body `baseRevision`); a stale base is 409 <kind>_conflict with the current
// artifact; a second simultaneous AI edit is 409 <kind>_busy before any model spend.
import { logger } from '../log.ts'

export { readBaseRevision, refuseMissingBase } from './deckRevision.ts'
import { readBaseRevision } from './deckRevision.ts'

interface ResLike {
  status(code: number): { json(body: unknown): unknown }
}
type BaseRevision = ReturnType<typeof readBaseRevision>
export type ArtifactKind = 'spreadsheet' | 'document'

const MESSAGES: Record<ArtifactKind, { conflict: string; busy: string }> = {
  spreadsheet: {
    conflict: 'esta planilha foi alterada em outra aba ou por outra sessão',
    busy: 'outra edição com IA está em andamento nesta planilha; tente de novo em instantes',
  },
  document: {
    conflict: 'este documento foi alterado em outra aba ou por outra sessão',
    busy: 'outra edição com IA está em andamento neste documento; tente de novo em instantes',
  },
}

export const conflictCode = (kind: ArtifactKind) => `${kind}_conflict`
export const busyCode = (kind: ArtifactKind) => `${kind}_busy`
export const invalidCode = (kind: ArtifactKind) => `${kind}_revision_invalid`

/** 400 for a malformed base. Returns true so a route can `if (refuseBadRevision(res, kind, r)) return`. */
export function refuseBadRevision(res: ResLike, kind: ArtifactKind, parsed: BaseRevision): boolean {
  if (!parsed.invalid) return false
  res.status(400).json({ error: invalidCode(kind), code: invalidCode(kind), message: 'revisão base inválida' })
  return true
}

/** The save carried no base revision: accepted (a tab opened before this shipped), but worth knowing about. */
export function warnMissingBase(kind: ArtifactKind, route: string): void {
  logger.warn(`${kind}_revision_missing: ${route} had no base revision (a client from before the revision check)`)
}

/** Sends 409 <kind>_conflict with the current artifact (already owner/member-scoped by the getter). */
export function sendConflict(res: ResLike, kind: ArtifactKind, current: { revision?: unknown }): void {
  res.status(409).json({ error: conflictCode(kind), code: conflictCode(kind), message: MESSAGES[kind].conflict, revision: current.revision, [kind]: current })
}

/** Sends 409 <kind>_busy: another AI edit holds the artifact. Sent BEFORE any model call; no content. */
export function sendBusy(res: ResLike, kind: ArtifactKind): void {
  res.status(409).json({ error: busyCode(kind), code: busyCode(kind), message: MESSAGES[kind].busy })
}
