// The client's view of the optional OAuth app connection (D60): GET /api/oauth-connection, and the pure mappings from that view to the
// notices the user menu and the admin card show.
//
// The fetch happens when the account menu opens, never at boot and never on a timer (D52: nothing polls), so the shell, login and chat do
// not wait for it. A failed or malformed answer is treated as org 'unreachable' / 'internal': the surface shows a notice, nothing breaks.
import { useCallback, useEffect, useRef, useState } from 'react'
import { getJSON } from '../api.ts'
import { oauthConnectionUiEnabled } from './oauthConnectionUi.ts'
import type { CapabilityView, FeatureReason } from '../../../shared/oauthConnection.ts'

const unavailable = (reason: FeatureReason) => ({ available: false, reason })
export const UNREACHABLE_VIEW: CapabilityView = Object.freeze({
  org: 'unreachable',
  orgCode: 'internal',
  user: 'not_consented',
  features: Object.freeze({ offline_schedules: unavailable('unreachable'), budget_usage: unavailable('unreachable') }),
}) as CapabilityView

const ORGS = new Set(['disabled', 'not_configured', 'unreachable', 'ready'])
const USERS = new Set(['not_consented', 'consented', 'refused'])
const REASONS = new Set(['ok', 'unsupported', 'disabled', 'feature_off', 'not_configured', 'unreachable', 'not_consented', 'refused', 'scope_missing'])

/** Anything that is not a well-formed view is the unreachable one: the client never trusts the shape. */
export function normalizeView(v: unknown): CapabilityView {
  const o = v as Partial<CapabilityView> | null | undefined
  const f = o?.features
  const ok = (x: { available?: unknown; reason?: unknown } | undefined) => !!x && typeof x.available === 'boolean' && typeof x.reason === 'string' && REASONS.has(x.reason)
  if (!o || typeof o !== 'object' || !ORGS.has(String(o.org)) || !USERS.has(String(o.user)) || !f || !ok(f.offline_schedules) || !ok(f.budget_usage)) return UNREACHABLE_VIEW
  const view: CapabilityView = { org: o.org!, user: o.user!, features: { offline_schedules: { ...f.offline_schedules }, budget_usage: { ...f.budget_usage } } }
  if (typeof o.orgCode === 'string') view.orgCode = o.orgCode
  if (typeof o.userCode === 'string') view.userCode = o.userCode
  if (typeof o.sessionExpiresAt === 'string') view.sessionExpiresAt = o.sessionExpiresAt
  return view
}

export type NoticeAction = 'authorize' | 'reauthorize' | null
export interface BudgetNotice {
  key: string
  action: NoticeAction
  /** a dot on the account row: only for a loss the user can fix (refused), never for a permanent state */
  dot: boolean
}

/**
 * The one-line notice of the budget slot for a feature reason. D63: while the admin has not configured the connection (unsupported, off,
 * not chosen, incomplete) the user sees NO budget element at all, so those reasons return null, like the available case (the rows replace
 * the notice, B2). Notices stay only where the user can act or where a configured connection is failing.
 */
export function budgetNotice(reason: FeatureReason): BudgetNotice | null {
  switch (reason) {
    case 'ok':
    case 'unsupported':
    case 'disabled':
    case 'feature_off':
    case 'not_configured':
      return null
    case 'unreachable':
      return { key: 'oauthConnection.budget.broken', action: null, dot: false }
    case 'not_consented':
      return { key: 'oauthConnection.budget.not_consented', action: 'authorize', dot: false }
    case 'scope_missing':
      return { key: 'oauthConnection.budget.scope_missing', action: 'reauthorize', dot: false }
    case 'refused':
      return { key: 'oauthConnection.budget.refused', action: 'reauthorize', dot: true }
  }
}

export interface ScheduleEntryState {
  disabled: boolean
  /** the explanation for the hover AND keyboard-focus tooltip, and the accessible description; null when the entry is usable */
  tooltipKey: string | null
}

/**
 * The state of the sidebar's Schedules entry (rendered by the schedules task, T6): visible to everybody, disabled while offline schedules
 * are not available (D61/D63: every schedule runs with the user's credential, so without the connection nothing can run). It FAILS CLOSED: a view that has
 * not loaded (null/undefined) is disabled too, and so is a failed load (the unreachable view). The entry must render
 * aria-disabled="true", show `t(tooltipKey)` on hover AND on focus (not hover-only), and point aria-describedby at that text.
 */
export function scheduleEntryState(view: CapabilityView | null | undefined): ScheduleEntryState {
  if (view && view.features.offline_schedules.available) return { disabled: false, tooltipKey: null }
  return { disabled: true, tooltipKey: 'oauthConnection.schedules.disabled' }
}

export interface ConnectionRow {
  key: string
  action: 'revoke' | 'renew' | 'authorize'
  days?: number
}

const PERMANENT = new Set<FeatureReason>(['unsupported', 'disabled', 'feature_off'])

/** The connection row of the menu: only when the org is ready and at least one feature is on. */
export function connectionRow(view: CapabilityView, nowMs: number = Date.now()): ConnectionRow | null {
  if (view.org !== 'ready') return null
  if (Object.values(view.features).every((f) => PERMANENT.has(f.reason))) return null
  if (view.user === 'consented') {
    if (view.userCode === 'expires_soon' && view.sessionExpiresAt) {
      const days = Math.max(0, Math.ceil((Date.parse(view.sessionExpiresAt) - nowMs) / 86_400_000))
      return { key: 'oauthConnection.menu.expires_soon', action: 'renew', days }
    }
    return { key: 'oauthConnection.menu.consented', action: 'revoke' }
  }
  return { key: 'oauthConnection.menu.not_authorized', action: 'authorize' }
}

/** The admin-only line of the menu: the connection is on but not working. */
export function adminLine(view: CapabilityView, isAdmin: boolean): boolean {
  return isAdmin && (view.org === 'not_configured' || view.org === 'unreachable')
}

export type AdminStatus = 'disabled' | 'not_configured' | 'unreachable' | 'unverified' | 'ready'
export function adminStatus(view: Pick<CapabilityView, 'org' | 'orgCode'>): AdminStatus {
  if (view.org === 'ready') return view.orgCode === 'unverified' ? 'unverified' : 'ready'
  return view.org
}

/** The view of the signed-in user, fetched each time `active` turns true (and on reload()). No timer. */
export function useOauthConnection(active: boolean): { view: CapabilityView | null; reload: () => void } {
  const [view, setView] = useState<CapabilityView | null>(null)
  const seq = useRef(0)
  const load = useCallback(() => {
    if (!oauthConnectionUiEnabled()) return // D67: no UI, no request
    const mine = ++seq.current
    getJSON<unknown>('/api/oauth-connection')
      .then((v) => mine === seq.current && setView(normalizeView(v)))
      .catch(() => mine === seq.current && setView(UNREACHABLE_VIEW))
  }, [])
  useEffect(() => {
    if (active) load()
    return () => {
      seq.current++
    }
  }, [active, load])
  return { view, reload: load }
}
