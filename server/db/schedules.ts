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
import { frequencyTooHigh } from '../scheduler/frequency.ts'
import { assertFrequencyAllowed, assertWithinEnvelope } from './schedulesAdmin.ts'
import { getGrantMeta } from './scheduleGrants.ts'
import { recordedRefsOfProposalTools } from '../../shared/schedulesOffline.ts'
import type { RunView, SchedulePatch, ScheduleView } from '../scheduler/scheduleService.ts'
export type { RunView, SchedulePatch, ScheduleView } from '../scheduler/scheduleService.ts'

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
  if (frequencyTooHigh(raw)) throw new ScheduleError('frequency_too_high')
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

/** The insert of a schedule and its content inside the caller's transaction (as the owner). Validates like createSchedule. */
async function insertSchedule(c: DbClient, ownerEmail: string, input: ScheduleInput): Promise<ScheduleRow> {
  const cadence = parseCadence(input.cadence)
  const name = String(input.name ?? '').trim()
  const prompt = String(input.prompt ?? '')
  if (name.length < 1 || name.length > 80) throw new ScheduleError('name_invalid')
  if (prompt.length < 1 || prompt.length > 4000) throw new ScheduleError('prompt_invalid')
  const active = (input.status ?? 'active') === 'active'
  const next = active ? nextSlot(cadence, new Date(), ownerEmail) : null
  const r = await c.query(
    `INSERT INTO schedules (owner_email, cadence, model, tools, status, disabled_reason, paused_at, next_run_at)
     VALUES ($1, $2::jsonb, $3, $4::text[], $5, $6, CASE WHEN $5 = 'active' THEN NULL ELSE now() END, $7::timestamptz)
     RETURNING ${COLS}`,
    [ownerEmail, JSON.stringify(cadence), input.model ?? null, input.tools ?? [], active ? 'active' : 'paused_system', active ? null : (input.disabledReason ?? 'not_activated'), next]
  )
  await c.query(`INSERT INTO schedule_contents (schedule_id, owner_email, name, prompt, language) VALUES ($1::bigint, $2, $3, $4, $5)`, [r.rows[0].id, ownerEmail, name, prompt, input.language ?? null])
  return row(r.rows[0])
}

/** Creates a schedule and its content in one transaction, as the owner. Tells this process's engine the new slot (no read). */
export async function createSchedule(ownerEmail: string, input: ScheduleInput): Promise<ScheduleRow> {
  const freq = parseCadence(input.cadence).freq
  const made = await withTx(ownerEmail, null, async (c: DbClient) => {
    // the admin's envelope: the hourly floor and the per-owner cap (ScheduleError 'frequency_below_floor' | 'schedules_limit'), counted under the owner's lock
    await assertWithinEnvelope(c, ownerEmail, freq)
    return insertSchedule(c, ownerEmail, input)
  })
  if (made.nextRunAt) notifySchedulesChanged({ nextDueAt: made.nextRunAt })
  return made
}

/** How long a staged proposal can still be accepted: the card is for the answer in front of the user, not for an old chat. */
export const PROPOSAL_TTL_MS = 24 * 3600_000

export type AcceptOutcome =
  | { kind: 'created'; schedule: ScheduleRow; needsActivation: boolean }
  | { kind: 'exists'; id: string; status: string; needsActivation: boolean }
  | { kind: 'not_found' }
  | { kind: 'expired' }
  | { kind: 'used' }
  /** the proposal itself or the envelope refuses it: schedule_too_frequent | schedule_limit | schedule_invalid | timezone_invalid */
  | { kind: 'refused'; code: string }

/**
 * The click on a proposal card, as ONE transaction under the owner's lock (design-schedules-jobs.md 14.3 T6):
 *   - the proposal is the SERVER's staged record, found by its id in the caller's OWN answers (chat_messages joined to her chat_sessions, so another
 *     user's id is not_found), at most PROPOSAL_TTL_MS old. The text, cadence and zone are read from it; nothing the client sent is used;
 *   - it is single use: the schedule's id is written into the staged block, and a second accept (a double click, two tabs, a retry) gets that schedule
 *     back (`exists`), or `used` when she has since deleted it. The lock makes two overlapping accepts one;
 *   - the block must have been staged FOR HER: the tool records the turn's user in `stagedBy`, and a copy of someone else's block (a snapshot-share fork,
 *     which keeps blocks) names the other user, so it is not_found like any foreign id;
 *   - the admin's envelope (T7's assertWithinEnvelope: the floor and her maximum, counted under the lock) and the bridge state decide the outcome and the
 *     status: active only with an active bridge, else paused_system (not_activated, or the broken bridge's code).
 */
export async function acceptScheduleProposal(
  ownerEmail: string,
  proposalId: string,
  now: Date = new Date(),
  identity: 'grant' | 'bridge' = 'bridge'
): Promise<AcceptOutcome> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(proposalId)) return { kind: 'not_found' }
  const id = proposalId.toLowerCase()
  const out = await withTx(ownerEmail, null, async (c: DbClient): Promise<AcceptOutcome> => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [schedulesLockName(ownerEmail)])
    const found = (
      await c.query(
        `SELECT m.id, m.created_at, m.blocks FROM chat_messages m JOIN chat_sessions s ON s.id = m.session_id
          WHERE s.user_email = $1 AND m.role = 'assistant' AND m.blocks @> $2::jsonb ORDER BY m.id DESC LIMIT 1`,
        [ownerEmail, JSON.stringify([{ type: 'schedule-proposal', proposalId: id }])]
      )
    ).rows[0]
    const block = (found?.blocks as Array<Record<string, any>> | undefined)?.find((b) => b?.type === 'schedule-proposal' && b.proposalId === id)
    if (!found || !block) return { kind: 'not_found' }
    // the newest block with this id decides: a read-only copy (a fork, even the owner's own) is never acceptable, and neither is the original behind it
    if (block.readOnly === true) return { kind: 'not_found' }
    if (String(block.stagedBy ?? '').toLowerCase() !== ownerEmail.toLowerCase()) return { kind: 'not_found' }
    if (now.getTime() - new Date(found.created_at).getTime() > PROPOSAL_TTL_MS) return { kind: 'expired' }
    if (typeof block.refusal === 'string') return { kind: 'refused', code: block.refusal }
    if (typeof block.acceptedScheduleId === 'string') {
      const have = (await c.query(`SELECT status FROM schedules WHERE id = $1::bigint AND owner_email = $2`, [block.acceptedScheduleId, ownerEmail])).rows[0]
      return have ? { kind: 'exists', id: block.acceptedScheduleId, status: have.status, needsActivation: have.status === 'paused_system' } : { kind: 'used' }
    }
    let cadence: AgentSchedule
    try {
      cadence = parseCadence(block.cadence)
    } catch (e) {
      // more than one fire an hour is the card's "too often" (the same copy as the admin floor)
      if (e instanceof ScheduleError && e.code === 'frequency_too_high') return { kind: 'refused', code: 'schedule_too_frequent' }
      return { kind: 'refused', code: e instanceof ScheduleError ? e.code : 'schedule_invalid' }
    }
    try {
      await assertWithinEnvelope(c, ownerEmail, cadence.freq)
    } catch (e) {
      if (e instanceof ScheduleError && e.code === 'frequency_below_floor') return { kind: 'refused', code: 'schedule_too_frequent' }
      if (e instanceof ScheduleError && e.code === 'schedules_limit') return { kind: 'refused', code: 'schedule_limit' }
      throw e
    }
    // under the offline grant (sched-g-t5) the status follows HER grant: active only with an active one, else paused for lack of it (the grant callback resumes it)
    let active: boolean
    let reason: string
    if (identity === 'grant') {
      active = (await getGrantMeta(c, ownerEmail))?.state === 'active'
      reason = 'not_authorized'
    } else {
      const bridge = (await c.query(`SELECT state, code FROM schedule_bridges WHERE owner_email = $1`, [ownerEmail])).rows[0]
      active = bridge?.state === 'active'
      reason = bridge?.state === 'broken' && bridge.code ? bridge.code : 'not_activated'
    }
    const language = block.language === 'pt' || block.language === 'en' || block.language === 'es' ? block.language : null
    const schedule = await insertSchedule(c, ownerEmail, {
      name: String(block.name ?? ''),
      prompt: String(block.prompt ?? ''),
      cadence,
      language,
      // what the card promised ("Usa busca na web."): the STAGED block's tools (server-written, never the request), in the vocabulary the run reads back
      tools: recordedRefsOfProposalTools(block.tools),
      status: active ? 'active' : 'paused_system',
      ...(active ? {} : { disabledReason: reason }),
    })
    // single use: the staged block remembers the schedule it became
    await c.query(
      `UPDATE chat_messages SET blocks = (SELECT jsonb_agg(CASE WHEN b ->> 'proposalId' = $2 THEN b || jsonb_build_object('acceptedScheduleId', $3::text) ELSE b END ORDER BY ord)
                                            FROM jsonb_array_elements(blocks) WITH ORDINALITY AS t(b, ord)) WHERE id = $1`,
      [found.id, id, schedule.id]
    )
    return { kind: 'created', schedule, needsActivation: !active }
  })
  if (out.kind === 'created' && out.schedule.nextRunAt) notifySchedulesChanged({ nextDueAt: out.schedule.nextRunAt })
  return out
}

/** The owner's schedules, newest first. */
export async function listSchedules(ownerEmail: string): Promise<ScheduleRow[]> {
  return withTx(ownerEmail, null, async (c: DbClient) => (await c.query(`SELECT ${COLS} FROM schedules WHERE owner_email = $1 ORDER BY id DESC`, [ownerEmail])).rows.map(row))
}

/** How many schedules the owner has (any status): the envelope's per-user maximum counts them all. One read, scoped to the owner. */
export async function countSchedules(ownerEmail: string): Promise<number> {
  return withTx(ownerEmail, null, async (c: DbClient) => Number((await c.query(`SELECT count(*)::int AS n FROM schedules WHERE owner_email = $1`, [ownerEmail])).rows[0].n))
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
 * back-filled. Resuming an already-active schedule changes nothing. False when it is not hers; throws ScheduleError('admin_paused') for an admin pause (the guard trigger enforces it as well).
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
    // already active: a duplicate Resume (a double click, a retry) is a no-op. It must not recompute the slot, which could move it past an occurrence.
    if (cur.status === 'active') return true
    const cad = parseCadence(cur.cadence)
    // an admin floor raised since the schedule was saved applies to a resume as to a create and an edit
    await assertFrequencyAllowed(c, cur.cadence, cad.freq)
    const next = nextSlot(cad, new Date(), ownerEmail)
    await c.query(`UPDATE schedules SET status = 'active', paused_at = NULL, paused_reason = NULL, disabled_reason = NULL, consecutive_failures = 0, next_run_at = $3::timestamptz, updated_at = now() WHERE id = $1::bigint AND owner_email = $2`, [id, ownerEmail, next])
    return next
  })
  if (at instanceof Date) notifySchedulesChanged({ nextDueAt: at })
  return at !== false
}

/**
 * The pauses a fresh offline grant undoes (sched-g-t3): the schedules the system paused because the owner had no usable authorization. The failure-threshold
 * pause, `owner_inactive` and `app_access_revoked` are NOT here: a new grant does not fix them.
 */
export const GRANT_RESUMABLE_REASONS: readonly string[] = ['not_authorized', 'grant_expired', 'grant_revoked', 'grant_undecryptable', 'grant_scope_invalid', 'grant_identity_mismatch']

/**
 * A grant was just stored: resumes the owner's schedules the lack of one paused, as the owner, and ONLY while an active grant row exists: the check is part of the
 * same statement that selects them, after the per-owner lock is taken. A DELETE (revoke, then `pauseSchedulesNotAuthorized` under the same lock) that lands before this
 * runs leaves no grant, so nothing resumes; one that lands after pauses what this resumed. Either way a schedule is never active without a grant. Each slot is computed from NOW (an occurrence that passed while
 * paused is not back-filled, and no run row is created for it). A schedule the admin's frequency floor has since made too frequent stays paused. Returns how many
 * resumed. Never touches `paused_user`, `paused_admin` or another owner's rows.
 */
export async function resumeSchedulesAfterGrant(ownerEmail: string): Promise<number> {
  const slots = await withTx(ownerEmail, null, async (c: DbClient) => {
    await lockOwner(c, ownerEmail)
    const rows = (await c.query(`SELECT s.id::text AS id, s.cadence FROM schedules s
         WHERE s.owner_email = $1 AND s.status = 'paused_system' AND s.disabled_reason = ANY($2::text[])
           AND EXISTS (SELECT 1 FROM schedule_grants g WHERE g.owner_email = s.owner_email AND g.state = 'active')
         ORDER BY s.id FOR UPDATE OF s`, [ownerEmail, GRANT_RESUMABLE_REASONS])).rows
    const at: Date[] = []
    for (const r of rows) {
      let next: Date
      try {
        const cad = parseCadence(r.cadence)
        await assertFrequencyAllowed(c, r.cadence, cad.freq)
        next = nextSlot(cad, new Date(), ownerEmail)
      } catch (e) {
        if (e instanceof ScheduleError) continue // a cadence the floor or the engine no longer accepts stays paused
        throw e
      }
      await c.query(
        `UPDATE schedules SET status = 'active', paused_at = NULL, paused_reason = NULL, disabled_reason = NULL, consecutive_failures = 0, next_run_at = $3::timestamptz, updated_at = now() WHERE id = $1::bigint AND owner_email = $2`,
        [r.id, ownerEmail, next]
      )
      at.push(next)
    }
    return at
  })
  if (slots.length) notifySchedulesChanged({ nextDueAt: slots.reduce((a: Date, b: Date) => (a < b ? a : b)) })
  return slots.length
}

/** "Desativar": the grant is gone, so the owner's active schedules wait for a new one (`paused_system` / `not_authorized`, no slot). Returns how many paused. */
export async function pauseSchedulesNotAuthorized(ownerEmail: string): Promise<number> {
  return withTx(ownerEmail, null, async (c: DbClient) => {
    await lockOwner(c, ownerEmail)
    const r = await c.query(
      `UPDATE schedules SET status = 'paused_system', disabled_reason = 'not_authorized', paused_at = now(), next_run_at = NULL, updated_at = now() WHERE owner_email = $1 AND status = 'active'`,
      [ownerEmail]
    )
    return r.rowCount ?? 0
  })
}

// ---- "Meus agendamentos" (sched-t5): the owner's page ------------------------------------------------------------------------------------------------
// Everything below runs as the owner: RLS says owner_email = the caller and every statement names the owner as well. Another user's id is "not found".

const iso = (d: unknown): string | null => (d instanceof Date ? d.toISOString() : d ? new Date(d as string).toISOString() : null)
const VIEW_SQL = `SELECT s.id::text AS id, s.cadence, s.status, s.disabled_reason, s.next_run_at, s.last_run_at, s.last_run_status, s.run_count, k.name, k.prompt, k.language,
       lr.status AS last_status, lr.error_code AS last_error_code, lr.session_id::text AS last_session_id,
       (SELECT count(*)::int FROM schedule_runs r JOIN chat_sessions c ON c.id = r.session_id AND c.user_email = r.owner_email WHERE r.schedule_id = s.id AND r.owner_email = s.owner_email AND r.opened_at IS NULL) AS unread
  FROM schedules s JOIN schedule_contents k ON k.schedule_id = s.id AND k.owner_email = s.owner_email
  LEFT JOIN LATERAL (SELECT r.status, r.error_code, c.id AS session_id FROM schedule_runs r
                      LEFT JOIN chat_sessions c ON c.id = r.session_id AND c.user_email = r.owner_email
                      WHERE r.schedule_id = s.id AND r.owner_email = s.owner_email AND r.status IN ('succeeded', 'failed', 'skipped')
                      ORDER BY r.slot_at DESC LIMIT 1) lr ON true`
const toView = (r: Raw): ScheduleView => ({
  id: r.id, name: r.name, prompt: r.prompt, language: r.language, cadence: r.cadence, status: r.status, disabledReason: r.disabled_reason, nextRunAt: iso(r.next_run_at),
  lastRunAt: iso(r.last_run_at), lastRunStatus: r.last_run_status, lastRunErrorCode: r.last_status === 'failed' ? (r.last_error_code ?? null) : null, lastRunSessionId: r.last_session_id ?? null, runCount: r.run_count, unread: r.unread,
})

/** The owner's schedules with their text and unread count, newest first. */
export async function listScheduleViews(ownerEmail: string): Promise<ScheduleView[]> {
  return withTx(ownerEmail, null, async (c: DbClient) => (await c.query(`${VIEW_SQL} WHERE s.owner_email = $1 ORDER BY s.id DESC`, [ownerEmail])).rows.map(toView))
}


/** The per-owner lock (transaction level): the per-owner limit's count and the write that changes it are one step per owner, on every path (create, edit, resume, run now). */
async function lockOwner(c: DbClient, ownerEmail: string): Promise<void> {
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [schedulesLockName(ownerEmail)])
}

/**
 * Edits the owner's schedule: name, prompt and cadence (hourly is the floor: parseCadence has no sub-hour preset). A new cadence moves the slot of an active
 * schedule (from now, jittered per owner) and leaves a paused one unscheduled. null when it is not hers; ScheduleError: admin_paused, frequency_too_high (more than one fire an hour),
 * frequency_below_floor (under the admin's floor), schedule_invalid, timezone_invalid, name_invalid, prompt_invalid.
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
      await assertFrequencyAllowed(c, patch.cadence, cadence.freq)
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
      // a chat id leaves only when the chat is the owner's: the run's own column is a bare foreign key, not an ownership proof
      `SELECT r.id::text, r.slot_at, r.trigger, r.status, r.error_code, c.id::text AS session_id, r.finished_at, (c.id IS NOT NULL AND r.opened_at IS NULL) AS unread
         FROM schedule_runs r LEFT JOIN chat_sessions c ON c.id = r.session_id AND c.user_email = r.owner_email
        WHERE r.schedule_id = $1::bigint AND r.owner_email = $2 ORDER BY r.slot_at DESC, r.id LIMIT 30`,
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
    (await c.query(`SELECT DISTINCT c.id::text AS id FROM schedule_runs r JOIN chat_sessions c ON c.id = r.session_id AND c.user_email = r.owner_email WHERE r.owner_email = $1 AND r.opened_at IS NULL ORDER BY 1 LIMIT 200`, [ownerEmail])).rows.map((x: Raw) => x.id)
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
