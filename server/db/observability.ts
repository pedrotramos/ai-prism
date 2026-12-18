// The Observability Center's reads (item 28, O2): activity by day, user and kind, as METADATA only (D6). The database side is the
// SECURITY DEFINER aip_admin_* functions of 0047, which return counts and ids and no content column; this module calls them in ONE
// admin-flag transaction, rolls the rows up (zero-filled days, top users, an '(other)' bucket) and keeps the answer for 60 s per
// parameter set. A drill-down into one user is audited BEFORE the data is read (recordUserView), and the cache never skips that audit:
// the route calls it first, on every request.
import { withTx } from './pool.ts'
import type { Ident } from './pool.ts'
import { readAppSettings } from './admin.ts'
import { recordAdminAction, principalTarget } from '../audit.ts'
import { ACTIVITY_DIMS, ACTIVITY_MAX_DAYS, ACTIVITY_TOP_KEYS, ACTIVITY_TOP_USERS, OBSERVABILITY_TAB_SUPPORTED } from '../../shared/observability.ts'
import type { ActivityBreakdownRow, ActivityDay, ActivityDim, ActivityNote, ActivityResponse, ActivityTotals, ActivityUserRow, ObservabilityMeta } from '../../shared/observability.ts'

const DAY_MS = 86_400_000
const CACHE_TTL_MS = 60_000
const CACHE_MAX = 50
const num = (v: unknown): number => (v == null ? 0 : Number(v))
// cost_usd is NUMERIC(14,6): six decimals are exact, so round the float sum back to them
const usd = (v: number): number => Math.round(v * 1e6) / 1e6
const isoDay = (d: Date | string): string => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10))

export interface ActivityDayRow {
  day: Date | string
  user_email: string
  chats_created: number
  chats_active: number
  turns: number
  artifacts_created: number
  artifact_edits: number
  images: number
  tool_calls: number
  tool_errors: number
  model_calls: number
  prompt_tokens: unknown
  completion_tokens: unknown
  cost_usd: unknown
  unpriced: number
  last_at: Date | string | null
}
export interface BreakdownDbRow {
  key: string
  calls: number
  errors: number
  cost_usd: unknown
  unpriced: number
  users: number
}

const zero = (): ActivityTotals => ({
  activeUsers: 0, chatsCreated: 0, chatsActive: 0, turns: 0, artifactsCreated: 0, artifactEdits: 0, images: 0,
  toolCalls: 0, toolErrors: 0, modelCalls: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, unpricedCalls: 0,
})
function add(t: ActivityTotals, r: ActivityDayRow): void {
  t.chatsCreated += num(r.chats_created)
  t.chatsActive += num(r.chats_active)
  t.turns += num(r.turns)
  t.artifactsCreated += num(r.artifacts_created)
  t.artifactEdits += num(r.artifact_edits)
  t.images += num(r.images)
  t.toolCalls += num(r.tool_calls)
  t.toolErrors += num(r.tool_errors)
  t.modelCalls += num(r.model_calls)
  t.promptTokens += num(r.prompt_tokens)
  t.completionTokens += num(r.completion_tokens)
  t.costUsd += num(r.cost_usd)
  t.unpricedCalls += num(r.unpriced)
}
const fixed = (t: ActivityTotals): ActivityTotals => ({ ...t, costUsd: usd(t.costUsd) })

/** Every UTC day of [from, to], inclusive. */
function daysOf(from: string, to: string): string[] {
  const out: string[] = []
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10))
  return out
}

/**
 * The function rows (one per UTC day and user) as the API shape: the totals, every day of the period (zero-filled), and the users ranked by
 * cost then turns (the first ACTIVITY_TOP_USERS; `withUsers: false` for a drill-down). `chatsActive` is summed per day and user, so a chat
 * that spans two days counts on each.
 */
export function rollupActivity(rows: ActivityDayRow[], { from, to }: { from: string; to: string }, { withUsers = true }: { withUsers?: boolean } = {}): Pick<ActivityResponse, 'totals' | 'byDay' | 'byUser'> {
  const days = new Map<string, { t: ActivityTotals; users: Set<string> }>(daysOf(from, to).map((d) => [d, { t: zero(), users: new Set() }]))
  const users = new Map<string, { t: ActivityTotals; last: number | null }>()
  const total = zero()
  const everyone = new Set<string>()
  for (const r of rows) {
    const day = days.get(isoDay(r.day))
    if (day) {
      add(day.t, r)
      day.users.add(r.user_email)
    }
    add(total, r)
    everyone.add(r.user_email)
    const u = users.get(r.user_email) ?? { t: zero(), last: null }
    add(u.t, r)
    const at = r.last_at ? new Date(r.last_at).getTime() : null
    if (at != null && (u.last == null || at > u.last)) u.last = at
    users.set(r.user_email, u)
  }
  total.activeUsers = everyone.size
  const byDay: ActivityDay[] = [...days].map(([day, d]) => ({ day, ...fixed({ ...d.t, activeUsers: d.users.size }) }))
  const byUser: ActivityUserRow[] = withUsers
    ? [...users]
        .map(([userEmail, u]) => ({ userEmail, ...fixed({ ...u.t, activeUsers: 1 }), lastActiveAt: u.last == null ? null : new Date(u.last).toISOString() }))
        .sort((a, b) => b.costUsd - a.costUsd || b.turns - a.turns || (a.userEmail < b.userEmail ? -1 : a.userEmail > b.userEmail ? 1 : 0))
        .slice(0, ACTIVITY_TOP_USERS)
    : []
  return { totals: fixed(total), byDay, byUser }
}

/**
 * One dimension's rows, the first ACTIVITY_TOP_KEYS by calls and the rest folded into '(other)' (its `users` is the largest of the folded
 * rows: distinct users cannot be added). `priced: false` for a dimension that has no money (tools, artifact kinds): costUsd is null.
 */
export function rollupBreakdown(rows: BreakdownDbRow[], { priced = true }: { priced?: boolean } = {}): ActivityBreakdownRow[] {
  const sorted = [...rows].sort((a, b) => num(b.calls) - num(a.calls) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const shape = (r: BreakdownDbRow): ActivityBreakdownRow => ({ key: r.key, calls: num(r.calls), errors: num(r.errors), costUsd: priced ? usd(num(r.cost_usd)) : null, users: num(r.users) })
  const top = sorted.slice(0, ACTIVITY_TOP_KEYS).map(shape)
  const rest = sorted.slice(ACTIVITY_TOP_KEYS)
  if (!rest.length) return top
  const other: ActivityBreakdownRow = { key: '(other)', calls: 0, errors: 0, costUsd: priced ? 0 : null, users: 0 }
  for (const r of rest) {
    other.calls += num(r.calls)
    other.errors += num(r.errors)
    if (priced) other.costUsd = usd((other.costUsd ?? 0) + num(r.cost_usd))
    other.users = Math.max(other.users, num(r.users))
  }
  return [...top, other]
}

// ---- the 60 s cache ---------------------------------------------------------------------------------------------------------

export interface ActivityKey {
  from: string
  to: string
  user: string | null
}
/** A small TTL map: the key is (from, to, user), the oldest entry goes at CACHE_MAX. It holds aggregates only, never content. */
export function createActivityCache<T = ActivityResponse>({ now = Date.now, ttlMs = CACHE_TTL_MS, max = CACHE_MAX }: { now?: () => number; ttlMs?: number; max?: number } = {}) {
  const map = new Map<string, { at: number; value: T }>()
  const keyOf = (k: ActivityKey) => JSON.stringify([k.from, k.to, k.user ?? null])
  return {
    get(k: ActivityKey): T | undefined {
      const e = map.get(keyOf(k))
      if (!e) return undefined
      if (now() - e.at >= ttlMs) {
        map.delete(keyOf(k))
        return undefined
      }
      return e.value
    },
    set(k: ActivityKey, value: T): void {
      map.delete(keyOf(k))
      map.set(keyOf(k), { at: now(), value })
      while (map.size > max) map.delete(map.keys().next().value as string)
    },
    size: () => map.size,
    clear: () => map.clear(),
  }
}
const cache = createActivityCache()
/** Tests: drop what the process cached. */
export const clearActivityCache = (): void => cache.clear()

// ---- the reads --------------------------------------------------------------------------------------------------------------

const DIM_SQL: Record<ActivityDim, { dim: string; priced: boolean }> = {
  kind: { dim: 'kind', priced: true },
  model: { dim: 'model', priced: true },
  tool: { dim: 'tool', priced: false },
  artifactKind: { dim: 'artifact_kind', priced: false },
}

/**
 * The activity of the period (and of one user, when `user` is given), through the 0047 functions, in one admin-flag transaction.
 * `from`/`to` are inclusive ISO days already validated (≤ ACTIVITY_MAX_DAYS). A statement timeout (57014) reaches the caller as it is: the
 * route answers 503.
 */
export async function activityReport(
  adminEmail: Ident,
  adminToken: Ident,
  { from, to, user = null }: { from: string; to: string; user?: string | null },
  { log = (_: { ms: number; days: number; cached: boolean; user: boolean }) => {} } = {}
): Promise<ActivityResponse> {
  const key = { from, to, user }
  const hit = cache.get(key)
  const days = daysOf(from, to).length
  if (hit) {
    log({ ms: 0, days, cached: true, user: user != null })
    return { ...hit, cached: true }
  }
  const started = Date.now()
  const out = await withTx(
    adminEmail,
    adminToken,
    async (c) => {
      const dayRows = (await c.query(`SELECT * FROM aip_admin_activity_days($1::date, $2::date, $3)`, [from, to, user])).rows as ActivityDayRow[]
      const breakdowns = {} as Record<ActivityDim, ActivityBreakdownRow[]>
      for (const d of ACTIVITY_DIMS) {
        const rows = (await c.query(`SELECT * FROM aip_admin_activity_breakdown($1::date, $2::date, $3, $4)`, [from, to, DIM_SQL[d].dim, user])).rows as BreakdownDbRow[]
        breakdowns[d] = rollupBreakdown(rows, { priced: DIM_SQL[d].priced })
      }
      const first = (await c.query(`SELECT aip_admin_first_artifact_version() AS at`)).rows[0]?.at as Date | null | undefined
      const retention = (await readAppSettings(c)).retentionDays
      const notes: ActivityNote[] = []
      if (first && Date.parse(`${from}T00:00:00Z`) < new Date(first).getTime()) notes.push('artifacts_since_versioning')
      if (retention > 0 && Date.parse(`${from}T00:00:00Z`) < Date.now() - retention * DAY_MS) notes.push('retention_trims_chats')
      return { ...rollupActivity(dayRows, { from, to }, { withUsers: user == null }), breakdowns, notes }
    },
    { admin: true }
  )
  const response: ActivityResponse = { period: { from, to }, user, ...out, generatedAt: new Date().toISOString(), cached: false }
  cache.set(key, response)
  log({ ms: Date.now() - started, days, cached: false, user: user != null })
  return response
}

/**
 * Writes `observability.user_view` (target: the user as a keyed hash, never the e-mail; details: the period) in its own short transaction.
 * The route calls it BEFORE it reads a drill-down, so a failed audit write is an error and no data.
 */
export async function recordUserView(adminEmail: Ident, adminToken: Ident, user: string, period: { from: string; to: string }): Promise<void> {
  await withTx(
    adminEmail,
    adminToken,
    async (c) => {
      await recordAdminAction(c, adminEmail, { action: 'observability.user_view', target: principalTarget(user, 'user'), details: { from: period.from, to: period.to } })
    },
    { admin: true }
  )
}

/**
 * The agent approval queue (O5): on unless the agents settings say otherwise (only an explicit `false` of agent_studio_enabled or
 * agent_broad_share_enabled turns it off, as in studioAgentsApi), and the number of requests waiting for a decision. An absent agents
 * table (the feature is not deployed) is "off", not an error: the center must still open. Reads settings and one count; no content.
 */
export async function agentQueueState(c: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> }): Promise<{ enabled: boolean; pending: number | null }> {
  try {
    const s = await c.query(`SELECT key, value FROM app_settings WHERE key = ANY($1::text[])`, [['agent_studio_enabled', 'agent_broad_share_enabled']])
    if (s.rows.some((r: { value: unknown }) => r.value === false)) return { enabled: false, pending: null }
    const n = await c.query(`SELECT count(*) AS n FROM agent_share_requests WHERE status = 'pending'`)
    return { enabled: true, pending: Number(n.rows[0]?.n ?? 0) }
  } catch (e) {
    if ((e as { code?: string })?.code === '42P01') return { enabled: false, pending: null }
    throw e
  }
}

/**
 * Which tabs the server offers. activity, shares and audit follow the build flag. agentApprovals follows the agents settings (see
 * agentQueueState) and carries the pending count for the badges. schedules is off (D66).
 */
export async function meta(adminEmail?: Ident, adminToken?: Ident): Promise<ObservabilityMeta> {
  const S = OBSERVABILITY_TAB_SUPPORTED
  const q = adminEmail !== undefined && adminToken !== undefined ? await withTx(adminEmail, adminToken, (c) => agentQueueState(c), { admin: true }) : { enabled: false, pending: null }
  return {
    tabs: { activity: S.activity, shares: S.shares, agentApprovals: q.enabled, audit: S.audit, schedules: S.schedules },
    maxPeriodDays: ACTIVITY_MAX_DAYS,
    pendingAgentRequests: q.pending,
  }
}
