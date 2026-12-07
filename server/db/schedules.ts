// User schedules (v2-scope runner-t4, migration 0041): the owner's data layer, the admin's pause, and the envelope settings the scheduler reads.
//
// Every function runs inside withTx with the caller's identity, so RLS limits it to the caller's rows; each owner function also scopes by owner_email
// (defence in depth) and a row that is not the caller's is "not found" (null / false / []), never a different answer. The rules the database itself enforces
// (an admin pause is not the owner's to lift, the scheduler's bookkeeping-only writes) are the guard triggers of 0041; the WHERE clauses here only avoid
// raising for the ordinary refusals.
//
// D48: a schedule is split. `schedules` is the METADATA (owner, cadence, tools snapshot, status, counters) and `schedule_contents` holds the name, the
// prompt and the language, owner-only. The admin functions here read `schedules` and NEVER join `schedule_contents`: the allowlist below is the whole of what
// an admin sees. The scheduler identity (app.scheduler) is set only by server/db/agentScheduler.ts, never here.
import { actorHash, recordAdminAction } from '../audit.ts'
import { withTx } from './pool.ts'
import type { DbClient } from './pool.ts'
import type { AgentSchedule } from '../agents/definition.ts'
import { nextOccurrence } from '../agents/schedule.ts'
import { needsUserIdentity } from '../scheduler/toolClass.ts'
import { scheduleJitterMs } from '../scheduler/jitter.ts'
import type { ClaimedScheduleRun, LiveSchedule } from '../scheduler/scheduleRun.ts'

export type ScheduleStatus = 'active' | 'paused' | 'disabled'
export type ScheduleRunStatus = 'queued' | 'running' | 'awaiting_user' | 'succeeded' | 'failed' | 'cancelled' | 'skipped'

/** A refusal the routes map to a status: invalid_cadence (400), admin_paused (403). */
export class ScheduleError extends Error {
  code: string
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.code = code
  }
}

export interface ScheduleMeta {
  id: string
  ownerEmail: string
  cadence: AgentSchedule
  frequency: string
  model: string | null
  tools: string[]
  needsUserIdentity: boolean
  status: ScheduleStatus
  pausedBy: 'owner' | 'admin' | null
  pausedReason: string | null
  pausedAt: string | null
  disabledReason: string | null
  nextRunAt: string | null
  lastRunAt: string | null
  lastRunStatus: string | null
  lastRunSessionId: string | null
  lastAccessedAt: string | null
  runCount: number
  totalCostUsd: number
  pricedRuns: number
  consecutiveFailures: number
  createdAt: string
  updatedAt: string
}
/** What only the owner reads. */
export interface ScheduleContent {
  name: string
  prompt: string
  language: 'pt' | 'en' | 'es' | null
}
export type OwnerSchedule = ScheduleMeta & ScheduleContent

export interface ScheduleInput extends ScheduleContent {
  cadence: AgentSchedule
  model: string | null
  tools: string[]
}

export interface ScheduleRunRow {
  id: string
  scheduleId: string
  trigger: 'schedule' | 'manual'
  slotAt: string
  status: ScheduleRunStatus
  runAs: 'user_obo' | 'user_offline' | null
  fallbackReason: string | null
  errorCode: string | null
  turnRunId: string | null
  sessionId: string | null
  costUsd: number | null
  unpriced: boolean
  toolNames: string[]
  openedAt: string | null
  startedAt: string | null
  finishedAt: string | null
}

/** The only columns an admin ever sees of a schedule (D48): metadata, never what the user asked for. Keep equal to the isolation and canary tests. */
export const ADMIN_SCHEDULE_FIELDS = Object.freeze(['id', 'ownerEmail', 'frequency', 'status', 'pausedBy', 'pausedAt', 'needsUserIdentity', 'nextRunAt', 'lastRunAt', 'lastRunStatus', 'runCount', 'totalCostUsd', 'pricedRuns', 'consecutiveFailures', 'createdAt'] as const)

export const SCHEDULE_SETTING_KEYS = Object.freeze({ enabled: 'schedules_enabled', maxRunCostUsd: 'schedules_max_run_cost_usd', maxPerUser: 'schedules_max_per_user' } as const)
export const SCHEDULE_SETTING_DEFAULTS = Object.freeze({ enabled: false, maxRunCostUsd: 0.5, maxPerUser: 10 } as const)
export const SCHEDULE_SETTING_RANGES = Object.freeze({ maxRunCostUsd: [0.05, 50], maxPerUser: [1, 50] } as const)

type Raw = Record<string, any> // any: a pg row
const iso = (v: unknown): string | null => (v == null ? null : v instanceof Date ? v.toISOString() : String(v))
const isId = (id: unknown): id is string => typeof id === 'string' && /^\d{1,18}$/.test(id)

function meta(r: Raw): ScheduleMeta {
  return {
    id: String(r.id),
    ownerEmail: r.owner_email,
    cadence: r.cadence,
    frequency: r.frequency,
    model: r.model ?? null,
    tools: r.tools ?? [],
    needsUserIdentity: !!r.needs_user_identity,
    status: r.status,
    pausedBy: r.paused_by ?? null,
    pausedReason: r.paused_reason ?? null,
    pausedAt: iso(r.paused_at),
    disabledReason: r.disabled_reason ?? null,
    nextRunAt: iso(r.next_run_at),
    lastRunAt: iso(r.last_run_at),
    lastRunStatus: r.last_run_status ?? null,
    lastRunSessionId: r.last_run_session_id == null ? null : String(r.last_run_session_id),
    lastAccessedAt: iso(r.last_accessed_at),
    runCount: Number(r.run_count),
    totalCostUsd: Number(r.total_cost_usd),
    pricedRuns: Number(r.priced_runs),
    consecutiveFailures: Number(r.consecutive_failures),
    createdAt: iso(r.created_at) as string,
    updatedAt: iso(r.updated_at) as string,
  }
}
const owned = (r: Raw): OwnerSchedule => ({ ...meta(r), name: r.name, prompt: r.prompt, language: r.language ?? null })

const OWNER_SELECT = `SELECT s.*, c.name, c.prompt, c.language FROM schedules s JOIN schedule_contents c ON c.schedule_id = s.id`

/** The next slot after `after`: the cadence's next occurrence plus this schedule's own jitter (0-90 s, stable). Throws ScheduleError('invalid_cadence'). */
export function nextSlot(cadence: AgentSchedule, scheduleId: string, after: Date): Date {
  try {
    return new Date(nextOccurrence(cadence, after).getTime() + scheduleJitterMs(scheduleId))
  } catch {
    throw new ScheduleError('invalid_cadence')
  }
}

/** A new, active schedule with its contents. The identity flag is computed here from the tools, never taken from the caller. */
export async function createSchedule(email: string, token: string | null, i: ScheduleInput, o: { now?: Date } = {}): Promise<OwnerSchedule> {
  const needs = needsUserIdentity(i.tools)
  return withTx(email, token, async (c: DbClient) => {
    const id = String((await c.query(`SELECT nextval(pg_get_serial_sequence('schedules', 'id')) AS id`)).rows[0].id)
    const next = nextSlot(i.cadence, id, o.now ?? new Date())
    await c.query(`INSERT INTO schedules (id, owner_email, cadence, model, tools, needs_user_identity, next_run_at) VALUES ($1::bigint, $2, $3::jsonb, $4, $5::text[], $6, $7::timestamptz)`, [
      id,
      email,
      JSON.stringify(i.cadence),
      i.model,
      i.tools,
      needs,
      next,
    ])
    await c.query(`INSERT INTO schedule_contents (schedule_id, owner_email, name, prompt, language) VALUES ($1::bigint, $2, $3, $4, $5)`, [id, email, i.name, i.prompt, i.language])
    return owned((await c.query(`${OWNER_SELECT} WHERE s.id = $1::bigint AND s.owner_email = $2`, [id, email])).rows[0])
  })
}

export async function getSchedule(email: string, token: string | null, id: string): Promise<OwnerSchedule | null> {
  if (!isId(id)) return null
  return withTx(email, token, async (c: DbClient) => {
    const r = await c.query(`${OWNER_SELECT} WHERE s.id = $1::bigint AND s.owner_email = $2`, [id, email])
    return r.rows[0] ? owned(r.rows[0]) : null
  })
}

export async function listSchedules(email: string, token: string | null): Promise<OwnerSchedule[]> {
  return withTx(email, token, async (c: DbClient) => (await c.query(`${OWNER_SELECT} WHERE s.owner_email = $1 ORDER BY s.created_at DESC, s.id DESC`, [email])).rows.map(owned))
}

/**
 * An edit: the contents and/or the cadence, model, tools. A new tool set recomputes the identity flag; a new cadence recomputes next_run_at. An edit of a
 * schedule an admin paused is allowed (the pause stays). null = not the caller's.
 */
export async function updateSchedule(
  email: string,
  token: string | null,
  id: string,
  patch: Partial<ScheduleInput>,
  o: { now?: Date } = {}
): Promise<OwnerSchedule | null> {
  if (!isId(id)) return null
  return withTx(email, token, async (c: DbClient) => {
    const cur = (await c.query(`SELECT * FROM schedules WHERE id = $1::bigint AND owner_email = $2 FOR UPDATE`, [id, email])).rows[0]
    if (!cur) return null
    const sets: string[] = []
    const vals: unknown[] = [id, email]
    const set = (col: string, v: unknown, cast = '') => {
      vals.push(v)
      sets.push(`${col} = $${vals.length}${cast}`)
    }
    if (patch.cadence !== undefined) {
      set('cadence', JSON.stringify(patch.cadence), '::jsonb')
      if (cur.status === 'active') set('next_run_at', nextSlot(patch.cadence, id, o.now ?? new Date()), '::timestamptz')
    }
    if (patch.model !== undefined) set('model', patch.model)
    if (patch.tools !== undefined) {
      set('tools', patch.tools, '::text[]')
      set('needs_user_identity', needsUserIdentity(patch.tools))
    }
    if (sets.length) await c.query(`UPDATE schedules SET ${sets.join(', ')}, updated_at = now() WHERE id = $1::bigint AND owner_email = $2`, vals)
    const content: string[] = []
    const cvals: unknown[] = [id, email]
    for (const [col, v] of [['name', patch.name], ['prompt', patch.prompt], ['language', patch.language]] as const) {
      if (v === undefined) continue
      cvals.push(v)
      content.push(`${col} = $${cvals.length}`)
    }
    if (content.length) await c.query(`UPDATE schedule_contents SET ${content.join(', ')} WHERE schedule_id = $1::bigint AND owner_email = $2`, cvals)
    return owned((await c.query(`${OWNER_SELECT} WHERE s.id = $1::bigint AND s.owner_email = $2`, [id, email])).rows[0])
  })
}

/** The owner pauses her own schedule. Idempotent; an admin pause stays an admin pause. null = not the caller's. */
export async function pauseSchedule(email: string, token: string | null, id: string): Promise<ScheduleMeta | null> {
  if (!isId(id)) return null
  return withTx(email, token, async (c: DbClient) => {
    const r = await c.query(
      `UPDATE schedules SET status = 'paused', paused_by = 'owner', paused_at = now(), updated_at = now()
        WHERE id = $1::bigint AND owner_email = $2 AND status = 'active' RETURNING *`,
      [id, email]
    )
    if (r.rows[0]) return meta(r.rows[0])
    const cur = await c.query(`SELECT * FROM schedules WHERE id = $1::bigint AND owner_email = $2`, [id, email])
    return cur.rows[0] ? meta(cur.rows[0]) : null
  })
}

/**
 * The owner resumes: a paused (by her) or disabled schedule becomes active with its next slot recomputed from now. An admin pause is refused with
 * ScheduleError('admin_paused') (the route answers 403). null = not the caller's.
 */
export async function resumeSchedule(email: string, token: string | null, id: string, o: { now?: Date } = {}): Promise<ScheduleMeta | null> {
  if (!isId(id)) return null
  return withTx(email, token, async (c: DbClient) => {
    const cur = (await c.query(`SELECT * FROM schedules WHERE id = $1::bigint AND owner_email = $2 FOR UPDATE`, [id, email])).rows[0]
    if (!cur) return null
    if (cur.status === 'paused' && cur.paused_by === 'admin') throw new ScheduleError('admin_paused')
    if (cur.status === 'active') return meta(cur)
    const next = nextSlot(cur.cadence, id, o.now ?? new Date())
    const r = await c.query(
      `UPDATE schedules SET status = 'active', paused_by = NULL, paused_reason = NULL, paused_at = NULL, disabled_reason = NULL, consecutive_failures = 0,
              next_run_at = $3::timestamptz, updated_at = now() WHERE id = $1::bigint AND owner_email = $2 RETURNING *`,
      [id, email, next]
    )
    return meta(r.rows[0])
  })
}

export async function deleteSchedule(email: string, token: string | null, id: string): Promise<boolean> {
  if (!isId(id)) return false
  return withTx(email, token, async (c: DbClient) => ((await c.query(`DELETE FROM schedules WHERE id = $1::bigint AND owner_email = $2`, [id, email])).rowCount ?? 0) > 0)
}

export async function listScheduleRuns(email: string, token: string | null, id: string, o: { limit?: number } = {}): Promise<ScheduleRunRow[]> {
  if (!isId(id)) return []
  const limit = Math.min(100, Math.max(1, Math.floor(o.limit ?? 20)))
  return withTx(email, token, async (c: DbClient) =>
    (
      await c.query(`SELECT * FROM schedule_runs WHERE schedule_id = $1::bigint AND owner_email = $2 ORDER BY id DESC LIMIT $3`, [id, email, limit])
    ).rows.map((r: Raw) => ({
      id: String(r.id),
      scheduleId: String(r.schedule_id),
      trigger: r.trigger,
      slotAt: iso(r.slot_at) as string,
      status: r.status,
      runAs: r.run_as ?? null,
      fallbackReason: r.fallback_reason ?? null,
      errorCode: r.error_code ?? null,
      turnRunId: r.turn_run_id ?? null,
      sessionId: r.session_id == null ? null : String(r.session_id),
      costUsd: r.cost_usd == null ? null : Number(r.cost_usd),
      unpriced: !!r.unpriced,
      toolNames: r.tool_names ?? [],
      openedAt: iso(r.opened_at),
      startedAt: iso(r.started_at),
      finishedAt: iso(r.finished_at),
    }))
  )
}

/**
 * The owner's catch-up (D61): her oldest `awaiting_user` run of this schedule becomes `running` as `user_obo`, in HER transaction (the guard of 0041 allows a run to
 * start only that way). Returns what executeScheduleRun needs, or null when there is nothing to start (not hers, not awaiting, already taken). The caller then
 * runs it with her own token; nothing here or there ever touches the app's service principal.
 */
export async function startAwaitingRun(email: string, token: string | null, runId: string, instanceId: string, leaseMs: number, o: { now?: Date } = {}): Promise<ClaimedScheduleRun | null> {
  if (!isId(runId)) return null
  return withTx(email, token, async (c: DbClient) => {
    const r = await c.query(
      `UPDATE schedule_runs r SET status = 'running', run_as = 'user_obo', lease_owner = $3, started_at = COALESCE($5::timestamptz, now()),
              lease_expires_at = COALESCE($5::timestamptz, now()) + make_interval(secs => $4::double precision / 1000)
        WHERE r.id = $1::bigint AND r.owner_email = $2 AND r.status = 'awaiting_user'
        RETURNING r.id::text AS run_id, r.schedule_id::text, r.trigger, r.slot_at`,
      [runId, email, instanceId, leaseMs, o.now instanceof Date ? o.now.toISOString() : null]
    )
    const x = r.rows[0]
    if (!x) return null
    const s = (await c.query(`SELECT cadence, tools, model, needs_user_identity FROM schedules WHERE id = $1::bigint AND owner_email = $2`, [x.schedule_id, email])).rows[0]
    if (!s) return null
    return { runId: x.run_id, scheduleId: x.schedule_id, ownerEmail: email, trigger: x.trigger, slotAt: iso(x.slot_at) as string, cadence: s.cadence, tools: s.tools ?? [], model: s.model ?? null, needsUserIdentity: !!s.needs_user_identity, instanceId, runAs: 'user_obo' }
  })
}

/** The schedule and its contents as the OWNER, for a run (the scheduler identity reads no contents). null = gone. */
export async function readScheduleForRun(email: string, token: string | null, id: string): Promise<LiveSchedule | null> {
  if (!isId(id)) return null
  return withTx(email, token, async (c: DbClient) => {
    const r = (await c.query(`${OWNER_SELECT} WHERE s.id = $1::bigint AND s.owner_email = $2`, [id, email])).rows[0]
    if (!r) return null
    return { status: r.status, needsUserIdentity: !!r.needs_user_identity, cadence: r.cadence, tools: r.tools ?? [], model: r.model ?? null, name: r.name, prompt: r.prompt, language: r.language ?? null }
  })
}

// ---- admin: list and pause only (D48) ----------------------------------------------

/** Every schedule's metadata, ADMIN_SCHEDULE_FIELDS only. The route decides who may call it (requireAdmin); the contents table is never touched. */
export async function listSchedulesForAdmin(adminEmail: string, token: string | null): Promise<Record<string, unknown>[]> {
  return withTx(
    adminEmail,
    token,
    async (c: DbClient) => {
      const r = await c.query(`SELECT * FROM schedules ORDER BY created_at DESC, id DESC LIMIT 500`)
      return r.rows.map((x: Raw) => {
        const m = meta(x) as unknown as Record<string, unknown>
        return Object.fromEntries(ADMIN_SCHEDULE_FIELDS.map((k) => [k, m[k]]))
      })
    },
    { admin: true }
  )
}

/** Pauses an active schedule as the admin, with ONE audit row of ids and the reason's LENGTH (never its text). 'not_active' / null = not found. */
export async function adminPauseSchedule(adminEmail: string, token: string | null, id: string, reason: string): Promise<ScheduleMeta | null | 'not_active'> {
  if (!isId(id)) return null
  const text = String(reason ?? '').slice(0, 500)
  return withTx(
    adminEmail,
    token,
    async (c: DbClient) => {
      const cur = (await c.query(`SELECT * FROM schedules WHERE id = $1::bigint FOR UPDATE`, [id])).rows[0]
      if (!cur) return null
      if (cur.status !== 'active') return 'not_active' as const
      const r = await c.query(
        `UPDATE schedules SET status = 'paused', paused_by = 'admin', paused_reason = $2, paused_at = now(), updated_at = now() WHERE id = $1::bigint RETURNING *`,
        [id, text]
      )
      await recordAdminAction(c, adminEmail, { action: 'schedule.pause', target: `schedule:${id}`, details: { scheduleId: id, actor: actorHash(adminEmail), reasonLength: text.length } })
      return meta(r.rows[0])
    },
    { admin: true }
  )
}

/** Resumes an ADMIN pause only (the owner's own pause is hers). 'not_admin_paused' / null = not found. */
export async function adminResumeSchedule(adminEmail: string, token: string | null, id: string, o: { now?: Date } = {}): Promise<ScheduleMeta | null | 'not_admin_paused'> {
  if (!isId(id)) return null
  return withTx(
    adminEmail,
    token,
    async (c: DbClient) => {
      const cur = (await c.query(`SELECT * FROM schedules WHERE id = $1::bigint FOR UPDATE`, [id])).rows[0]
      if (!cur) return null
      if (cur.status !== 'paused' || cur.paused_by !== 'admin') return 'not_admin_paused' as const
      const next = nextSlot(cur.cadence, id, o.now ?? new Date())
      const r = await c.query(
        `UPDATE schedules SET status = 'active', paused_by = NULL, paused_reason = NULL, paused_at = NULL, next_run_at = $2::timestamptz, updated_at = now() WHERE id = $1::bigint RETURNING *`,
        [id, next]
      )
      await recordAdminAction(c, adminEmail, { action: 'schedule.resume', target: `schedule:${id}`, details: { scheduleId: id, actor: actorHash(adminEmail) } })
      return meta(r.rows[0])
    },
    { admin: true }
  )
}

// ---- the envelope switches the scheduler reads --------------------------------------

function settingOr(v: unknown, field: keyof typeof SCHEDULE_SETTING_DEFAULTS): boolean | number {
  if (field === 'enabled') return v === true
  const [lo, hi] = SCHEDULE_SETTING_RANGES[field]
  return typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi && (field !== 'maxPerUser' || Number.isInteger(v)) ? v : SCHEDULE_SETTING_DEFAULTS[field]
}

/** The admin-written envelope; an absent or out-of-range value reads as its default (the feature is OFF by default). Any identity may read. */
export async function readScheduleSettings(email: string, token: string | null): Promise<{ enabled: boolean; maxRunCostUsd: number; maxPerUser: number }> {
  return withTx(email, token, async (c: DbClient) => {
    const r = await c.query(`SELECT key, value FROM app_settings WHERE key = ANY($1::text[])`, [Object.values(SCHEDULE_SETTING_KEYS)])
    const by = Object.fromEntries(r.rows.map((x: Raw) => [x.key, x.value]))
    return {
      enabled: settingOr(by[SCHEDULE_SETTING_KEYS.enabled], 'enabled') as boolean,
      maxRunCostUsd: settingOr(by[SCHEDULE_SETTING_KEYS.maxRunCostUsd], 'maxRunCostUsd') as number,
      maxPerUser: settingOr(by[SCHEDULE_SETTING_KEYS.maxPerUser], 'maxPerUser') as number,
    }
  })
}
