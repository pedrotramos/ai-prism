// Scheduled tasks, the administrator's side (sched-t7; design-schedules-jobs.md §5.5, design-runner.md D.5).
//
// The envelope (app_settings, written with ONE audit row), the metadata-only list, and the pause and resume of one schedule or one owner.
// Every function opens the admin flag itself (withTx {admin:true}); the ROUTE decides who may call (requireAdmin). The list selects metadata columns of
// `schedules` only: the text the user typed is in schedule_contents, which no admin policy reaches, and the bridge row (it carries a job id) is read as
// state + code only, through the scheduler identity (readBridgeStates). The audit rows hold ids, counts and lengths: never the pause reason, a name or a prompt.
import { frequencyBelowFloor, frequencyTooHigh } from '../scheduler/frequency.ts'
import { withTx } from './pool.ts'
import type { DbClient } from './pool.ts'
import { actorHash, principalTarget, recordAdminAction } from '../audit.ts'
import { ScheduleError, nextSlot, parseCadence } from './schedules.ts'
import { readBridgeStates, readLastRunErrors } from './agentScheduler.ts'
import { schedulesEnvelopeLockName, schedulesLockName } from '../lockKeys.ts'
import { notifySchedulesChanged } from '../scheduler/scheduleEvents.ts'

/** The frequency presets, shortest first; the envelope's floor is one of them ('weekdays' counts as daily). Hourly is the shortest interval there is. */
export const SCHEDULE_FREQUENCIES = ['hourly', 'daily', 'weekly', 'monthly'] as const
export type ScheduleFrequencyFloor = (typeof SCHEDULE_FREQUENCIES)[number]
/** Whether `freq` is below the envelope's floor: the one rule (scheduler/frequency.ts), shared by the create check, the edit and resume checks and the proposal tool. */
export { frequencyBelowFloor }

export interface ScheduleEnvelope {
  /** the admin's switch: off means nothing is dispatched (the engine's cache holds it) */
  enabled: boolean
  /** the per-run cost cap (the existing `cost_cap`); the dispatcher passes it to the turn */
  maxRunCostUsd: number
  maxPerUser: number
  /** the shortest allowed preset. It can only raise the hard floor of one fire an hour per schedule (scheduler/frequency.ts, design 14.6); there is no total per user */
  minFrequency: ScheduleFrequencyFloor
}
export const SCHEDULE_SETTING_KEYS = Object.freeze({ enabled: 'schedules_enabled', maxRunCostUsd: 'schedules_max_run_cost_usd', maxPerUser: 'schedules_max_per_user', minFrequency: 'schedules_min_frequency' } as const)
export const SCHEDULE_SETTING_DEFAULTS: Readonly<ScheduleEnvelope> = Object.freeze({ enabled: false, maxRunCostUsd: 1, maxPerUser: 10, minFrequency: 'hourly' })
export const SCHEDULE_SETTING_RANGES = Object.freeze({ maxRunCostUsd: [0.05, 50], maxPerUser: [1, 50] } as const)

type Raw = Record<string, any> // any: a pg row
type Q = { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> } // any: pg rows

function validValue<K extends keyof ScheduleEnvelope>(field: K, v: unknown): v is ScheduleEnvelope[K] {
  if (field === 'enabled') return typeof v === 'boolean'
  if (field === 'minFrequency') return typeof v === 'string' && (SCHEDULE_FREQUENCIES as readonly string[]).includes(v)
  const [lo, hi] = SCHEDULE_SETTING_RANGES[field as 'maxRunCostUsd' | 'maxPerUser']
  return typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi && (field !== 'maxPerUser' || Number.isInteger(v))
}

/** Reads the envelope on `c` (one query); an absent or out-of-range value is its default. */
export async function readEnvelopeOn(c: Q): Promise<ScheduleEnvelope> {
  const r = await c.query(`SELECT key, value FROM app_settings WHERE key = ANY($1::text[])`, [Object.values(SCHEDULE_SETTING_KEYS)])
  const by = Object.fromEntries(r.rows.map((x: Raw) => [x.key, x.value]))
  const out: ScheduleEnvelope = { ...SCHEDULE_SETTING_DEFAULTS }
  for (const f of Object.keys(SCHEDULE_SETTING_KEYS) as (keyof ScheduleEnvelope)[]) {
    const v = by[SCHEDULE_SETTING_KEYS[f]]
    if (validValue(f, v)) (out as unknown as Record<string, unknown>)[f] = v
  }
  return out
}

/** The envelope (any identity may read; the admin screen and the create check use it). */
export async function readScheduleEnvelope(email: string, token: string | null): Promise<ScheduleEnvelope> {
  return withTx(email, token, (c: DbClient) => readEnvelopeOn(c))
}

/** Writes the given settings and ONE audit row ('schedules.settings', the values only) in one transaction. Validated before any write: ScheduleError('invalid_setting'). */
export async function writeScheduleEnvelope(adminEmail: string, token: string | null, s: Partial<ScheduleEnvelope>): Promise<void> {
  const patch: Record<string, boolean | number | string> = {}
  for (const [f, v] of Object.entries(s ?? {})) {
    if (!(f in SCHEDULE_SETTING_KEYS) || !validValue(f as keyof ScheduleEnvelope, v)) throw new ScheduleError('invalid_setting', `invalid_setting: ${f}`)
    patch[f] = v as boolean | number | string
  }
  if (!Object.keys(patch).length) throw new ScheduleError('invalid_setting', 'invalid_setting: empty')
  await withTx(
    adminEmail,
    token,
    async (c: DbClient) => {
      // a change of the switch waits for a claim in flight and is seen by every claim after it (see claimScheduleDispatches): the global stop has no gap
      if ('enabled' in patch) await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [schedulesEnvelopeLockName()])
      for (const [field, value] of Object.entries(patch)) {
        await c.query(
          `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_hash = EXCLUDED.updated_by_hash, updated_at = NOW()`,
          [SCHEDULE_SETTING_KEYS[field as keyof typeof SCHEDULE_SETTING_KEYS], JSON.stringify(value), actorHash(adminEmail)]
        )
      }
      await recordAdminAction(c, adminEmail, { action: 'schedules.settings', target: 'app_settings', details: patch })
    },
    { admin: true }
  )
}

/**
 * The frequency rule on an existing schedule's new cadence (an edit), inside its transaction: ScheduleError('frequency_too_high') for more than one fire an
 * hour (a sub-hour name or interval, or a cron with two fires under 60 minutes apart in the next 7 days) and ('frequency_below_floor') under the admin's floor.
 * The shared check: a new schedule goes through assertWithinEnvelope (the floor) and parseCadence (the spacing), the proposal card through the same.
 */
export async function assertFrequencyAllowed(c: Q, rawCadence: unknown, freq: string): Promise<void> {
  if (frequencyTooHigh(rawCadence)) throw new ScheduleError('frequency_too_high')
  if (frequencyBelowFloor(freq, (await readEnvelopeOn(c)).minFrequency)) throw new ScheduleError('frequency_below_floor')
}

/**
 * Throws ScheduleError('frequency_below_floor' | 'schedules_limit') when the envelope refuses a new schedule. Called inside the creating transaction, which
 * it serialises per owner (a transaction-level advisory lock): the count and the insert are one step, so two concurrent creates at the cap give one success.
 */
export async function assertWithinEnvelope(c: Q, ownerEmail: string, freq: string): Promise<void> {
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [schedulesLockName(ownerEmail)])
  const env = await readEnvelopeOn(c)
  if (frequencyBelowFloor(freq, env.minFrequency)) throw new ScheduleError('frequency_below_floor')
  const n = (await c.query(`SELECT count(*)::int AS n FROM schedules WHERE owner_email = $1`, [ownerEmail])).rows[0].n as number
  if (n >= env.maxPerUser) throw new ScheduleError('schedules_limit')
}

// ---- the list ----------------------------------------------------------------------------------------------------------------------------------

/** The EXACT keys of an admin list row (design-runner.md D.5 minus `identityMode`, plus `bridgeState` and `bridgeCode` of §5.5). A test pins the set. */
export const ADMIN_SCHEDULE_KEYS = [
  'id', 'ownerEmail', 'frequency', 'cadenceLabel', 'status', 'pausedBy', 'pausedReason', 'pausedAt', 'disabledReason', 'toolNames', 'model', 'createdAt', 'nextRunAt', 'lastRunAt', 'lastRunStatus', 'lastErrorCode',
  'runCount', 'avgCostUsd', 'totalCostUsd', 'consecutiveFailures', 'ownerLastAccessedAt', 'bridgeState', 'bridgeCode',
] as const
export interface AdminScheduleRow {
  id: string
  ownerEmail: string
  frequency: string
  /** preset + timezone: nothing the user typed */
  cadenceLabel: string
  status: string
  pausedBy: 'admin' | 'user' | 'system' | null
  /** the admin's own text */
  pausedReason: string | null
  pausedAt: string | null
  disabledReason: string | null
  toolNames: string[]
  model: string | null
  createdAt: string
  nextRunAt: string | null
  lastRunAt: string | null
  lastRunStatus: string | null
  /** the error CODE of the latest finished run (a code only, never text), or null */
  lastErrorCode: string | null
  runCount: number
  avgCostUsd: number | null
  totalCostUsd: number
  consecutiveFailures: number
  ownerLastAccessedAt: string | null
  bridgeState: 'active' | 'broken' | 'pending' | 'none'
  bridgeCode: string | null
}
export interface AdminSchedulePage {
  items: AdminScheduleRow[]
  nextCursor: string | null
}
export const ADMIN_PAGE_DEFAULT = 50
export const ADMIN_PAGE_MAX = 100
const STATUSES = new Set(['active', 'paused_user', 'paused_admin', 'paused_system'])
const isId = (id: unknown): id is string => typeof id === 'string' && /^\d{1,18}$/.test(id)
const iso = (v: unknown): string | null => (v == null ? null : v instanceof Date ? v.toISOString() : String(v))
const PAUSED_BY: Record<string, AdminScheduleRow['pausedBy']> = { paused_admin: 'admin', paused_user: 'user', paused_system: 'system' }

/** The admin's list of every owner's schedules, newest first. Metadata only: the SELECT names its columns, and never joins schedule_contents. */
export async function listSchedulesForAdmin(
  adminEmail: string,
  token: string | null,
  o: { status?: string; owner?: string; cursor?: string; limit?: number } = {}
): Promise<AdminSchedulePage> {
  if (o.status !== undefined && !STATUSES.has(o.status)) throw new ScheduleError('bad_status')
  if (o.cursor !== undefined && !isId(o.cursor)) throw new ScheduleError('bad_cursor')
  const limit = o.limit === undefined ? ADMIN_PAGE_DEFAULT : o.limit
  if (!Number.isInteger(limit) || limit < 1 || limit > ADMIN_PAGE_MAX) throw new ScheduleError('bad_limit')
  const rows: Raw[] = await withTx(
    adminEmail,
    token,
    async (c: DbClient) =>
      (
        await c.query(
          `SELECT id::text, owner_email, cadence, frequency, status, paused_reason, paused_at, disabled_reason, model, tools, next_run_at, last_run_at, last_run_status,
                  run_count, total_cost_usd, priced_runs, consecutive_failures, created_at, last_accessed_at
             FROM schedules
            WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR owner_email = $2) AND ($3::bigint IS NULL OR id < $3::bigint)
            ORDER BY id DESC LIMIT $4`,
          [o.status ?? null, o.owner ?? null, o.cursor ?? null, limit + 1]
        )
      ).rows,
    { admin: true }
  )
  const page = rows.slice(0, limit)
  const bridges = await readBridgeStates([...new Set(page.map((r) => r.owner_email as string))])
  const lastErrors = await readLastRunErrors(page.map((r) => r.id as string))
  const items = page.map((r): AdminScheduleRow => {
    const b = bridges.get(r.owner_email)
    const total = Number(r.total_cost_usd)
    return {
      id: r.id,
      ownerEmail: r.owner_email,
      frequency: r.frequency,
      cadenceLabel: `${r.frequency} · ${r.cadence?.tz ?? ''}`,
      status: r.status,
      pausedBy: PAUSED_BY[r.status] ?? null,
      pausedReason: r.paused_reason ?? null,
      pausedAt: iso(r.paused_at),
      disabledReason: r.disabled_reason ?? null,
      toolNames: r.tools ?? [],
      model: r.model ?? null,
      createdAt: iso(r.created_at) as string,
      nextRunAt: iso(r.next_run_at),
      lastRunAt: iso(r.last_run_at),
      lastRunStatus: r.last_run_status ?? null,
      lastErrorCode: lastErrors.get(r.id) ?? null,
      runCount: r.run_count,
      avgCostUsd: r.priced_runs > 0 ? total / r.priced_runs : null,
      totalCostUsd: total,
      consecutiveFailures: r.consecutive_failures,
      ownerLastAccessedAt: iso(r.last_accessed_at),
      bridgeState: (b?.state as AdminScheduleRow['bridgeState']) ?? 'none',
      bridgeCode: b?.code ?? null,
    }
  })
  return { items, nextCursor: rows.length > limit && page.length ? (page[page.length - 1]!.id as string) : null }
}

// ---- pause and resume --------------------------------------------------------------------------------------------------------------------------

/**
 * Pauses an ACTIVE schedule as the admin ('paused_admin'): the owner then gets admin_paused on pause and resume (the guard trigger of migration 0054
 * enforces it as well). One audit row ('schedule.pause': the id and the reason's LENGTH, never its text). 'not_active' for a schedule that is already paused.
 */
export async function pauseScheduleAsAdmin(adminEmail: string, token: string | null, id: string, reason: string): Promise<'paused' | 'not_found' | 'not_active'> {
  if (!isId(id)) return 'not_found'
  return withTx(
    adminEmail,
    token,
    async (c: DbClient) => {
      const cur = (await c.query(`SELECT status FROM schedules WHERE id = $1::bigint FOR UPDATE`, [id])).rows[0]
      if (!cur) return 'not_found' as const
      if (cur.status !== 'active') return 'not_active' as const
      await c.query(`UPDATE schedules SET status = 'paused_admin', paused_reason = $2, paused_at = now(), next_run_at = NULL, updated_at = now() WHERE id = $1::bigint`, [id, reason])
      await recordAdminAction(c, adminEmail, { action: 'schedule.pause', target: `schedule:${id}`, details: { id, reasonLength: reason.length } })
      return 'paused' as const
    },
    { admin: true }
  )
}

/** The owner of one schedule, as the admin (RLS admin view; the id only): null when none. Used by the resume rule, which is about the OWNER's grant. */
export async function scheduleOwnerAsAdmin(adminEmail: string, token: string | null, id: string): Promise<string | null> {
  if (!isId(id)) return null
  return withTx(adminEmail, token, async (c: DbClient) => (await c.query(`SELECT owner_email FROM schedules WHERE id = $1::bigint`, [id])).rows[0]?.owner_email ?? null, { admin: true })
}

/** Resumes an admin pause: the schedule is active again with its slot recomputed from now (a missed occurrence is not back-filled). One audit row ('schedule.resume'). */
export async function resumeScheduleAsAdmin(adminEmail: string, token: string | null, id: string): Promise<'resumed' | 'not_found' | 'not_paused'> {
  if (!isId(id)) return 'not_found'
  const out = await withTx(
    adminEmail,
    token,
    async (c: DbClient) => {
      const cur = (await c.query(`SELECT status, cadence, owner_email FROM schedules WHERE id = $1::bigint FOR UPDATE`, [id])).rows[0]
      if (!cur) return 'not_found' as const
      if (cur.status !== 'paused_admin') return 'not_paused' as const
      const next = nextSlot(parseCadence(cur.cadence), new Date(), cur.owner_email)
      await c.query(`UPDATE schedules SET status = 'active', paused_reason = NULL, paused_at = NULL, next_run_at = $2::timestamptz, updated_at = now() WHERE id = $1::bigint`, [id, next])
      await recordAdminAction(c, adminEmail, { action: 'schedule.resume', target: `schedule:${id}`, details: { id } })
      return next
    },
    { admin: true }
  )
  if (out instanceof Date) {
    notifySchedulesChanged({ nextDueAt: out })
    return 'resumed'
  }
  return out
}

/** Pauses every ACTIVE schedule of one owner as the admin; returns how many. One audit row ('schedule.pause_owner': the owner's hash, the count, the reason's length). */
export async function pauseOwnerAsAdmin(adminEmail: string, token: string | null, owner: string, reason: string): Promise<number> {
  return withTx(
    adminEmail,
    token,
    async (c: DbClient) => {
      const r = await c.query(
        `UPDATE schedules SET status = 'paused_admin', paused_reason = $2, paused_at = now(), next_run_at = NULL, updated_at = now() WHERE owner_email = $1 AND status = 'active' RETURNING id`,
        [owner, reason]
      )
      const n = r.rows.length
      if (n) await recordAdminAction(c, adminEmail, { action: 'schedule.pause_owner', target: principalTarget(owner), details: { count: n, reasonLength: reason.length } })
      return n
    },
    { admin: true }
  )
}

/** Resumes every admin-paused schedule of one owner (each slot recomputed from now); returns how many. One audit row ('schedule.resume_owner'). */
export async function resumeOwnerAsAdmin(adminEmail: string, token: string | null, owner: string): Promise<number> {
  const out = await withTx(
    adminEmail,
    token,
    async (c: DbClient) => {
      const rows = (await c.query(`SELECT id::text, cadence FROM schedules WHERE owner_email = $1 AND status = 'paused_admin' ORDER BY id FOR UPDATE`, [owner])).rows
      let earliest: Date | null = null
      for (const r of rows) {
        const next = nextSlot(parseCadence(r.cadence), new Date(), owner)
        await c.query(`UPDATE schedules SET status = 'active', paused_reason = NULL, paused_at = NULL, next_run_at = $2::timestamptz, updated_at = now() WHERE id = $1::bigint`, [r.id, next])
        if (!earliest || next < earliest) earliest = next
      }
      if (rows.length) await recordAdminAction(c, adminEmail, { action: 'schedule.resume_owner', target: principalTarget(owner), details: { count: rows.length } })
      return { n: rows.length, earliest }
    },
    { admin: true }
  )
  if (out.earliest) notifySchedulesChanged({ nextDueAt: out.earliest })
  return out.n
}
