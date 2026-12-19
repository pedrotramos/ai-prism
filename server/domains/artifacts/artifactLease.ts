// The artifact lease (N6, generalised to the three versioned kinds): the one place that takes, renews, phases and gives back the AI-edit lease, and that
// arms the database lock for a write. Item 15 (the visual review) and the write paths of versioning-v2 build on this contract (design-versioning.md §4.7).
//
// What the lease is. `tweak_claim` (a UUID, never sent to a client) and `tweak_claim_until` on the head row (0014, 0021), plus `version_phase` (0036):
// while the lease is live the artifact is `generating` or `reviewing` and nobody else may write its content. The holder renews it (30 s) inside a
// 120 s TTL, so a crashed process frees the artifact on its own and an open version it left is sealed `incomplete` by the next write.
//
// Who enforces it. The routes check the lease and answer 409 `<kind>_busy {phase, retryAfterMs}`; the head trigger (aipv_head_before) raises 55006 as the
// backstop, UNCONDITIONALLY (0038): a content write under a live lease is refused unless the transaction is the holder's (`app.artifact_claim` = the live
// claim: withLeaseWrite, or the claim-fenced final write in db.ts). There is no opt-out setting any more; a write path that forgot every helper is refused too.
//
// This module reads and writes only through withTx (identity + RLS) and repeats the write rule in every WHERE (artifactWriteSql): isolation is
// app-level too. It must not import server/db.ts (db.ts delegates here).
import { randomUUID } from 'node:crypto'
import { artifactReadSql, artifactWriteSql } from './artifactAccess.ts'
import { withTx } from '../../db/pool.ts'
import { logger } from '../../log.ts'
import type { DbClient, Ident } from '../../db/pool.ts'
import { ARTIFACT_LEASE_SECONDS } from '../../../shared/artifactVersions.ts'
import type { ArtifactPhase, VersionSource, VersionedKind } from '../../../shared/artifactVersions.ts'

export const LEASE_TABLE: Record<VersionedKind, string> = Object.freeze({ deck: 'chat_decks', spreadsheet: 'chat_spreadsheets', document: 'chat_documents' })

/** A lease the caller holds. `claim` is the fence token: it never leaves the server. */
export interface ArtifactLease {
  email: string
  token: Ident
  kind: VersionedKind
  id: string
  claim: string
  /** the revision the lease was taken at (the final write must still match it) */
  revision: number
  /** the artifact's version_no when the lease was taken (0 = a legacy, unversioned row); absent on a lease built by hand */
  versionNo?: number
  /** the visual-review outcome the final write records on the version it makes (set by the holder when its review ends; absent = none) */
  review?: 'passed' | 'fixed' | 'incomplete'
}

export type ClaimResult = { lease: ArtifactLease } | { busy: true; phase: ArtifactPhase; until: Date | null } | null

const tableOf = (kind: VersionedKind): string => {
  const t = LEASE_TABLE[kind]
  if (!t) throw new Error(`unknown artifact kind: ${String(kind)}`)
  return t
}
const ID = /^\d{1,18}$/
const validId = (id: unknown): string | null => (typeof id === 'string' || typeof id === 'number') && ID.test(String(id)) ? String(id) : null

/**
 * Takes the lease with ONE conditional UPDATE, before the model is called, so nothing is held open across the call. It matches only an artifact the
 * caller may WRITE, at `baseRevision` (when given), with no live lease. The lease is not an edit: revision and updated_at stay as they were.
 *   { lease }            taken
 *   { busy, phase, until } another edit holds it (the phase the UI shows, and when it lapses by itself)
 *   null                 gone, not the caller's, or moved on since `baseRevision` (the route reads the artifact again to tell which)
 */
export async function claimArtifact(
  email: string,
  token: Ident,
  kind: VersionedKind,
  id: unknown,
  { baseRevision = null, phase = 'generating', seconds = ARTIFACT_LEASE_SECONDS }: { baseRevision?: number | null; phase?: 'generating' | 'reviewing'; seconds?: number } = {}
): Promise<ClaimResult> {
  const table = tableOf(kind)
  const aid = validId(id)
  if (!aid) return null
  const claim = randomUUID()
  return withTx(email, token, async (c: DbClient): Promise<ClaimResult> => {
    const r = await c.query(
      `UPDATE ${table} SET tweak_claim = $3, tweak_claim_until = now() + ($4 || ' seconds')::interval, version_phase = $6
        WHERE id = $1 AND ${artifactWriteSql(table, '$2', kind)} AND ($5::int IS NULL OR revision = $5::int)
          AND (tweak_claim_until IS NULL OR tweak_claim_until < now())
        RETURNING revision, version_no`,
      [aid, email, claim, String(seconds), baseRevision, phase]
    )
    if (r.rows.length) return { lease: { email, token, kind, id: aid, claim, revision: Number(r.rows[0].revision), versionNo: Number(r.rows[0].version_no) } }
    // no row: held by someone (busy), or not there / not the caller's / a stale base (null). The write rule is repeated so a stranger learns nothing.
    const held = await c.query(
      `SELECT version_phase, tweak_claim_until FROM ${table} WHERE id = $1 AND ${artifactWriteSql(table, '$2', kind)} AND tweak_claim_until > now()
          AND ($3::int IS NULL OR revision = $3::int)`,
      [aid, email, baseRevision]
    )
    if (!held.rows.length) return null
    const phaseNow = held.rows[0].version_phase as ArtifactPhase
    return { busy: true, phase: phaseNow === 'reviewing' ? 'reviewing' : 'generating', until: held.rows[0].tweak_claim_until ? new Date(held.rows[0].tweak_claim_until) : null }
  })
}

/**
 * Moves the lease between `generating` and `reviewing` and renews it. false = the lease is lost (another holder has the artifact, or it was released):
 * the caller stops writing. `review` records the visual-review outcome on the open version, when one exists (it amends, never creates, a version).
 */
export async function setArtifactPhase(lease: ArtifactLease, phase: 'generating' | 'reviewing', review?: 'passed' | 'fixed' | 'incomplete', seconds = ARTIFACT_LEASE_SECONDS): Promise<boolean> {
  const table = tableOf(lease.kind)
  return withTx(lease.email, lease.token, async (c: DbClient) => {
    if (review) await c.query(`SELECT set_config('app.version_review', $1, true)`, [review])
    await c.query(HOLDER_SQL, [lease.claim])
    // an expired lease is already lost: it is never revived before a successor claims it
    const r = await c.query(
      `UPDATE ${table} SET version_phase = $4, tweak_claim_until = now() + ($5 || ' seconds')::interval
        WHERE id = $1 AND ${artifactWriteSql(table, '$2', lease.kind)} AND tweak_claim = $3::uuid AND tweak_claim_until > now() RETURNING id`,
      [lease.id, lease.email, lease.claim, phase, String(seconds)]
    )
    return r.rows.length > 0
  })
}

/** Renews the lease (the holder calls it every 30 s). false = lost. */
export async function renewArtifactLease(lease: ArtifactLease, seconds = ARTIFACT_LEASE_SECONDS): Promise<boolean> {
  const table = tableOf(lease.kind)
  return withTx(lease.email, lease.token, async (c: DbClient) => {
    // the holder's claim, so the trigger knows this is the holder and leaves its open version open; and only an unexpired claim renews
    await c.query(HOLDER_SQL, [lease.claim])
    const r = await c.query(
      `UPDATE ${table} SET tweak_claim_until = now() + ($4 || ' seconds')::interval
        WHERE id = $1 AND ${artifactWriteSql(table, '$2', lease.kind)} AND tweak_claim = $3::uuid AND tweak_claim_until > now() RETURNING id`,
      [lease.id, lease.email, lease.claim, String(seconds)]
    )
    return r.rows.length > 0
  })
}

/**
 * Gives the lease back (an edit that ended without writing, or the turn's `finally`). Idempotent and holder-only: only the lease's own claim is cleared,
 * so a holder whose lease lapsed and was taken over cannot free its successor. An open version it left is sealed by the trigger.
 */
export async function releaseArtifact(lease: ArtifactLease): Promise<void> {
  const table = tableOf(lease.kind)
  await withTx(lease.email, lease.token, async (c: DbClient) => {
    await c.query(HOLDER_SQL, [lease.claim])
    await c.query(
      `UPDATE ${table} SET tweak_claim = NULL, tweak_claim_until = NULL, version_phase = 'idle'
        WHERE id = $1 AND ${artifactWriteSql(table, '$2', lease.kind)} AND tweak_claim = $3::uuid`,
      [lease.id, lease.email, lease.claim]
    )
  })
}

/** Declares the transaction the HOLDER's: the head trigger then lets its content write through the lock and keeps its open version open. */
export const HOLDER_SQL = `SELECT set_config('app.artifact_claim', $1, true)`
/**
 * Declares the content write that follows on `c` (same transaction) the holder's, or a manual write: the head trigger refuses (55006) a write under a
 * live lease unless `lease` is it, and records `source` on the version it writes. `lease` null = a write that holds no lease: refused while another
 * edit holds one. The lock is on by default; this only says who is writing. Transaction-local settings: a client cannot set them, and they vanish
 * with the transaction.
 */
export async function withLeaseWrite(c: DbClient, lease: Pick<ArtifactLease, 'claim'> | null, source: VersionSource): Promise<void> {
  // `app.version_review` is cleared with them: the review outcome belongs to ONE write (the one that sets it right after this call, and resets it when it is done), so a
  // later write of another artifact in the same transaction never inherits it
  await c.query(`SELECT set_config('app.artifact_claim', $1, true), set_config('app.version_source', $2, true), set_config('app.version_review', '', true)`, [lease?.claim ?? '', source])
}

/**
 * Whether another edit holds the artifact right now, and what the caller should wait for: { phase, retryAfterMs } from the live lease on the row, read under
 * the CALLER'S RLS (and the read rule repeated in the WHERE): a stranger, or an artifact that is gone, reads as null, so a 409 `<kind>_busy` tells nobody
 * more than the artifact's own readers may know. `phase` is the phase the lease shows (generating or reviewing); `retryAfterMs` runs until the lease lapses.
 */
export async function readArtifactBusy(email: string, token: Ident, kind: VersionedKind, id: unknown): Promise<{ phase: 'generating' | 'reviewing'; retryAfterMs: number } | null> {
  const table = tableOf(kind)
  const aid = validId(id)
  if (!aid) return null
  return withTx(email, token, async (c: DbClient) => {
    const r = await c.query(
      `SELECT version_phase, GREATEST(1, CEIL(EXTRACT(EPOCH FROM (tweak_claim_until - now())) * 1000))::int AS retry_ms
         FROM ${table} WHERE id = $1 AND ${artifactReadSql(table, '$2', kind)} AND tweak_claim_until > now()`,
      [aid, email]
    )
    if (!r.rows.length) return null
    return { phase: r.rows[0].version_phase === 'reviewing' ? 'reviewing' : 'generating', retryAfterMs: Number(r.rows[0].retry_ms) }
  })
}

/** How often the holder renews its lease while it works (the lease is 120 s; a third of it would do, 30 s is the design's). */
export const LEASE_RENEW_MS = 30_000

/**
 * Keeps `lease` alive while its holder works (a preview tweak, a turn): renews it every `everyMs`, and stops by itself ONLY when a renewal answers a definitive
 * "lost" (another holder took it, the row is gone, the caller lost access): nothing is written after a loss, so there is nothing to keep. A renewal that
 * THROWS (a pool reset, a token rotation) is not a loss: it is reported and tried again on the next tick, because a long generation (40 slides can outlast
 * the 120 s lease) that let its lease lapse on one transient error would see its expensive edit refused at the commit (design-versioning.md §12 delta i).
 * Returns the `stop` function: the holder calls it before it gives the lease back (idempotent). The timer never keeps the process alive.
 * `stop()` cannot recall a renewal whose transaction is already running: it only prevents the NEXT one. `stop.drained()` resolves once that one (if any)
 * has finished, so a caller that must observe "nothing writes any more" waits for it instead of sleeping.
 */
export function keepLease(
  lease: ArtifactLease,
  {
    everyMs = LEASE_RENEW_MS,
    seconds = ARTIFACT_LEASE_SECONDS,
    renew = (l: ArtifactLease) => renewArtifactLease(l, seconds),
    onError = (e: unknown) => logger.warn('artifact lease renewal failed; retrying on the next tick', { err: e }),
  }: { everyMs?: number; seconds?: number; renew?: (lease: ArtifactLease) => Promise<boolean>; onError?: (e: unknown) => void } = {}
): (() => void) & { drained: () => Promise<void> } {
  let stopped = false
  let busy = false
  let inFlight: Promise<void> = Promise.resolve()
  const timer = setInterval(async () => {
    if (stopped || busy) return
    busy = true
    const run = (async () => {
      try {
        if (!(await renew(lease))) stop() // a definitive false: the lease is lost
      } catch (e) {
        onError(e) // not a loss: the lease may still be ours; the next tick tries again
      } finally {
        busy = false
      }
    })()
    inFlight = run
    await run
  }, everyMs)
  timer.unref?.()
  function stop() {
    stopped = true
    clearInterval(timer)
  }
  return Object.assign(stop, { drained: () => inFlight })
}
