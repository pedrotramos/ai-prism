// The turn's lease registry (versioning-v2, design-versioning.md §4.2 / §4.9): a chat turn that revises an artifact (update_deck / update_spreadsheet /
// update_document, or a text fence naming `of`) holds the artifact's lease (server/artifactLease.ts) for as long as the turn works on it:
//
//   acquire   ONE lease per (turn, artifact), taken BEFORE the model is called and before the source is read, so a busy artifact costs nothing and nobody can
//             write between the read and the commit. Two update_deck calls in one turn share it. Announces artifact_phase `generating` on the turn's stream.
//   keep      the holder renews the 120 s lease every 30 s while the turn runs (keepLease), and stops the moment it is lost.
//   get       the lease the commit writes with (commitTurnAnswer: the holder is the one writer the head trigger lets through a live lease).
//   releaseAll  in the turn's `finally` (finishTurn, and runAssistantTurn when it throws): stops the renewals, gives every lease back (idempotent, holder-only:
//             a lease that lapsed and was taken over is never cleared over its successor) and announces `idle`.
//
// It never throws into the turn: a lease that cannot be taken reads as busy / null (the tool says so and the commit falls back to a copy), a release that
// fails is logged and left to expire (120 s). The claim UUID never leaves the server: the stream carries the phase and the version only.
import { claimArtifact, keepLease, releaseArtifact, LEASE_RENEW_MS } from './artifactLease.ts'
import type { ArtifactLease } from './artifactLease.ts'
import type { Ident } from './db/pool.ts'
import { logger } from './log.ts'
import type { ArtifactPhase, VersionedKind } from '../shared/artifactVersions.ts'

export type AcquireResult = { lease: ArtifactLease } | { busy: true; phase: Exclude<ArtifactPhase, 'idle'>; retryAfterMs: number } | null

export interface TurnLeases {
  acquire(kind: VersionedKind, id: unknown): Promise<AcquireResult>
  get(kind: VersionedKind, id: unknown): ArtifactLease | null
  /** Announces a phase on the turn's stream (an artifact still being created has no id yet: `null`). */
  announce(kind: VersionedKind, id: string | null, phase: ArtifactPhase, versionNo?: number): void
  releaseAll(): Promise<void>
}

interface Held {
  lease: ArtifactLease
  stop: () => void
}

export function createTurnLeases({
  email,
  token,
  send,
  renewEveryMs = LEASE_RENEW_MS,
}: {
  email: string
  token: Ident
  send?: (event: unknown) => void
  renewEveryMs?: number
}): TurnLeases {
  const held = new Map<string, Held>()
  const pending = new Map<string, Promise<AcquireResult>>()
  const keyOf = (kind: VersionedKind, id: unknown) => `${kind}:${String(id)}`
  const emit = (event: Record<string, unknown>) => {
    try {
      send?.({ type: 'artifact_phase', ...event })
    } catch {
      /* the stream is gone: the turn is ending anyway */
    }
  }

  async function take(kind: VersionedKind, id: unknown): Promise<AcquireResult> {
    let got
    try {
      got = await claimArtifact(email, token, kind, id, { phase: 'generating' })
    } catch (e) {
      logger.warn('turn lease claim failed', { err: e })
      return null
    }
    if (!got) return null // not the caller's, or gone
    if ('busy' in got) return { busy: true, phase: got.phase === 'reviewing' ? 'reviewing' : 'generating', retryAfterMs: Math.max(1, got.until ? got.until.getTime() - Date.now() : 2000) }
    const lease = got.lease
    held.set(keyOf(kind, lease.id), { lease, stop: keepLease(lease, { everyMs: renewEveryMs }) })
    emit({ artifactKind: kind, artifactId: lease.id, phase: 'generating', versionNo: Math.max(1, lease.versionNo ?? 1) })
    return { lease }
  }

  return {
    async acquire(kind, id) {
      const key = keyOf(kind, id)
      const mine = held.get(key)
      if (mine) return { lease: mine.lease }
      const inFlight = pending.get(key)
      if (inFlight) return inFlight
      const p = take(kind, id).finally(() => pending.delete(key))
      pending.set(key, p)
      return p
    },
    get(kind, id) {
      return held.get(keyOf(kind, id))?.lease ?? null
    },
    announce(kind, id, phase, versionNo) {
      emit({ artifactKind: kind, artifactId: id, phase, ...(versionNo != null ? { versionNo } : {}) })
    },
    async releaseAll() {
      const all = [...held.values()]
      held.clear()
      for (const { lease, stop } of all) {
        stop()
        try {
          await releaseArtifact(lease)
        } catch (e) {
          // a caller who lost access cannot give it back: it lapses on its own (120 s)
          logger.warn('turn lease release failed', { err: e })
        }
        emit({ artifactKind: lease.kind, artifactId: lease.id, phase: 'idle' })
      }
    },
  }
}
