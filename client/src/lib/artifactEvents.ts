// versioning-v4: the turn stream's artifact events (artifact_phase, artifact_version, artifact_edit_refused) reach the open studios and the chat cards through window
// events, like 'prism:deck-saved' does: the stream handler lives in the chat, the studios beside it. Detail objects are the server's frames, never content.
import type { ArtifactPhase, VersionSource, VersionedKind } from '../../../shared/artifactVersions.ts'

export const ARTIFACT_PHASE_EVENT = 'prism:artifact-phase'
export const ARTIFACT_VERSION_EVENT = 'prism:artifact-version'
export const ARTIFACT_VERSIONS_CHANGED_EVENT = 'prism:artifact-versions-changed'
export const ARTIFACT_OPEN_VERSION_EVENT = 'prism:artifact-open-version'

export interface ArtifactPhaseDetail {
  artifactKind: VersionedKind
  /** null while a deck still streams from create_deck: it has no row yet */
  artifactId: string | number | null
  phase: ArtifactPhase
  versionNo?: number
}
export interface ArtifactVersionDetail {
  artifactKind: VersionedKind
  artifactId: string | number
  versionNo: number
  source?: VersionSource
}

const emit = <T,>(name: string, detail: T) => {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent<T>(name, { detail }))
}
function on<T>(name: string, fn: (d: T) => void): () => void {
  const h = (e: Event) => fn((e as CustomEvent<T>).detail)
  window.addEventListener(name, h)
  return () => window.removeEventListener(name, h)
}

export const emitArtifactPhase = (d: ArtifactPhaseDetail) => emit(ARTIFACT_PHASE_EVENT, d)
export const emitArtifactVersion = (d: ArtifactVersionDetail) => emit(ARTIFACT_VERSION_EVENT, d)
export const onArtifactPhase = (fn: (d: ArtifactPhaseDetail) => void) => on(ARTIFACT_PHASE_EVENT, fn)
export const onArtifactVersion = (fn: (d: ArtifactVersionDetail) => void) => on(ARTIFACT_VERSION_EVENT, fn)
/** a write of this studio moved the head's version or draft: the chat cards re-read /state */
export const emitVersionsChanged = (d: { kind: VersionedKind; id: string | number }) => emit(ARTIFACT_VERSIONS_CHANGED_EVENT, d)
export const onVersionsChanged = (fn: (d: { kind: VersionedKind; id: string | number }) => void) => on(ARTIFACT_VERSIONS_CHANGED_EVENT, fn)

export const sameId = (a: unknown, b: unknown) => a != null && b != null && String(a) === String(b)

// "Open vK of this artifact": a chat card of an older answer opens its studio and then the version it was stamped with. The studio may not be mounted yet, so the
// request waits here until the studio for that artifact takes it.
let pendingOpen: { kind: VersionedKind; id: string; n: number } | null = null
export function requestOpenVersion(kind: VersionedKind, id: string | number, n: number): void {
  pendingOpen = { kind, id: String(id), n }
  emit(ARTIFACT_OPEN_VERSION_EVENT, { kind, id: String(id), n })
}
export function takePendingOpen(kind: VersionedKind, id: string | number): number | null {
  if (!pendingOpen || pendingOpen.kind !== kind || pendingOpen.id !== String(id)) return null
  const n = pendingOpen.n
  pendingOpen = null
  return n
}
export const onOpenVersionRequest = (fn: (d: { kind: VersionedKind; id: string; n: number }) => void) => on(ARTIFACT_OPEN_VERSION_EVENT, fn)
