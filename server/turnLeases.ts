// The turn's lease registry (versioning-v2, design-versioning.md §4.2 / §4.9 and the §12 deltas e-i): a chat turn that revises an artifact (update_deck /
// update_spreadsheet / update_document, or a text fence naming `of`) holds the artifact's lease (server/domains/artifacts/artifactLease.ts) for as long as the turn works on it:
//
//   acquire   ONE lease per (turn, artifact), taken BEFORE the model is called and before the source is read, so a busy artifact costs nothing and nobody can
//             write between the read and the commit. Two update_deck calls in one turn share it. Announces artifact_phase `generating` on the turn's stream.
//   keep      the holder renews the 120 s lease every 30 s while the turn runs (keepLease); a renewal that throws is retried, only a definitive "lost" stops it.
//   get       the lease the commit writes with (commitTurnAnswer: the holder is the one writer the head trigger lets through a live lease).
//   settle    the commit's final write cleared the lease: the renewals stop, the entry stays so releaseAll still announces `idle`.
//   release   gives ONE lease back at once (an artifact this chat cannot edit), announces `idle`.
//   releaseAll  in the turn's `finally` (finishTurn): stops the renewals, gives every lease back (idempotent, holder-only: a lease that lapsed and was taken
//             over is never cleared over its successor) and announces `idle`. The safety net for cancel and error exits.
//
// And the REFUSALS of the turn (the ruling on PR #248: an edit that cannot land is refused, never copied):
//   refuse    records one refused edit (kind, id, reason) ONCE per artifact and emits `artifact_edit_refused` once (ids and reason only; busy adds the phase and
//             the time left; never a title, a claim or content). The tools call it at tool time, the fence pass and the commit call it for theirs.
//   classify  why an edit cannot land (gone, other_chat, read_only, busy), read under the caller's RLS.
//   refusals / isRefused / refusedOfKind   what the fence pass and the commit read.
//
// It never throws into the turn: a lease that cannot be taken reads as busy / null, a release that fails is logged and left to expire (120 s). The claim UUID
// never leaves the server: the stream carries the phase and the version only.
import { claimArtifact, keepLease, releaseArtifact, LEASE_RENEW_MS } from './domains/artifacts/artifactLease.ts'
import type { ArtifactLease } from './domains/artifacts/artifactLease.ts'
import { refusalEvent } from './domains/artifacts/artifactRefusal.ts'
import type { RefusedEdit } from './domains/artifacts/artifactRefusal.ts'
import { classifyRefusal } from './db/artifactRevise.ts'
import { withTx } from './db/pool.ts'
import type { Ident } from './db/pool.ts'
import { logger } from './log.ts'
import type { ArtifactPhase, VersionedKind } from '../shared/artifactVersions.ts'

export type AcquireResult = { lease: ArtifactLease } | { busy: true; phase: Exclude<ArtifactPhase, 'idle'>; retryAfterMs: number } | null

export interface TurnLeases {
  acquire(kind: VersionedKind, id: unknown): Promise<AcquireResult>
  get(kind: VersionedKind, id: unknown): ArtifactLease | null
  /** Announces a phase on the turn's stream (an artifact still being created has no id yet: `null`). */
  announce(kind: VersionedKind, id: string | null, phase: ArtifactPhase, versionNo?: number): void
  release(kind: VersionedKind, id: unknown): Promise<void>
  /** Stops the renewals; the promise resolves once a renewal already running has finished (never rejects). */
  settle(kind: VersionedKind, id: unknown): Promise<void>
  releaseAll(): Promise<void>
  classify(kind: VersionedKind, id: string): Promise<RefusedEdit>
  refuse(r: RefusedEdit): void
  isRefused(kind: VersionedKind, id: string): boolean
  refusals(): RefusedEdit[]
  refusedOfKind(kind: VersionedKind): RefusedEdit[]
}

interface Held {
  lease: ArtifactLease
  stop: (() => void) & { drained: () => Promise<void> }
}

export function createTurnLeases({
  email,
  token,
  send,
  renewEveryMs = LEASE_RENEW_MS,
  sessionId = null,
}: {
  email: string
  token: Ident
  send?: (event: unknown) => void
  renewEveryMs?: number
  /** the chat this turn belongs to: an artifact of another chat is `other_chat` */
  sessionId?: unknown
}): TurnLeases {
  const held = new Map<string, Held>()
  const pending = new Map<string, Promise<AcquireResult>>()
  const refused = new Map<string, RefusedEdit>()
  const keyOf = (kind: VersionedKind, id: unknown) => `${kind}:${String(id)}`
  const emit = (event: Record<string, unknown>) => {
    try {
      send?.(event)
    } catch {
      /* the stream is gone: the turn is ending anyway */
    }
  }
  const phase = (event: Record<string, unknown>) => emit({ type: 'artifact_phase', ...event })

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
    phase({ artifactKind: kind, artifactId: lease.id, phase: 'generating', versionNo: Math.max(1, lease.versionNo ?? 1) })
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
    announce(kind, id, ph, versionNo) {
      phase({ artifactKind: kind, artifactId: id, phase: ph, ...(versionNo != null ? { versionNo } : {}) })
    },
    async release(kind, id) {
      const key = keyOf(kind, id)
      const h = held.get(key)
      if (!h) return
      held.delete(key)
      h.stop()
      try {
        await releaseArtifact(h.lease)
      } catch (e) {
        logger.warn('turn lease release failed', { err: e })
      }
      phase({ artifactKind: h.lease.kind, artifactId: h.lease.id, phase: 'idle' })
    },
    async settle(kind, id) {
      const h = held.get(keyOf(kind, id))
      if (!h) return
      h.stop()
      await h.stop.drained()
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
        phase({ artifactKind: lease.kind, artifactId: lease.id, phase: 'idle' })
      }
    },
    async classify(kind, id) {
      try {
        return await withTx(email, token, (c) => classifyRefusal(c, email, kind, id, sessionId))
      } catch (e) {
        // a transient failure must not fail the turn, nor claim the artifact is gone: "busy, try again" is the honest answer
        logger.warn('artifact refusal classification failed', { err: e })
        return { kind, id, reason: 'busy' }
      }
    },
    refuse(r) {
      const key = keyOf(r.kind, r.id)
      if (refused.has(key)) return
      refused.set(key, r)
      logger.warn('artifact edit refused', { kind: r.kind, id: r.id, reason: r.reason }) // no title, no content
      emit(refusalEvent(r))
    },
    isRefused: (kind, id) => refused.has(keyOf(kind, id)),
    refusals: () => [...refused.values()],
    refusedOfKind: (kind) => [...refused.values()].filter((r) => r.kind === kind),
  }
}
