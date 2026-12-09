// The Observability Center (item 28, v2-scope O2): the types the admin API and its page share, the build flag that hides a tab whose server
// side does not exist in this release (D66: schedules), and the one validator of an admin's reason. Metadata only (D6): nothing here names a
// title, a message or an artifact's content.

export type ObservabilityTab = 'activity' | 'shares' | 'agentApprovals' | 'audit' | 'schedules'
export const OBSERVABILITY_TABS: readonly ObservabilityTab[] = Object.freeze(['activity', 'shares', 'agentApprovals', 'audit', 'schedules'] as ObservabilityTab[])

/** Build flag (D66): a tab whose server side does not exist in this release is false. 2.x flips `schedules`. */
export const OBSERVABILITY_TAB_SUPPORTED: Readonly<Record<ObservabilityTab, boolean>> = Object.freeze({
  activity: true,
  shares: true,
  agentApprovals: true,
  audit: true,
  schedules: false,
})
export const ACTIVITY_MAX_DAYS = 90
export const ADMIN_REASON_MAX = 500
export const ACTIVITY_TOP_USERS = 100
export const ACTIVITY_TOP_KEYS = 25

export interface ObservabilityMeta {
  /** server truth: supported AND enabled (agentApprovals needs the agents settings) */
  tabs: Record<ObservabilityTab, boolean>
  maxPeriodDays: number
  /** badge; null while the agents routes are absent */
  pendingAgentRequests: number | null
}

export interface ActivityTotals {
  activeUsers: number
  chatsCreated: number
  chatsActive: number
  turns: number
  artifactsCreated: number
  artifactEdits: number
  images: number
  toolCalls: number
  toolErrors: number
  modelCalls: number
  promptTokens: number
  completionTokens: number
  costUsd: number
  /** ledger rows with no price (cost_usd NULL) */
  unpricedCalls: number
}
export interface ActivityDay extends ActivityTotals {
  /** YYYY-MM-DD, UTC */
  day: string
}
export interface ActivityUserRow extends ActivityTotals {
  userEmail: string
  lastActiveAt: string | null
}
export interface ActivityBreakdownRow {
  key: string
  calls: number
  errors: number
  costUsd: number | null
  users: number
}
export type ActivityDim = 'kind' | 'model' | 'tool' | 'artifactKind'
export const ACTIVITY_DIMS: readonly ActivityDim[] = Object.freeze(['kind', 'model', 'tool', 'artifactKind'] as ActivityDim[])
export type ActivityNote = 'artifacts_since_versioning' | 'retention_trims_chats'
export interface ActivityResponse {
  period: { from: string; to: string }
  /** the drill-down, when asked */
  user: string | null
  totals: ActivityTotals
  /** every day of the period, zero-filled */
  byDay: ActivityDay[]
  /** top 100 by cost then turns; empty on a drill-down */
  byUser: ActivityUserRow[]
  /** top 25 per dimension plus the key '(other)' */
  breakdowns: Record<ActivityDim, ActivityBreakdownRow[]>
  notes: ActivityNote[]
  generatedAt: string
  cached: boolean
}

export type ShareAccess = 'chat_snapshot' | 'chat_live_view' | 'chat_live_edit' | 'chat_live_manage' | 'all_versions' | 'edit' | 'manage' | 'versions' | 'legacy_snapshot'
export type ShareStatus = 'active' | 'expired' | 'revoked'
export interface AdminShareRecipient {
  kind: 'user' | 'group'
  principal: string
  role: 'view' | 'edit' | 'manage'
  access: ShareAccess | null
}
export interface AdminShareRow {
  id: string
  mode: 'snapshot' | 'live'
  kind: 'chat' | 'artifact'
  artifactKind: 'deck' | 'spreadsheet' | 'document' | 'image' | null
  artifactId: string | null
  createdBy: string
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
  status: ShareStatus
  /** at most 50 */
  recipients: AdminShareRecipient[]
  recipientsTotal: number
  /** `versions` shares only */
  versionNos: number[] | null
  /** newest share.view audit row (day precision) */
  lastViewedAt: string | null
  /** what `recipients` was in the old SH6 card (a count); no client reads it since O4 */
  recipientsCount: number
}
export interface AdminRevokeBody {
  reason: string
}

// eslint-disable-next-line no-control-regex
const LINE_BREAKS = /[\r\n\t]+/g
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g

/**
 * An admin's reason, as it is stored and shown: line breaks and tabs become one space, the other control characters are dropped, the ends
 * are trimmed; markup stays as text (it is only ever rendered as text). null for anything that is not a non-blank string, 'too_long' over
 * ADMIN_REASON_MAX characters (code points, as Postgres counts them).
 */
export function cleanAdminReason(raw: unknown): string | null | 'too_long' {
  if (typeof raw !== 'string') return null
  const s = raw.replace(LINE_BREAKS, ' ').replace(CONTROLS, '').trim()
  if (!s) return null
  return [...s].length > ADMIN_REASON_MAX ? 'too_long' : s
}

/**
 * The tabs to show, in order: what the server enabled AND the build supports. `force` (an e2e hook) reveals a named slot the build hides:
 * only for a name the page knows. No meta (not loaded, not an admin) shows nothing.
 */
export function resolveObservabilityTabs(tabs: Partial<Record<ObservabilityTab, boolean>> | null | undefined, { force = [] }: { force?: readonly string[] } = {}): ObservabilityTab[] {
  if (!tabs) return []
  return OBSERVABILITY_TABS.filter((t) => (tabs[t] === true && OBSERVABILITY_TAB_SUPPORTED[t]) || force.includes(t))
}
