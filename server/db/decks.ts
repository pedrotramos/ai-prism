import { insertOwnedDeck } from '../ownerScopedWrites.ts'
import { artifactReadSql, artifactWriteSql } from '../domains/artifacts/artifactAccess.ts'
import { claimArtifact, readArtifactBusy, releaseArtifact } from '../domains/artifacts/artifactLease.ts'
import type { VersionedKind } from '../../shared/artifactVersions.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { readOnlyOf, liveSharedOf, touchSessionOfArtifact, VERSION_BUMP_SQL, NO_LIVE_LEASE_SQL, declareWrite } from './_internal.ts'
import type { Id, Row, StudioWriteOpts } from './_internal.ts'

// Decks are drawn by the model as a structured `deck` prism-block (see
// blocks.js) and persisted here so the Deck Studio can reload/edit/export
// them independent of the chat message's own stored content.
// Artifact inserts only materialize under a session the caller owns (same rule
// as addMessage): a guessed session id yields 404, never a row in someone else's thread.
export async function createDeck(userEmail: Ident, userToken: Ident, sessionId: Id, title: unknown, slides: unknown, meta?: unknown) {
  return withTx(userEmail, userToken, (c: DbClient) => insertOwnedDeck(c, userEmail, sessionId, title, slides, meta))
}

// Read access to an artifact (N1b, SH7): the two-branch SQL of server/artifactAccess.ts. The session

export async function getDeck(userEmail: Ident, userToken: Ident, deckId: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`SELECT d.id, d.session_id, d.title, d.slides, d.meta, d.revision, d.user_email, ${readOnlyOf('d', 'deck')} AS read_only,
           ${liveSharedOf('d', 'deck')} AS live_shared,
           EXISTS (SELECT 1 FROM chat_sessions vs WHERE vs.id = d.session_id) AS chat_visible
         FROM chat_decks d WHERE d.id = $1 AND ${artifactReadSql('d', '$2', 'deck')}`, [
      deckId,
      userEmail,
    ])
    if (!r.rows.length) return null
    const x = r.rows[0]
    // sessionId lets an editor pull the originating conversation for grounding (only when she can read that chat: an artifact-only
    // recipient gets none); kept off the enumerable spread so it never leaks into the persisted meta.
    return { id: String(x.id), sessionId: x.session_id != null && x.chat_visible === true ? String(x.session_id) : null, title: x.title, slides: x.slides || [], ...(x.meta || {}), revision: Number(x.revision), read_only: x.read_only === true, live_shared: x.live_shared === true }
  })
}

export function deckEditStatements(
  deckId: Id,
  userEmail: Ident,
  title: unknown,
  slides: unknown,
  meta: unknown,
  baseRevision: number | null = null,
  claim: string | null = null,
  bump = false
): [string, unknown[]][] {
  const params: unknown[] = [title, JSON.stringify(slides), JSON.stringify(meta || {}), deckId, userEmail]
  if (baseRevision != null) params.push(baseRevision)
  // an AI edit's write is fenced by its own lease token (QA r2): once its lease lapsed and a
  // successor took the deck, the old holder matches no row and cannot clear the successor's claim
  if (claim != null) params.push(claim)
  const claimParam = claim != null ? '$' + params.length : null
  return [
    [touchSessionOfArtifact('chat_decks'), [deckId, userEmail]],
    [
      `UPDATE chat_decks SET title = $1, slides = $2, meta = $3, revision = revision + 1, updated_at = NOW(), updated_by = $5,
              tweak_claim = NULL, tweak_claim_until = NULL${bump ? ', ' + VERSION_BUMP_SQL : ''}
        WHERE id = $4 AND ${artifactWriteSql('chat_decks', '$5', 'deck')}${baseRevision != null ? ' AND revision = $6' : ''}${claimParam ? ' AND tweak_claim = ' + claimParam + '::uuid' : ' AND ' + NO_LIVE_LEASE_SQL}
        RETURNING revision`,
      params,
    ],
  ]
}

/**
 * Saves a deck. Returns { revision } (the new one) on success, or null when no row matched:
 * the deck is gone / not the caller's, or (with `baseRevision`) it moved on since the
 * caller read it. The route tells the two apart by reading the deck again.
 */
export async function updateDeckSlides(
  userEmail: Ident,
  userToken: Ident,
  deckId: Id,
  title: unknown,
  slides: unknown,
  meta: unknown,
  baseRevision: number | null = null,
  claim: string | null = null,
  opts: StudioWriteOpts = {}
) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    let last: { rows: Row[] } | undefined
    // who is writing, for the head trigger's lease lock: the claim-fenced AI edit is the holder; a manual save holds nothing and is refused under a lease
    await declareWrite(c, claim, opts)
    for (const [sql, params] of deckEditStatements(deckId, userEmail, title, slides, meta, baseRevision, claim, claim != null || opts.commit === true)) last = await c.query(sql, params)
    const done = (last as { rows: Row[] }).rows
    return done.length ? { revision: Number((done[0] as Row).revision) } : null
  })
}

/** How long an AI edit may hold a deck before the lease lapses on its own (a crashed process). */
export const DECK_TWEAK_LEASE_SECONDS = 120

/**
 * Takes the AI-edit lease on a deck (N6) with ONE conditional UPDATE, before the model is called, so
 * nothing is held open across the call. It matches only a deck of the caller that is at `baseRevision`
 * (when given) and has no live lease. Returns { claim, revision } (the id to release with, and the
 * revision the final write must still match) or null when nothing matched: the deck is gone, moved
 * on, or another edit holds it (the route reads the deck again to tell which).
 * The lease is not an edit: revision and updated_at stay as they were.
 */
export async function claimDeckTweak(userEmail: Ident, userToken: Ident, deckId: Id, baseRevision: number | null = null) {
  const got = await claimArtifact(String(userEmail), userToken, 'deck', deckId, { baseRevision, phase: 'generating', seconds: DECK_TWEAK_LEASE_SECONDS })
  return got && 'lease' in got ? { claim: got.lease.claim, revision: got.lease.revision } : null // busy reads as null here: the route reads the deck again to tell which
}

/** Whether another edit holds the artifact right now: { phase, retryAfterMs } for the 409 <kind>_busy, or null (not held, or not readable by the caller). */
export const artifactBusy = (userEmail: Ident, userToken: Ident, kind: VersionedKind, id: Id) => readArtifactBusy(String(userEmail), userToken, kind, id)

/** Gives the lease back (an edit that ended without writing). Only the holder's own claim is cleared. */
export async function releaseDeckTweak(userEmail: Ident, userToken: Ident, deckId: Id, claim: unknown) {
  await releaseArtifact({ email: String(userEmail), token: userToken, kind: 'deck', id: String(deckId), claim: String(claim), revision: 0 })
}
