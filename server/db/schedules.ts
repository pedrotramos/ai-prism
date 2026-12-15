// Scheduled tasks, the owner's side and the pure helpers (sched-t1, design-schedules-jobs.md §5.3, §14.1). The claim, the finish and the boot read run under
// the scheduler identity and live in server/db/agentScheduler.ts (the only place that sets it). Everything here runs as the signed-in owner and every query
// is scoped by `owner_email` as well as by RLS (migration 0054).
//
// The text the user typed (name, prompt, language) is in schedule_contents, owner-only; `schedules` carries only metadata an admin may read.
import crypto from 'node:crypto'
import { withTx } from './pool.ts'
import type { DbClient } from './pool.ts'
import { nextOccurrence } from '../agents/schedule.ts'
import type { AgentSchedule } from '../agents/definition.ts'
import { isValidTimeZone } from '../agents/definition.ts'
import { notifySchedulesChanged } from '../scheduler/scheduleEvents.ts'
import { schedulesLockName } from '../lockKeys.ts'

/** Per-owner jitter window: an owner's schedules on one cron minute share one instant, different owners spread over this (design §14.1). */
export const JITTER_WINDOW_MS = 90_000
/** The most runs one bridge run-now carries (the fire request's OBO token lives 1 h; about 6 sequential turns at TURN_MAX_MS). */
export const MAX_RUNS_PER_DISPATCH = 5

export class ScheduleError extends Error {
  code: string
  constructor(code: string, message = code) {
    super(message)
    this.code = code
  }
}

/** hash(owner) mod 90 s, whole seconds. Case-insensitive: the proxy header and a stored row may differ in case. */
export function ownerJitterMs(ownerEmail: string): number {
  const h = crypto.createHash('sha256').update(ownerEmail.trim().toLowerCase()).digest()
  return (h.readUInt32BE(0) % (JITTER_WINDOW_MS / 1000)) * 1000
}

/** The first slot instant strictly after `after`: the cadence's next cron occurrence plus the owner's jitter. */
export function nextSlot(cadence: AgentSchedule, after: Date, ownerEmail: string): Date {
  const j = ownerJitterMs(ownerEmail)
  return new Date(nextOccurrence(cadence, new Date(after.getTime() - j)).getTime() + j)
}

/**
 * Groups runs into dispatches: one per (owner, slot instant), at most `cap` runs each, in a stable order (owner, instant, input order).
 * Pure: the claim uses it, and the tests pin it.
 */
export function groupRuns<T>(runs: readonly T[], ownerOf: (r: T) => string, slotOf: (r: T) => number, cap: number = MAX_RUNS_PER_DISPATCH): { owner: string; slot: number; runs: T[] }[] {
  const by = new Map<string, { owner: string; slot: number; runs: T[] }>()
  for (const r of runs) {
    const key = `${ownerOf(r)}\u0000${slotOf(r)}`
    const g = by.get(key) ?? { owner: ownerOf(r), slot: slotOf(r), runs: [] }
    g.runs.push(r)
    by.set(key, g)
  }
  const out: { owner: string; slot: number; runs: T[] }[] = []
  for (const g of [...by.values()].sort((a, b) => (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : a.slot - b.slot))) {
    for (let i = 0; i < g.runs.length; i += cap) out.push({ owner: g.owner, slot: g.slot, runs: g.runs.slice(i, i + cap) })
  }
  return out
}

const FREQS = new Set(['hourly', 'daily', 'weekdays', 'weekly', 'monthly'])
const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi

/** A cadence that the engine can compute, or a ScheduleError('schedule_invalid' | 'timezone_invalid'). Hourly is the floor: no sub-hour presets exist. */
export function parseCadence(raw: unknown): AgentSchedule {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ScheduleError('schedule_invalid')
  const r = raw as Record<string, unknown>
  if (typeof r.freq !== 'string' || !FREQS.has(r.freq) || !isInt(r.minute, 0, 59)) throw new ScheduleError('schedule_invalid')
  if (!isValidTimeZone(r.tz)) throw new ScheduleError('timezone_invalid')
  const out: AgentSchedule = { freq: r.freq as AgentSchedule['freq'], minute: r.minute, tz: r.tz as string }
  if (r.freq !== 'hourly') {
    if (!isInt(r.hour, 0, 23)) throw new ScheduleError('schedule_invalid')
    out.hour = r.hour
  }
  if (r.freq === 'weekly') {
    if (!isInt(r.weekday, 0, 6)) throw new ScheduleError('schedule_invalid')
    out.weekday = r.weekday
  }
  if (r.freq === 'monthly') {
    if (!isInt(r.monthday, 1, 28)) throw new ScheduleError('schedule_invalid')
    out.monthday = r.monthday
  }
  return out
}

export interface ScheduleInput {
  name: string
  prompt: string
  cadence: AgentSchedule
  language?: 'pt' | 'en' | 'es' | null
  model?: string | null
  tools?: string[]
  /** `paused_system` + a code is how a schedule is saved while the owner has no bridge yet (T6); default active */
  status?: 'active' | 'paused_system'
  disabledReason?: string
}
export interface ScheduleRow {
  id: string
  ownerEmail: string
  frequency: string
  status: string
  disabledReason: string | null
  pausedReason: string | null
  nextRunAt: Date | null
  lastRunAt: Date | null
  lastRunStatus: string | null
  runCount: number
  consecutiveFailures: number
  createdAt: Date
}

type Raw = Record<string, any> // any: a pg row
const isId = (id: unknown): id is string => typeof id === 'string' && /^\d{1,18}$/.test(id)
const COLS = `id::text, owner_email, frequency, status, disabled_reason, paused_reason, next_run_at, last_run_at, last_run_status, run_count, consecutive_failures, created_at`
const row = (r: Raw): ScheduleRow => ({
  id: r.id, ownerEmail: r.owner_email, frequency: r.frequency, status: r.status, disabledReason: r.disabled_reason, pausedReason: r.paused_reason,
  nextRunAt: r.next_run_at, lastRunAt: r.last_run_at, lastRunStatus: r.last_run_status, runCount: r.run_count, consecutiveFailures: r.consecutive_failures, createdAt: r.created_at,
})

/** Creates a schedule and its content in one transaction, as the owner. Tells this process's engine the new slot (no read). */
export async function createSchedule(ownerEmail: string, input: ScheduleInput): Promise<ScheduleRow> {
  const cadence = parseCadence(input.cadence)
  const name = String(input.name ?? '').trim()
  const prompt = String(input.prompt ?? '')
  if (name.length < 1 || name.length > 80) throw new ScheduleError('name_invalid')
  if (prompt.length < 1 || prompt.length > 4000) throw new ScheduleError('prompt_invalid')
  const active = (input.status ?? 'active') === 'active'
  const next = active ? nextSlot(cadence, new Date(), ownerEmail) : null
  const made = await withTx(ownerEmail, null, async (c: DbClient) => {
    await lockOwner(c, ownerEmail)
    // (the envelope's max-per-user and any cap on a new schedule are checked by the creating route, T6/T7, under this same lock)
    const r = await c.query(
      `INSERT INTO schedules (owner_email, cadence, model, tools, status, disabled_reason, paused_at, next_run_at)
       VALUES ($1, $2::jsonb, $3, $4::text[], $5, $6, CASE WHEN $5 = 'active' THEN NULL ELSE now() END, $7::timestamptz)
       RETURNING ${COLS}`,
      [ownerEmail, JSON.stringify(cadence), input.model ?? null, input.tools ?? [], active ? 'active' : 'paused_system', active ? null : (input.disabledReason ?? 'not_activated'), next]
    )
    await c.query(`INSERT INTO schedule_contents (schedule_id, owner_email, name, prompt, language) VALUES ($1::bigint, $2, $3, $4, $5)`, [r.rows[0].id, ownerEmail, name, prompt, input.language ?? null])
    return row(r.rows[0])
  })
  if (made.nextRunAt) notifySchedulesChanged({ nextDueAt: made.nextRunAt })
  return made
}

/** The owner's schedules, newest first. */
export async function listSchedules(ownerEmail: string): Promise<ScheduleRow[]> {
  return withTx(ownerEmail, null, async (c: DbClient) => (await c.query(`SELECT ${COLS} FROM schedules WHERE owner_email = $1 ORDER BY id DESC`, [ownerEmail])).rows.map(row))
}

/** The text of the owner's schedule, or null (not hers, or none). */
export async function getScheduleContent(ownerEmail: string, id: string): Promise<{ name: string; prompt: string; language: string | null } | null> {
  if (!isId(id)) return null
  return withTx(ownerEmail, null, async (c: DbClient) => {
    const r = await c.query(`SELECT name, prompt, language FROM schedule_contents WHERE schedule_id = $1::bigint AND owner_email = $2`, [id, ownerEmail])
    return r.rows[0] ? { name: r.rows[0].name, prompt: r.rows[0].prompt, language: r.rows[0].language } : null
  })
}

/**
 * Pauses (`paused_user`) or resumes the owner's schedule. A resume recomputes the slot from now: an occurrence that passed while paused is not
 * back-filled. False when it is not hers; throws ScheduleError('admin_paused') for an admin pause (the guard trigger enforces it as well).
 */
export async function setSchedulePaused(ownerEmail: string, id: string, paused: boolean): Promise<boolean> {
  if (!isId(id)) return false
  const at = await withTx(ownerEmail, null, async (c: DbClient) => {
    await lockOwner(c, ownerEmail)
    const cur = (await c.query(`SELECT status, cadence FROM schedules WHERE id = $1::bigint AND owner_email = $2 FOR UPDATE`, [id, ownerEmail])).rows[0]
    if (!cur) return false
    if (cur.status === 'paused_admin') throw new ScheduleError('admin_paused')
    if (paused) {
      await c.query(`UPDATE schedules SET status = 'paused_user', paused_at = coalesce(paused_at, now()), next_run_at = NULL, updated_at = now() WHERE id = $1::bigint AND owner_email = $2`, [id, ownerEmail])
      return true
    }
    const cad = parseCadence(cur.cadence)
    if ((await firesOfOthers(c, ownerEmail, id)) + fireCountPerDay(cad) > MAX_FIRES_PER_DAY) throw new ScheduleError('cadence_cap')
    const next = nextSlot(cad, new Date(), ownerEmail)
    await c.query(`UPDATE schedules SET status = 'active', paused_at = NULL, paused_reason = NULL, disabled_reason = NULL, consecutive_failures = 0, next_run_at = $3::timestamptz, updated_at = now() WHERE id = $1::bigint AND owner_email = $2`, [id, ownerEmail, next])
    return next
  })
  if (at instanceof Date) notifySchedulesChanged({ nextDueAt: at })
  return at !== false
}

// ---- "Meus agendamentos" (sched-t5): the owner's page ------------------------------------------------------------------------------------------------
// Everything below runs as the owner: RLS says owner_email = the caller and every statement names the owner as well. Another user's id is "not found".

/** The most bridge fires one user's schedules may make in 24 h (the bridge refuses past it, design 5.2); an edit or a resume that would pass it is refused. */
export const MAX_FIRES_PER_DAY = 48

/** Fires a cadence makes in 24 h, counted up (a weekly or monthly one counts 1), so the cap is never under-estimated. */
export function fireCountPerDay(c: AgentSchedule): number {
  return c.freq === 'hourly' ? 24 : 1
}

export interface ScheduleView {
  id: string
  name: string
  prompt: string
  language: string | null
  cadence: AgentSchedule
  status: string
  disabledReason: string | null
  nextRunAt: string | null
  lastRunAt: string | null
  lastRunStatus: string | null
  runCount: number
  /** runs whose chat the owner has not opened */
  unread: number
}
export interface RunView {
  id: string
  slotAt: string
  trigger: string
  status: string
  errorCode: string | null
  sessionId: string | null
  finishedAt: string | null
  unread: boolean
}
const iso = (d: unknown): string | null => (d instanceof Date ? d.toISOString() : d ? new Date(d as string).toISOString() : null)
const VIEW_SQL = `SELECT s.id::text AS id, s.cadence, s.status, s.disabled_reason, s.next_run_at, s.last_run_at, s.last_run_status, s.run_count, k.name, k.prompt, k.language,
       (SELECT count(*)::int FROM schedule_runs r WHERE r.schedule_id = s.id AND r.owner_email = s.owner_email AND r.session_id IS NOT NULL AND r.opened_at IS NULL) AS unread
  FROM schedules s JOIN schedule_contents k ON k.schedule_id = s.id AND k.owner_email = s.owner_email`
const toView = (r: Raw): ScheduleView => ({
  id: r.id, name: r.name, prompt: r.prompt, language: r.language, cadence: r.cadence, status: r.status, disabledReason: r.disabled_reason, nextRunAt: iso(r.next_run_at),
  lastRunAt: iso(r.last_run_at), lastRunStatus: r.last_run_status, runCount: r.run_count, unread: r.unread,
})

/** The owner's schedules with their text and unread count, newest first. */
export async function listScheduleViews(ownerEmail: string): Promise<ScheduleView[]> {
  return withTx(ownerEmail, null, async (c: DbClient) => (await c.query(`${VIEW_SQL} WHERE s.owner_email = $1 ORDER BY s.id DESC`, [ownerEmail])).rows.map(toView))
}

export interface SchedulePatch {
  name?: string
  prompt?: string
  cadence?: unknown
}

/** The per-owner lock (transaction level): the 48-fires-a-day count and the write that changes it are one step per owner, on every path (create, edit, resume, run now). */
async function lockOwner(c: DbClient, ownerEmail: string): Promise<void> {
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [schedulesLockName(ownerEmail)])
}

async function firesOfOthers(c: DbClient, ownerEmail: string, exceptId: string): Promise<number> {
  const r = await c.query(`SELECT cadence ->> 'freq' AS freq FROM schedules WHERE owner_email = $1 AND status = 'active' AND id <> $2::bigint`, [ownerEmail, exceptId])
  return r.rows.reduce((n: number, x: Raw) => n + (x.freq === 'hourly' ? 24 : 1), 0)
}

/**
 * Edits the owner's schedule: name, prompt and cadence (hourly is the floor: parseCadence has no sub-hour preset). A new cadence moves the slot of an active
 * schedule (from now, jittered per owner) and leaves a paused one unscheduled. null when it is not hers; ScheduleError: admin_paused, cadence_cap (the owner's
 * active schedules would pass 48 fires a day), schedule_invalid, timezone_invalid, name_invalid, prompt_invalid.
 */
export async function updateSchedule(ownerEmail: string, id: string, patch: SchedulePatch): Promise<ScheduleView | null> {
  if (!isId(id)) return null
  const has = (k: keyof SchedulePatch) => patch[k] !== undefined
  if (!has('name') && !has('prompt') && !has('cadence')) throw new ScheduleError('schedule_invalid')
  const cadence = has('cadence') ? parseCadence(patch.cadence) : null
  const name = has('name') ? String(patch.name).trim() : null
  const prompt = has('prompt') ? String(patch.prompt) : null
  if (name !== null && (name.length < 1 || name.length > 80)) throw new ScheduleError('name_invalid')
  if (prompt !== null && (prompt.length < 1 || prompt.length > 4000)) throw new ScheduleError('prompt_invalid')
  const out = await withTx(ownerEmail, null, async (c: DbClient) => {
    await lockOwner(c, ownerEmail)
    const cur = (await c.query(`SELECT status FROM schedules WHERE id = $1::bigint AND owner_email = $2 FOR UPDATE`, [id, ownerEmail])).rows[0]
    if (!cur) return null
    if (cur.status === 'paused_admin') throw new ScheduleError('admin_paused')
    let next: Date | null | undefined
    if (cadence) {
      if (cur.status === 'active' && (await firesOfOthers(c, ownerEmail, id)) + fireCountPerDay(cadence) > MAX_FIRES_PER_DAY) throw new ScheduleError('cadence_cap')
      next = cur.status === 'active' ? nextSlot(cadence, new Date(), ownerEmail) : null
      await c.query(`UPDATE schedules SET cadence = $3::jsonb, next_run_at = $4::timestamptz, updated_at = now() WHERE id = $1::bigint AND owner_email = $2`, [id, ownerEmail, JSON.stringify(cadence), next])
    }
    if (name !== null || prompt !== null) {
      await c.query(`UPDATE schedule_contents SET name = coalesce($3, name), prompt = coalesce($4, prompt) WHERE schedule_id = $1::bigint AND owner_email = $2`, [id, ownerEmail, name, prompt])
      if (!cadence) await c.query(`UPDATE schedules SET updated_at = now() WHERE id = $1::bigint AND owner_email = $2`, [id, ownerEmail])
    }
    return { view: toView((await c.query(`${VIEW_SQL} WHERE s.id = $1::bigint AND s.owner_email = $2`, [id, ownerEmail])).rows[0]), next }
  })
  if (!out) return null
  if (out.next) notifySchedulesChanged({ nextDueAt: out.next })
  return out.view
}

/** The owner's runs of one schedule, newest first (the last 30), or null when the schedule is not hers. */
export async function listScheduleRuns(ownerEmail: string, id: string): Promise<RunView[] | null> {
  if (!isId(id)) return null
  return withTx(ownerEmail, null, async (c: DbClient) => {
    if (!(await c.query(`SELECT 1 FROM schedules WHERE id = $1::bigint AND owner_email = $2`, [id, ownerEmail])).rows[0]) return null
    const r = await c.query(
      `SELECT id::text, slot_at, trigger, status, error_code, session_id::text AS session_id, finished_at, (session_id IS NOT NULL AND opened_at IS NULL) AS unread
         FROM schedule_runs WHERE schedule_id = $1::bigint AND owner_email = $2 ORDER BY slot_at DESC, id LIMIT 30`,
      [id, ownerEmail]
    )
    return r.rows.map((x: Raw): RunView => ({ id: x.id, slotAt: iso(x.slot_at)!, trigger: x.trigger, status: x.status, errorCode: x.error_code, sessionId: x.session_id, finishedAt: iso(x.finished_at), unread: x.unread }))
  })
}

/** The owner opened the chat of a run: its unread dot clears. Returns how many runs changed (0: not hers, none, or already opened). */
export async function markRunOpened(ownerEmail: string, sessionId: string): Promise<number> {
  if (!isId(sessionId)) return 0
  return withTx(ownerEmail, null, async (c: DbClient) => (await c.query(`UPDATE schedule_runs SET opened_at = now() WHERE owner_email = $1 AND session_id = $2::bigint AND opened_at IS NULL`, [ownerEmail, sessionId])).rowCount ?? 0)
}

/** The chats of the owner's runs that she has not opened (the sidebar's dots). */
export async function unreadRunSessions(ownerEmail: string): Promise<string[]> {
  return withTx(ownerEmail, null, async (c: DbClient) =>
    (await c.query(`SELECT DISTINCT session_id::text AS id FROM schedule_runs WHERE owner_email = $1 AND session_id IS NOT NULL AND opened_at IS NULL ORDER BY 1 LIMIT 200`, [ownerEmail])).rows.map((x: Raw) => x.id)
  )
}

/** Deletes the owner's schedule (its content and runs go with it). False when it is not hers. */
export async function deleteSchedule(ownerEmail: string, id: string): Promise<boolean> {
  if (!isId(id)) return false
  return withTx(ownerEmail, null, async (c: DbClient) => {
    const gone = ((await c.query(`DELETE FROM schedules WHERE id = $1::bigint AND owner_email = $2`, [id, ownerEmail])).rowCount ?? 0) > 0
    // the runs went with the schedule (cascade) but their dispatch did not: one with no live run left must never reach Jobs or a fire
    if (gone) {
      await c.query(
        `UPDATE schedule_dispatches d SET status = 'expired'
          WHERE d.owner_email = $1 AND d.status IN ('claimed', 'dispatched')
            AND NOT EXISTS (SELECT 1 FROM schedule_runs r WHERE r.dispatch_id = d.id AND r.status IN ('claimed', 'dispatched', 'running'))`,
        [ownerEmail]
      )
    }
    return gone
  })
}

export interface BridgeRow {
  jobId: number
  scriptVersion: number
  state: 'pending' | 'active' | 'broken'
  code: string | null
  verifiedAt: Date | null
}
/** The owner's registered bridge job, or null. (The registration route and the verification are sched-t2.) */
export async function getBridge(ownerEmail: string): Promise<BridgeRow | null> {
  return withTx(ownerEmail, null, async (c: DbClient) => {
    const r = (await c.query(`SELECT job_id, script_version, state, code, verified_at FROM schedule_bridges WHERE owner_email = $1`, [ownerEmail])).rows[0]
    return r ? { jobId: Number(r.job_id), scriptVersion: r.script_version, state: r.state, code: r.code, verifiedAt: r.verified_at } : null
  })
}
/** Records (or replaces) the owner's bridge as pending: the app has not verified it yet. */
export async function upsertBridge(ownerEmail: string, b: { jobId: number; scriptVersion: number }): Promise<void> {
  if (!Number.isSafeInteger(b.jobId) || b.jobId <= 0 || !isInt(b.scriptVersion, 1, 10_000)) throw new ScheduleError('bridge_invalid')
  await withTx(ownerEmail, null, async (c: DbClient) => {
    await c.query(
      `INSERT INTO schedule_bridges (owner_email, job_id, script_version, state, code, verified_at) VALUES ($1, $2::bigint, $3, 'pending', NULL, NULL)
       ON CONFLICT (owner_email) DO UPDATE SET job_id = EXCLUDED.job_id, script_version = EXCLUDED.script_version, state = 'pending', code = NULL, verified_at = NULL, registered_at = now()`,
      [ownerEmail, b.jobId, b.scriptVersion]
    )
  })
}
/** Removes the owner's bridge record (the user deletes the job herself: the app cannot). */
export async function deleteBridge(ownerEmail: string): Promise<boolean> {
  return withTx(ownerEmail, null, async (c: DbClient) => ((await c.query(`DELETE FROM schedule_bridges WHERE owner_email = $1`, [ownerEmail])).rowCount ?? 0) > 0)
}
