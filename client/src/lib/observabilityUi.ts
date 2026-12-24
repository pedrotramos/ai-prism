// Pure rules of the admin Observability page (#/observability, item 28 O3): which tabs show, which one a hash asks for, the query strings of
// the two routes the page reads, the page state of a failed read, and the day chart. No React here, so node --test covers it
// (observabilityUi.test.ts). Metadata only (D6): nothing in this file names a title, a message or an artifact's content.
import { OBSERVABILITY_TABS, cleanAdminReason, resolveObservabilityTabs } from '../../../shared/observability.ts'
import type { AdminShareRecipient, AdminShareRow, ObservabilityTab, ShareAccess } from '../../../shared/observability.ts'

/** Audit log: 50 records per page (the server's default and a 200 cap). */
export const AUDIT_PAGE_SIZE = 50
const ACTION_PREFIX_RE = /^[a-z_.]{1,48}$/
const ACTOR_RE = /^[A-Za-z0-9:_.-]{1,64}$/

/** The e2e hook: `globalThis.__AI_PRISM_OBS_TABS__ = ['schedules']` reveals a slot the build hides (an empty "planned" panel only). */
export function obsTabsOverride(g: Record<string, unknown> = globalThis as Record<string, unknown>): string[] {
  const v = g.__AI_PRISM_OBS_TABS__
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

/** The tabs to show, in order: what the server enabled AND the build supports, plus the override. */
export function visibleObsTabs(metaTabs: Partial<Record<ObservabilityTab, boolean>> | null | undefined, force: readonly string[] = obsTabsOverride()): ObservabilityTab[] {
  return resolveObservabilityTabs(metaTabs, { force })
}

/** The tab a hash asks for: itself when visible, else activity (schedules and unknown names land there), else the first visible one. */
export function pickObsTab(requested: string | null | undefined, visible: readonly ObservabilityTab[]): ObservabilityTab | null {
  if (!visible.length) return null
  if (requested && (OBSERVABILITY_TABS as readonly string[]).includes(requested) && visible.includes(requested as ObservabilityTab)) return requested as ObservabilityTab
  return visible.includes('activity') ? 'activity' : (visible[0] as ObservabilityTab)
}

export function activityQuery({ from, to, user }: { from: string; to: string; user?: string | null }): string {
  const q = new URLSearchParams({ from, to })
  if (user) q.set('user', user)
  return q.toString()
}

export function auditQuery({ cursor, limit = AUDIT_PAGE_SIZE, action, actor }: { cursor?: string | null; limit?: number; action?: string | null; actor?: string | null }): string {
  const parts = [`limit=${limit}`]
  if (action) parts.push(`action=${encodeURIComponent(action)}`)
  if (actor) parts.push(`actor=${encodeURIComponent(actor)}`)
  if (cursor) parts.push(`cursor=${encodeURIComponent(cursor)}`)
  return parts.join('&')
}

/** An action prefix as the server accepts it (empty = no filter). */
export const validActionPrefix = (s: string): boolean => s === '' || ACTION_PREFIX_RE.test(s)
/** An actor hash as the server accepts it (empty = no filter). */
export const validActorHash = (s: string): boolean => s === '' || ACTOR_RE.test(s)

export type ObsErrorState = 'notAdmin' | 'badPeriod' | 'timeout' | 'error'
export function obsErrorState(status: number, code?: string | null): ObsErrorState {
  if (status === 403) return 'notAdmin'
  if (status === 400 && code === 'bad_period') return 'badPeriod'
  if (status === 503 && code === 'activity_timeout') return 'timeout'
  return 'error'
}

/** The ChartBlock input for one metric per day: a bar chart, one point per day, in order. */
export function activityChartBlock(points: Array<{ day: string; turns: number }>, { title, seriesLabel }: { title: string; seriesLabel: string }) {
  return {
    type: 'chart',
    chartType: 'bar',
    title,
    series: [{ name: seriesLabel, data: points.map((p) => ({ label: p.day, value: p.turns })) }],
  }
}

/** A hash cut for a table cell; the full value stays in the cell's title. */
export function shortHash(h: string | null | undefined): string {
  if (!h) return '—'
  return h.length > 15 ? `${h.slice(0, 15)}…` : h
}

/** What an audit row shows for its actor: the e-mail of a current admin (`actorLabel`), else the shortened hash. */
export function auditActor(row: { actorHash: string; actorLabel?: string | null }): { text: string; hash: string; labelled: boolean } {
  return row.actorLabel ? { text: row.actorLabel, hash: row.actorHash, labelled: true } : { text: shortHash(row.actorHash), hash: row.actorHash, labelled: false }
}

export const userDrillable = (email: string | null | undefined): boolean => typeof email === 'string' && email.includes('@')

// ---- Shares tab (O4) -------------------------------------------------------------------------------------------------------------------

export const SHARES_PAGE_SIZE = 25
export const SHARE_STATUS_FILTERS = ['active', 'expired', 'revoked', 'all'] as const
export type ShareStatusFilter = (typeof SHARE_STATUS_FILTERS)[number]
export const SHARE_CHIPS_SHOWN = 3

/** The query of GET /api/admin/shares: status (default active), limit, and the owner and cursor when given. */
export function sharesQuery({ status, owner, cursor, limit = SHARES_PAGE_SIZE }: { status?: string | null; owner?: string | null; cursor?: string | null; limit?: number }): string {
  const st = (SHARE_STATUS_FILTERS as readonly string[]).includes(status ?? '') ? status : 'active'
  const parts = [`status=${st}`, `limit=${limit}`]
  const o = (owner ?? '').trim().toLowerCase()
  if (o) parts.push(`owner=${encodeURIComponent(o)}`)
  if (cursor) parts.push(`cursor=${encodeURIComponent(cursor)}`)
  return parts.join('&')
}

/** "v3, v7": the versions a `versions` share lists, sorted and once each; empty for any other share. */
export function versionsLabel(nos: readonly number[] | null | undefined): string {
  if (!nos || nos.length === 0) return ''
  return [...new Set(nos)].sort((a, b) => a - b).map((n) => `v${n}`).join(', ')
}

/** The first recipients as chips, and how many more the share has (counted from the total: the server caps the list at 50). */
export function recipientChips(recipients: readonly AdminShareRecipient[], total: number, max = SHARE_CHIPS_SHOWN): { shown: AdminShareRecipient[]; more: number } {
  const shown = recipients.slice(0, max)
  return { shown, more: Math.max(0, Math.max(total, recipients.length) - shown.length) }
}

const ACCESS_ORDER: readonly ShareAccess[] = ['chat_snapshot', 'chat_live_view', 'chat_live_edit', 'chat_live_manage', 'all_versions', 'versions', 'edit', 'manage', 'legacy_snapshot']

/** The access labels of a row: the distinct accesses of its recipients in a fixed order; a snapshot without recipients names what it is. */
export function shareAccessKeys(row: Pick<AdminShareRow, 'mode' | 'kind' | 'recipients'>): ShareAccess[] {
  const seen = new Set(row.recipients.map((r) => r.access).filter((a): a is ShareAccess => !!a))
  if (seen.size === 0 && row.mode === 'snapshot') return [row.kind === 'chat' ? 'chat_snapshot' : 'legacy_snapshot']
  return ACCESS_ORDER.filter((a) => seen.has(a))
}

/** The revoke reason as the server reads it: trimmed, control characters stripped, 1..500 code points. */
export function revokeReasonCheck(raw: string): 'ok' | 'required' | 'too_long' {
  const c = cleanAdminReason(raw)
  return c === null ? 'required' : c === 'too_long' ? 'too_long' : 'ok'
}

/** The catalog key for a failed revoke or list. */
export function shareErrorKey(status: number, code?: string | null): string {
  if (status === 403) return 'obs.notAdmin.title'
  if (status === 404 && code === 'share_not_found') return 'obs.shares.err.gone'
  if (status === 400 && code === 'reason_required') return 'obs.shares.err.reasonRequired'
  if (status === 400 && code === 'reason_too_long') return 'obs.shares.err.reasonTooLong'
  return 'obs.shares.err.generic'
}

/** The badge text of the pending agent requests: null (or 0) shows nothing, 99+ caps. */
export function pendingBadge(n: number | null | undefined): string | null {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 1) return null
  return n > 99 ? '99+' : String(Math.floor(n))
}
