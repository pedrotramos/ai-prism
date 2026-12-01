// The pure logic of the sharing UI (ui-polish-r3 SH6, design section 2): request urls and bodies, the link, the acknowledgment, the
// words for a server code, and what each row of the manage panel may do. No React and no fetch (shareApi.ts and the components use it).

export const EXPIRY_PRESETS = [7, 30, 90] as const
export const DEFAULT_EXPIRY = 30

export type ArtifactKind = 'deck' | 'spreadsheet' | 'document' | 'image'
export type Source = { kind: 'chat'; sessionId: string } | { kind: 'artifact'; artifact: { kind: ArtifactKind; id: string } }
export interface Recipient {
  kind: 'user' | 'group'
  principal: string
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
}
/** One row of GET /api/shares (the server's ShareSummary; `sourceOwnerOnly` marks a snapshot the caller owns the chat of but did not make). */
export interface ShareSummary {
  token: string
  mode: 'snapshot' | 'live'
  kind: 'chat' | 'artifact'
  title: string
  owner: string
  createdAt: string
  expiresAt: string
  revokedAt: string | null
  recipients: number
  myRole: 'view' | 'edit' | 'manage' | 'owner'
  sourceOwnerOnly?: boolean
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

export function createBody({ source, recipients, days, ack }: { source: Source; recipients: Recipient[]; days: number; ack: string[] }): Record<string, unknown> {
  return {
    mode: 'snapshot',
    ...(source.kind === 'chat' ? { kind: 'chat', sessionId: source.sessionId } : { kind: 'artifact', artifact: source.artifact }),
    recipients: recipients.map((r) => ({ kind: r.kind, principal: r.principal })),
    expiresInDays: days,
    acknowledgedSources: ack,
  }
}

/** Live is visible but off until SH7/SH8: "soon", or the project tooltip for a project chat (or when the server said 409 use_project_membership). */
export function liveState({ inProject, projectConflict }: { inProject: boolean; projectConflict: boolean }): { disabled: true; reason: 'soon' | 'project' } {
  return { disabled: true, reason: inProject || projectConflict ? 'project' : 'soon' }
}

export const SHARE_ERROR_CODES = [
  'ephemeral_chat', 'copy_disabled', 'too_many_recipients', 'image_unavailable', 'scim_unavailable', 'sources_changed', 'invalid_recipient', 'invalid_role', 'expiry_out_of_range',
  'snapshot_too_large', 'sharing_disabled', 'not_owner', 'role_not_allowed', 'source_not_found', 'share_not_found', 'use_project_membership',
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
export function rowActions(row: { myRole: string; sourceOwnerOnly?: boolean; revokedAt?: string | null }): RowActions {
  const none = { add: false, remove: false, expiry: false, revoke: false }
  if (row.myRole !== 'owner' || row.revokedAt) return none
  if (row.sourceOwnerOnly) return { ...none, revoke: true }
  return { add: true, remove: true, expiry: true, revoke: true }
}

/** A chat's creator viewing a snapshot someone else made cannot read its roster (RLS), so the "N people" count (0) and the people list are not shown. */
export const showsRoster = (row: { sourceOwnerOnly?: boolean }): boolean => row.sourceOwnerOnly !== true
