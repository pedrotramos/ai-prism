// versioning-v4: the pure rules of the studio's version UI (design-versioning.md §4.8). No React, no network: the hooks and the panel call these, and the tests pin them.
import type { ArtifactPhase, ArtifactState, VersionSource, VersionWriteResponse } from '../../../../shared/artifactVersions.ts'

// ---- the lock ------------------------------------------------------------------------------------------------------------------------------------------

/** What the banner says: an AI edit is generating, it is reviewing visually, or another writer holds the artifact and said no more ('busy'). null = unlocked. */
export type LockPhase = 'generating' | 'reviewing' | 'busy'
export interface LockState {
  phase: LockPhase | null
  /** how the studio learned of the lock: the turn's stream, a 409 on a write, or a /state read */
  via: 'sse' | 'busy' | 'state' | null
  /** the server's own estimate of when the lease lapses by itself (a busy answer) */
  retryAfterMs?: number
}
export const UNLOCKED: LockState = Object.freeze({ phase: null, via: null })

export type LockEvent =
  | { type: 'phase'; phase: ArtifactPhase }
  | { type: 'version'; versionNo: number }
  | { type: 'busy'; phase?: string; retryAfterMs?: number }
  | { type: 'state'; state: Pick<ArtifactState, 'phase'> & { retryAfterMs?: number } }

const asLockPhase = (p: unknown): 'generating' | 'reviewing' | null => (p === 'generating' || p === 'reviewing' ? p : null)

export function reduceLock(s: LockState, ev: LockEvent): LockState {
  switch (ev.type) {
    case 'phase': {
      const p = asLockPhase(ev.phase)
      return p ? { phase: p, via: 'sse' } : ev.phase === 'idle' ? UNLOCKED : s // an unknown phase never locks, and never unlocks either
    }
    // the turn's commit clears the lease (R7): the sealed version arrives and the studio does not wait for idle
    case 'version':
      return UNLOCKED
    case 'busy':
      return { phase: asLockPhase(ev.phase) ?? 'busy', via: 'busy', ...(typeof ev.retryAfterMs === 'number' ? { retryAfterMs: ev.retryAfterMs } : {}) }
    case 'state': {
      const p = asLockPhase(ev.state.phase)
      return p ? { phase: p, via: 'state', ...(typeof ev.state.retryAfterMs === 'number' ? { retryAfterMs: ev.state.retryAfterMs } : {}) } : UNLOCKED
    }
    default:
      return s
  }
}
export const isLocked = (s: LockState): boolean => s.phase !== null

/** The /state poll: 2 s, then 3 s, 4.5 s, 6.75 s, and 10 s from there on. */
export const POLL_MIN_MS = 2000
export const POLL_MAX_MS = 10_000
export const pollDelay = (attempt: number): number => Math.min(POLL_MAX_MS, Math.round(POLL_MIN_MS * 1.5 ** Math.max(0, attempt)))
/** Poll only while locked, and never while the tab is hidden (the poll resumes, from the start, when it shows again). */
export const shouldPoll = (s: LockState, hidden: boolean): boolean => isLocked(s) && !hidden

// ---- which buttons are on ------------------------------------------------------------------------------------------------------------------------------

export const canSaveVersion = (a: { draft: boolean; locked: boolean; viewing: boolean; canEdit: boolean }): boolean => a.draft && !a.locked && !a.viewing && a.canEdit

/** Restore is hidden on the version that equals a clean head (nothing to restore), and is off under the lock or for someone who cannot edit. */
export function canRestore(a: { viewedNo: number; headNo: number; draft: boolean; locked: boolean; canEdit: boolean }): boolean {
  if (a.locked || !a.canEdit) return false
  return !(a.viewedNo === a.headNo && !a.draft)
}

/** The toast after a version write: "save version" with nothing to seal (created:false) shows none. */
export function writeToast(kind: 'save' | 'restore', r: VersionWriteResponse, from?: number): { key: string; vars: Record<string, number> } | null {
  if (!r.created) return null
  return kind === 'save' ? { key: 'versions.saved', vars: { n: r.versionNo } } : { key: 'versions.restored', vars: { from: from ?? 0, n: r.versionNo } }
}

const SOURCE_ICON: Record<VersionSource, 'chat' | 'studio' | 'ai' | 'restore'> = {
  chat_create: 'chat',
  chat_edit: 'chat',
  studio_save: 'studio',
  studio_ai: 'ai',
  draft_seal: 'studio',
  restore: 'restore',
  legacy: 'studio',
  backfill: 'studio',
  fork: 'chat',
}
export const sourceIconKey = (s: VersionSource): 'chat' | 'studio' | 'ai' | 'restore' => SOURCE_ICON[s] ?? 'studio'

// ---- a refused chat edit (artifact_edit_refused) -------------------------------------------------------------------------------------------------------

export interface EditRefusal {
  artifactKind: string
  artifactId: string | number
  reason: 'busy' | 'read_only' | 'gone' | 'other_chat'
  phase?: string
  retryAfterMs?: number
}
/** The live notice of a refusal. The persisted answer carries the same sentence; the live one is replaced when the `blocks` event brings the stored content. */
export function refusalNotice(r: EditRefusal): { key: string; vars: Record<string, string> } {
  if (r.reason === 'read_only' || r.reason === 'gone' || r.reason === 'other_chat') return { key: `versions.refused.${r.reason}`, vars: {} }
  return { key: 'versions.refused.busy', vars: { phaseKey: r.phase === 'reviewing' ? 'versions.phase.reviewing' : 'versions.phase.generating' } }
}

// ---- the lease ended (QA round 1, B1) ------------------------------------------------------------------------------------------------------------------

/**
 * What a studio does once the lease ends: send a save that failed on the lock again; keep typed-but-unsaved edits (they are on a stale base, so their save meets the
 * existing conflict dialog instead of being wiped by a reload); take the new head when it moved; otherwise nothing.
 */
export function afterUnlock(a: { pendingSave: boolean; unsavedEdits: boolean; moved: boolean }): 'retry' | 'keep' | 'reload' | 'none' {
  if (a.pendingSave) return 'retry'
  if (a.unsavedEdits) return 'keep'
  return a.moved ? 'reload' : 'none'
}

/** React 18 has no `inert` prop: the attribute makes a subtree unfocusable, unclickable and unreachable by keyboard (the lock and an older version on screen use it). */
export const inertAttr = (on: boolean): Record<string, unknown> => (on ? { inert: '' } : {})
