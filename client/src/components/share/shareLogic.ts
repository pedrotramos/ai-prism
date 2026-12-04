// The pure logic of the sharing UI (ui-polish-r3 SH6, design section 2): request urls and bodies, the link, the acknowledgment, the
// words for a server code, and what each row of the manage panel may do. No React and no fetch (shareApi.ts and the components use it).

export const EXPIRY_PRESETS = [7, 30, 90] as const
export const DEFAULT_EXPIRY = 30

export type ExpiryUnit = 'hours' | 'days'
/** What the owner picked: a preset (days), a custom number of hours or days, or no expiry at all. */
export type ExpiryChoice = { kind: 'preset'; days: number } | { kind: 'custom'; value: number; unit: ExpiryUnit } | { kind: 'never' }
export const DEFAULT_EXPIRY_CHOICE: ExpiryChoice = { kind: 'preset', days: DEFAULT_EXPIRY }

/** The API meaning of a choice: `{ value, unit }`, or null for "never expires". */
export function expiresInOf(c: ExpiryChoice): { value: number; unit: ExpiryUnit } | null {
  if (c.kind === 'never') return null
  return c.kind === 'preset' ? { value: c.days, unit: 'days' } : { value: c.value, unit: c.unit }
}

/** Whole numbers from 1 up to the admin maximum (maxExpiryDays, counted in hours or days). */
export function customExpiryError(value: number, unit: ExpiryUnit, maxDays: number): 'invalid' | 'too_long' | null {
  if (!Number.isInteger(value) || value < 1) return 'invalid'
  return (unit === 'days' ? value * 24 : value) > maxDays * 24 ? 'too_long' : null
}

/** The expiry controls the dialog offers: the presets within the admin maximum, and "never" only while the policy says so (no policy: closed). */
export function expiryOptions(policy: { maxExpiryDays?: number; allowNeverExpire?: boolean } | undefined): { presets: number[]; never: boolean; maxDays: number } {
  const maxDays = Number.isInteger(policy?.maxExpiryDays) && (policy?.maxExpiryDays as number) >= 1 ? (policy?.maxExpiryDays as number) : 90
  const presets: number[] = EXPIRY_PRESETS.filter((d) => d <= maxDays)
  return { presets: presets.length ? presets : [maxDays], never: policy?.allowNeverExpire === true, maxDays }
}

/** A share without an expiry date never expires. */
export const neverExpires = (row: { expiresAt: string | null | undefined }): boolean => row.expiresAt == null

export type ArtifactKind = 'deck' | 'spreadsheet' | 'document' | 'image'
export type Source = { kind: 'chat'; sessionId: string } | { kind: 'artifact'; artifact: { kind: ArtifactKind; id: string } }
export type LiveRole = 'view' | 'edit' | 'manage'
export const LIVE_ROLES: readonly LiveRole[] = ['view', 'edit', 'manage']
export interface Recipient {
  kind: 'user' | 'group'
  principal: string
  /** live shares only: a snapshot recipient is always view (D87) */
  role?: LiveRole
}
export interface DataSource {
  kind: string
  label: string
  obo: boolean
  count: number
  key: string
}
/** The part of GET /api/shares/preview the dialog reads. */
export interface Preview {
  dataSources?: DataSource[]
  requiresAcknowledgment?: boolean
  authorCount?: number
  existingShares?: ShareSummary[]
  /** SH8: the admin policy the dialog needs: live is offered only while its switch is on, and no role goes above maxRole */
  policy?: { live?: boolean; maxRole?: LiveRole; maxExpiryDays?: number; allowNeverExpire?: boolean }
}
/** One row of GET /api/shares (the server's ShareSummary; `sourceOwnerOnly` marks a snapshot the caller owns the chat of but did not make). */
export interface ShareSummary {
  token: string
  mode: 'snapshot' | 'live'
  kind: 'chat' | 'artifact'
  title: string
  owner: string
  createdAt: string
  /** null: the share never expires */
  expiresAt: string | null
  revokedAt: string | null
  recipients: number
  myRole: 'view' | 'edit' | 'manage' | 'owner'
  sourceOwnerOnly?: boolean
  /** SH8: what the share points at */
  sessionId?: string | null
  artifact?: { kind: ArtifactKind; id: string } | null
}

export function previewUrl(source: Source): string {
  return source.kind === 'chat'
    ? `/api/shares/preview?mode=snapshot&sessionId=${encodeURIComponent(source.sessionId)}`
    : `/api/shares/preview?mode=snapshot&artifactKind=${encodeURIComponent(source.artifact.kind)}&artifactId=${encodeURIComponent(source.artifact.id)}`
}

/** The link people open: built from the page the owner is on (the hash route), never from the server's api url. */
export function shareLink(loc: { origin: string; pathname: string }, token: string): string {
  return `${loc.origin}${loc.pathname}#/s/${token}`
}

/** An address is a user; anything else a workspace group. Blank is refused. */
export function parseRecipientInput(text: string): Recipient | null {
  const principal = text.trim().toLowerCase()
  if (!principal) return null
  return { kind: principal.includes('@') ? 'user' : 'group', principal }
}

export const ackKeys = (p: Preview): string[] => (p.dataSources ?? []).map((d) => d.key)
export const needsAck = (p: Preview): boolean => p.requiresAcknowledgment === true
/** People who sent messages in the chat; 1 when the server says nothing. */
export const authorCount = (p: Pick<Preview, 'authorCount'>): number => (Number.isInteger(p.authorCount) && (p.authorCount as number) > 0 ? (p.authorCount as number) : 1)

export function createBody({ source, recipients, expiry, ack }: { source: Source; recipients: Recipient[]; expiry: ExpiryChoice; ack: string[] }): Record<string, unknown> {
  return {
    mode: 'snapshot',
    ...(source.kind === 'chat' ? { kind: 'chat', sessionId: source.sessionId } : { kind: 'artifact', artifact: source.artifact }),
    recipients: recipients.map((r) => ({ kind: r.kind, principal: r.principal })),
    expiresIn: expiresInOf(expiry),
    acknowledgedSources: ack,
  }
}

/** The body of a LIVE create: the same as a snapshot's, with the mode and a role on each recipient. */
export function createBodyLive({ source, recipients, expiry, ack }: { source: Source; recipients: Recipient[]; expiry: ExpiryChoice; ack: string[] }): Record<string, unknown> {
  return {
    ...createBody({ source, recipients: [], expiry, ack }),
    mode: 'live',
    recipients: recipients.map((r) => ({ kind: r.kind, principal: r.principal, role: r.role ?? 'view' })),
  }
}

/** Live was shown disabled "soon" (SH6); kept for the callers that still ask the old question. */
export function liveState({ inProject, projectConflict }: { inProject: boolean; projectConflict: boolean }): { disabled: true; reason: 'soon' | 'project' } {
  return { disabled: true, reason: inProject || projectConflict ? 'project' : 'soon' }
}

/**
 * Live in the dialog (SH8): off for a project chat (D88: add the person to the project) and while the admin switch is off. The policy the
 * preview carries decides; a preview that says nothing about it fails closed (live stays disabled).
 */
export function liveDialogState({ inProject, projectConflict, liveAllowed }: { inProject: boolean; projectConflict: boolean; liveAllowed: boolean | undefined }): { disabled: boolean; reason: 'project' | 'admin' | null } {
  if (inProject || projectConflict) return { disabled: true, reason: 'project' }
  if (liveAllowed !== true) return { disabled: true, reason: 'admin' }
  return { disabled: false, reason: null }
}

const RANK: Record<string, number> = { view: 1, edit: 2, manage: 3, owner: 4 }
/**
 * The roles the caller may hand out in a live share: up to the admin's maxRole and never above her own rank (the owner holds the top).
 * An image has no edit operation, so it offers view and manage only (design section 2). No policy: view only.
 */
export function allowedRoles({ maxRole, mine, artifactKind }: { maxRole: LiveRole | undefined; mine: LiveRole | 'owner'; artifactKind?: ArtifactKind | null }): LiveRole[] {
  const cap = Math.min(RANK[maxRole ?? 'view'] ?? 1, RANK[mine] ?? 1)
  const roles = LIVE_ROLES.filter((r) => (RANK[r] as number) <= cap)
  return artifactKind === 'image' ? roles.filter((r) => r !== 'edit') : roles
}

/** What the session payload's `share` says about the open chat (server/db.ts getSession). */
export interface SessionShare {
  mode: 'live'
  myRole: 'view' | 'edit' | 'manage' | 'owner'
  owner?: string
  recipients?: number
}
export interface ChatAccess {
  live: boolean
  role: SessionShare['myRole'] | null
  /** post new turns (rank 2) */
  post: boolean
  /** edit a prompt, regenerate, switch variants, answer a questions block, compact (rank 3) */
  rewrite: boolean
  /** title, system prompt, model, enabled tools (rank 3) */
  settings: boolean
  /** add people to the live share (rank 3, never above one's own) */
  share: boolean
  /** delete the chat: the owner only (D83) */
  remove: boolean
  people: number
}
/** What a caller may do in the open chat. No share: her own chat (or a project chat, whose own rules decide). */
export function chatAccess(share: SessionShare | null | undefined): ChatAccess {
  if (!share) return { live: false, role: null, post: true, rewrite: true, settings: true, share: true, remove: true, people: 0 }
  const rank = RANK[share.myRole] ?? 1
  return {
    live: true,
    role: share.myRole,
    post: rank >= 2,
    rewrite: rank >= 3,
    settings: rank >= 3,
    share: rank >= 3,
    remove: rank >= 4,
    people: Number.isInteger(share.recipients) && (share.recipients as number) > 0 ? (share.recipients as number) : 0,
  }
}

export type SeedSourceName = 'compaction' | 'aux' | 'skipped'
/** The Genie step's context-seed chip: the size and where the text came from (null: this call carried no seed). */
export function seedChip(args: Record<string, unknown> | null | undefined): { chars: number; source: SeedSourceName | null } | null {
  const seed = args?.contextSeed
  if (typeof seed !== 'string' || !seed) return null
  const n = Number(args?.contextSeedChars)
  const src = args?.contextSeedSource
  return { chars: Number.isInteger(n) && n > 0 ? n : seed.length, source: src === 'compaction' || src === 'aux' || src === 'skipped' ? src : null }
}

export const SHARE_ERROR_CODES = [
  'ephemeral_chat', 'copy_disabled', 'too_many_recipients', 'image_unavailable', 'scim_unavailable', 'sources_changed', 'invalid_recipient', 'invalid_role', 'expiry_out_of_range', 'never_expire_disabled',
  'snapshot_too_large', 'sharing_disabled', 'not_owner', 'role_not_allowed', 'source_not_found', 'share_not_found', 'use_project_membership',
  // SH7: the live-share codes
  'share_read_only', 'live_shared', 'revision_required', 'turn_in_flight', 'artifact_read_only', 'tool_payloads_snapshot_only', 'payload_author_only',
  // versioning-v5: the access of an artifact share
  'share_versions_invalid', 'invalid_access', 'version_required', 'deck_busy', 'spreadsheet_busy', 'document_busy', 'deck_conflict', 'spreadsheet_conflict', 'document_conflict',
]
export interface Failure {
  status: number
  code?: string | null
}
/** The catalog key that explains a failure: its own code, the generic "invalid request" for a malformed one, the network, or the catch-all. */
export function shareErrorKey(f: Failure | null | undefined): string {
  if (!f) return 'share.error.generic'
  if (f.status === 0 || f.code === 'network') return 'share.error.network'
  if (f.code && SHARE_ERROR_CODES.includes(f.code)) return `share.error.${f.code}`
  if (f.status === 400 && f.code?.startsWith('invalid_')) return 'share.error.invalid'
  return 'share.error.generic'
}

/** Retry-After as whole seconds (1..120), or null. */
export function retryAfterSeconds(v: string | null | undefined): number | null {
  const n = Number(v)
  if (!v || !Number.isInteger(n) || n < 1) return null
  return Math.min(n, 120)
}

export interface RowActions {
  add: boolean
  remove: boolean
  expiry: boolean
  revoke: boolean
}
/** Only the owner changes people and expiry; a chat's owner of a snapshot a manager made can only revoke it; a revoked row has nothing left. */
export function rowActions(row: { myRole: string; sourceOwnerOnly?: boolean; revokedAt?: string | null; mode?: string }): RowActions {
  const none = { add: false, remove: false, expiry: false, revoke: false }
  if (row.revokedAt) return none
  // a live manager adds and removes people (never above her own rank, never the owner: the server decides); nothing else
  if (row.myRole === 'manage' && row.mode === 'live') return { ...none, add: true, remove: true }
  if (row.myRole !== 'owner') return none
  if (row.sourceOwnerOnly) return { ...none, revoke: true }
  return { add: true, remove: true, expiry: true, revoke: true }
}

/** A chat's creator viewing a snapshot someone else made cannot read its roster (RLS), so the "N people" count (0) and the people list are not shown. */
export const showsRoster = (row: { sourceOwnerOnly?: boolean }): boolean => row.sourceOwnerOnly !== true

// ---- the access of an artifact share (versioning-v5, design-versioning.md §4.5, §4.8) -------------------------------------------------------------------

/** The artifacts that have versions. An image has none: its dialog keeps the snapshot / live choice. */
export const VERSIONED_KINDS = ['deck', 'spreadsheet', 'document'] as const
export type VersionedKind = (typeof VERSIONED_KINDS)[number]
export const isVersionedKind = (k: unknown): k is VersionedKind => typeof k === 'string' && (VERSIONED_KINDS as readonly string[]).includes(k)
/** What the dialog lets the owner pick; "manage" is the checkbox under "can edit", so it is not a choice of its own. */
export type AccessChoice = 'versions' | 'all_versions' | 'edit'
export type ShareAccess = 'versions' | 'all_versions' | 'edit' | 'manage'
/** A `versions` share lists at most this many versions (the server's SHARE_VERSIONS_MAX). */
export const MAX_SHARED_VERSIONS = 20

/**
 * The choices of the access picker. "Only these versions" is a snapshot and follows the snapshot switch (on unless the admin turned it off, which the dialog learns
 * as a refusal); the other two are LIVE shares, so they follow the admin's live switch and never apply to a chat that is in a project (D88). "Can edit" also needs an
 * admin maxRole of at least edit. A preview that says nothing about the policy fails closed for the live ones.
 */
export function accessOptions({ inProject, projectConflict, policy }: { inProject: boolean; projectConflict: boolean; policy: Preview['policy'] | undefined }): { id: AccessChoice; disabled: boolean; reason: 'project' | 'admin' | 'role' | null }[] {
  const live = liveDialogState({ inProject, projectConflict, liveAllowed: policy?.live })
  const liveOpt = (id: AccessChoice, needsEdit = false) => {
    const roleOk = !needsEdit || (RANK[policy?.maxRole ?? 'view'] ?? 1) >= 2
    return { id, disabled: live.disabled || !roleOk, reason: (live.disabled ? live.reason : roleOk ? null : 'role') as 'project' | 'admin' | 'role' | null }
  }
  return [{ id: 'versions', disabled: false, reason: null }, liveOpt('all_versions'), liveOpt('edit', true)]
}

/** The API access of a choice: "can edit" with the manage box ticked is `manage`. */
export const accessOf = (choice: AccessChoice, manage: boolean): ShareAccess => (choice === 'edit' && manage ? 'manage' : choice)

/** Ticks or unticks version `n` in a selection (kept ascending); ticking past the maximum does nothing. */
export function toggleVersion(selected: readonly number[], n: number, max = MAX_SHARED_VERSIONS): number[] {
  if (selected.includes(n)) return selected.filter((x) => x !== n)
  if (selected.length >= max) return [...selected]
  return [...selected, n].sort((a, b) => a - b)
}

/** What stops a `versions` share from being sent (nothing ticked), or null. */
export const versionsPickError = (selected: readonly number[]): 'pick' | null => (selected.length >= 1 && selected.length <= MAX_SHARED_VERSIONS ? null : 'pick')

/**
 * The body of an artifact share with an `access`. The server derives the mode and the recipients' role from it, so neither is sent. `baseRevision` (the revision the
 * dialog saw) goes only with `versions`: a legacy artifact's v1 is written in the share's transaction against it.
 */
export function createBodyAccess({ source, recipients, expiry, ack, access, versionNos, baseRevision }: { source: Source; recipients: Recipient[]; expiry: ExpiryChoice; ack: string[]; access: ShareAccess; versionNos?: readonly number[]; baseRevision?: number | null }): Record<string, unknown> {
  return {
    ...(source.kind === 'artifact' ? { kind: 'artifact', artifact: source.artifact } : { kind: 'chat', sessionId: source.sessionId }),
    access,
    ...(access === 'versions' ? { versionNos: [...(versionNos ?? [])].sort((a, b) => a - b), ...(baseRevision ? { baseRevision } : {}) } : {}),
    recipients: recipients.map((r) => ({ kind: r.kind, principal: r.principal })),
    expiresIn: expiresInOf(expiry),
    acknowledgedSources: ack,
  }
}

/** The kinds of what a received share opens as. */
export type ReceivedAccess = 'versions' | 'all_versions' | 'edit' | 'manage' | 'legacy_snapshot'
