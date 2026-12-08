// Pure rules of the admin Observability page (#/observability, item 28 O3): which tabs show, which one a hash asks for, the query strings of
// the two routes the page reads, the page state of a failed read, and the day chart. No React here, so node --test covers it
// (observabilityUi.test.ts). Metadata only (D6): nothing in this file names a title, a message or an artifact's content.
import { OBSERVABILITY_TABS, resolveObservabilityTabs } from '../../../shared/observability.ts'
import type { ObservabilityTab } from '../../../shared/observability.ts'

export const AUDIT_PAGE_SIZE = 25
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
