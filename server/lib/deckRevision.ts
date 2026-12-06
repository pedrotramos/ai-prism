// N6: optimistic concurrency on a deck write (save and AI edit).
//
// The client names the revision it based the write on: `If-Match` header (a quoted or
// bare integer) or the body field `baseRevision`. The header wins when both are sent.
// A write whose base is not the deck's current revision is 409 deck_conflict and carries
// the current deck, so the studio can offer "reload theirs" / "keep mine". A write with
// no base (a tab opened before this shipped) is accepted and logged, so a deploy does not
// break open tabs; it still bumps the revision.
import { logger } from '../log.ts'
import { busyBody } from './artifactBusy.ts'
import type { BusyInfo } from './artifactBusy.ts'

// the slices of an Express request/response these helpers use
interface ReqLike {
  get?: (name: string) => string | undefined
  body?: { baseRevision?: unknown } | null
}
interface ResLike {
  status(code: number): { json(body: unknown): unknown }
}
type BaseRevision = { base: number | null; invalid?: undefined } | { invalid: true; base?: undefined }

export const DECK_CONFLICT = 'deck_conflict'
export const DECK_BUSY = 'deck_busy'
export const DECK_REVISION_INVALID = 'deck_revision_invalid'

/**
 * Reads the base revision of a request. Returns { base: number } | { base: null } (none sent)
 * | { invalid: true } (sent but not a positive integer).
 */
export function readBaseRevision(req: ReqLike): BaseRevision {
  const hdr = req.get?.('if-match')
  const raw = hdr != null && String(hdr).trim() !== '' ? String(hdr).trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1') : req.body?.baseRevision
  if (raw === undefined || raw === null || raw === '') return { base: null }
  const n = typeof raw === 'number' ? raw : /^\d+$/.test(String(raw)) ? Number(raw) : NaN
  return Number.isSafeInteger(n) && n >= 1 ? { base: n } : { invalid: true }
}

/** 400 for a malformed base. Returns true so a route can `if (refuseBadRevision(res, r)) return`. */
export function refuseBadRevision(res: ResLike, parsed: BaseRevision): boolean {
  if (!parsed.invalid) return false
  res.status(400).json({ error: DECK_REVISION_INVALID, code: DECK_REVISION_INVALID, message: 'revisão base inválida' })
  return true
}

/** The save carried no base revision: accepted, but worth knowing about while old tabs are open. */
export function warnMissingBase(route: string): void {
  logger.warn(`deck_revision_missing: ${route} had no base revision (a client from before the revision check)`)
}

export const REVISION_REQUIRED = 'revision_required'

/**
 * SH7: once an artifact is shared LIVE (several people save it), a write that names no base revision is refused with 428 revision_required:
 * "accepted and logged" was for tabs opened before SH4 shipped, and with live edit on a silent last-writer-wins would lose someone's work.
 * An artifact nobody shares keeps the old tolerance. Returns true so a route can `if (refuseMissingBase(res, rev, current)) return`.
 */
export function refuseMissingBase(res: ResLike, parsed: BaseRevision, artifact: { live_shared?: unknown } | null | undefined): boolean {
  if (parsed.invalid || parsed.base != null || artifact?.live_shared !== true) return false
  res.status(428).json({ error: REVISION_REQUIRED, code: REVISION_REQUIRED, message: 'este artefato é compartilhado ao vivo: envie a revisão em que a edição se baseia' })
  return true
}

/** Sends 409 deck_conflict with the current deck (already owner/member-scoped by getDeck). */
export function sendDeckConflict(res: ResLike, current: { revision?: unknown }): void {
  res.status(409).json({
    error: DECK_CONFLICT,
    code: DECK_CONFLICT,
    message: 'este deck foi alterado em outra aba ou por outra sessão',
    revision: current.revision,
    deck: current,
  })
}

/**
 * Sends 409 deck_busy {phase, retryAfterMs}: another edit holds the deck (an AI edit, the chat's own turn, the visual review: the lease lives
 * until it lapses). Sent BEFORE any model call, so nothing is spent. No deck content.
 */
export function sendDeckBusy(res: ResLike, info?: Partial<BusyInfo> | null): void {
  res.status(409).json(busyBody('deck', info))
}
