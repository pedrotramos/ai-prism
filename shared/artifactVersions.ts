// Artifact versioning: the types the client and the server share (design-versioning.md §4.7). Names are exact; item 28 (the observability center) and
// the versioning tasks V2-V6 import them. Types and constants only: nothing here touches a database.
//
// A head row (chat_decks / chat_spreadsheets / chat_documents) keeps the CURRENT content; ai_prism.artifact_versions holds immutable numbered snapshots
// written by the database (migration 0036). `version_no` 0 on a head is a LEGACY, unversioned row: the API presents it as a synthetic v1.

export type VersionedKind = 'deck' | 'spreadsheet' | 'document'
export const VERSIONED_KINDS: readonly VersionedKind[] = Object.freeze(['deck', 'spreadsheet', 'document'])

/** The lease phase of an artifact: idle, or an AI edit holds it while it generates or while the visual review runs. */
export type ArtifactPhase = 'idle' | 'generating' | 'reviewing'

export type VersionSource = 'chat_create' | 'chat_edit' | 'studio_save' | 'studio_ai' | 'draft_seal' | 'restore' | 'legacy' | 'backfill' | 'fork'
/** The sources the database accepts, in the order of the CHECK in 0036 (an unknown `app.version_source` falls back to studio_save). */
export const VERSION_SOURCES: readonly VersionSource[] = Object.freeze(['chat_create', 'chat_edit', 'studio_save', 'studio_ai', 'draft_seal', 'restore', 'legacy', 'backfill', 'fork'])

export type VersionReview = 'none' | 'passed' | 'fixed' | 'incomplete'

/** What a share of an artifact can grant (R3). */
export type ShareAccess = 'edit' | 'manage' | 'all_versions' | 'versions'
/** Why a caller can see an artifact (the Artifacts page badge, and item 28). */
export type ArtifactAccess = 'owner' | 'project' | 'chat_live_view' | 'chat_live_edit' | 'chat_live_manage' | ShareAccess | 'legacy_snapshot'

export interface ArtifactVersionMeta {
  versionNo: number
  title: string
  source: VersionSource
  createdBy: string
  createdAt: string
  sealed: boolean
  review: VersionReview
  baseVersionNo: number | null
  bytes: number
  /** the version's preview (server/domains/artifacts/routes/artifactThumbnails.ts, `?v=`); null when ARTIFACT_THUMBNAILS is off for the kind. Added by the routes, never stored. */
  thumbnailUrl?: string | null
}

export interface ArtifactVersion extends ArtifactVersionMeta {
  kind: VersionedKind
  artifactId: string
  /** deck { slides, meta }, spreadsheet { spec }, document { markdown } */
  content: unknown
}

export interface ArtifactState {
  phase: ArtifactPhase
  /** when the lease lapses by itself; null while idle */
  phaseUntil: string | null
  versionNo: number
  revision: number
  /** the head has autosaved edits that no version holds */
  draft: boolean
  /** present only while a lease is live: how long until it lapses by itself, read under the caller's RLS (the client's /state poll waits this long) */
  retryAfterMs?: number
  /** the id of the artifact that replaced this legacy copy (the backfill's `superseded_by`), only when the caller can reach it; omitted otherwise (design delta m) */
  supersededBy?: string
}

/** What POST …/versions (save version) and POST …/versions/:n/restore answer: the head's version and its new revision (the next If-Match), and whether a version was written. */
export interface VersionWriteResponse {
  versionNo: number
  revision: number
  /** true when a version row was written; false for "save version" with no draft (nothing to seal: the head's current version and revision come back) */
  created: boolean
}

/** One page of GET /api/artifacts/:kind/:id/versions: newest first. */
export interface ArtifactVersionsPage {
  items: ArtifactVersionMeta[]
  draft: boolean
  phase: ArtifactPhase
  nextCursor: string | null
}

/** How long an AI edit may hold an artifact before the lease lapses on its own (a crashed process); the holder renews every 30 s. */
export const ARTIFACT_LEASE_SECONDS = 120
export const ARTIFACT_LEASE_RENEW_SECONDS = 30
/** A `versions` share lists between 1 and this many versions. */
export const SHARE_VERSIONS_MAX = 20
/** Versions per page of the version list. */
export const VERSIONS_PAGE_SIZE = 50
