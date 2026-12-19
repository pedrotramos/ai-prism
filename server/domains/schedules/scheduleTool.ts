// `propose_schedule` (sched-t6; design-schedules-jobs.md 5.1, 14.3 T6; design-runner.md 4.2): the model proposes a recurring task and the user decides.
//
// The tool WRITES NOTHING. It validates the proposal, reads the owner's schedule count once (for the envelope's per-user maximum) and STAGES a
// `schedule-proposal` block for the answer commit, exactly like the artifact tools (server/domains/artifacts/artifactPersist.ts): the block is persisted with the message and
// rendered as a card whose "Schedule" button is the only write (POST /api/schedules/proposals/accept, server/domains/schedules/routes/scheduleProposals.ts).
//
// A proposal the envelope refuses (a cadence below the floor, the owner at her maximum, an invalid zone or time) is still staged, with a `refusal` code, so the
// refusal is visible ON the card and the model has no cadence to argue with. The block is trusted only when the server staged it (blocks.ts reads the stage's
// record): one the model typed in its text is dropped.
//
// The envelope is T7's (server/db/schedulesAdmin.ts): the tool reads the admin's floor and per-user maximum to refuse on the card, and the accept transaction
// asks the same envelope again under the owner's lock (acceptScheduleProposal), so the card is a courtesy and the server is the rule.
//
// Provenance: the block records `stagedBy`, the turn's user. Accept requires it to be the caller, so a block copied into another user's chat (a snapshot-share fork)
// is not acceptable there.
import crypto from 'node:crypto'
import { PROPOSAL_TOOL_IDS } from '../../../shared/schedulesOffline.ts'
import { describeSchedule } from '../agents/agents/schedule.ts'
import type { AgentSchedule } from '../agents/agents/definition.ts'
import { ScheduleError, countSchedules, nextSlot, parseCadence } from '../../db/schedules.ts'
import { frequencyBelowFloor, readScheduleEnvelope } from '../../db/schedulesAdmin.ts'
import type { ScheduleEnvelope } from '../../db/schedulesAdmin.ts'

import { SCHEDULE_TOOL_NAME } from './scheduleToolName.ts'
export { SCHEDULE_TOOL_NAME } from './scheduleToolName.ts'
export const SCHEDULE_TOOL_KIND = 'schedule'
export const MAX_NAME = 80
export const MAX_PROMPT = 4000

type Freq = AgentSchedule['freq']
const FREQS: Freq[] = ['hourly', 'daily', 'weekdays', 'weekly', 'monthly']

export type ProposalRefusal = 'schedule_too_frequent' | 'schedule_limit' | 'schedule_invalid' | 'timezone_invalid'
export const PROPOSAL_REFUSALS: readonly ProposalRefusal[] = ['schedule_too_frequent', 'schedule_limit', 'schedule_invalid', 'timezone_invalid']

/** What the tool needs of the admin's envelope. */
export type ProposalEnvelope = Pick<ScheduleEnvelope, 'minFrequency' | 'maxPerUser'>

/** The envelope's verdict on a valid cadence for an owner who already has `count` schedules, or null. */
export function checkEnvelope(cadence: AgentSchedule, count: number, envelope: ProposalEnvelope): ProposalRefusal | null {
  if (frequencyBelowFloor(cadence.freq, envelope.minFrequency)) return 'schedule_too_frequent'
  if (count >= envelope.maxPerUser) return 'schedule_limit'
  return null
}

export interface ScheduleProposalBlock {
  type: 'schedule-proposal'
  proposalId: string
  name: string
  prompt: string
  cadence: AgentSchedule | null
  cadenceLabel: string
  nextRunAt: string | null
  language?: 'pt' | 'en' | 'es'
  refusal?: ProposalRefusal
  /** the turn's user, recorded by the tool: the only user who can accept it */
  stagedBy?: string
  /** the tools the question used (fixed ids) and the subset a scheduled run cannot use: what the card says before "Agendar" (client/src/lib/scheduleGrant.ts offlineGaps) */
  tools?: string[]
  offline?: { interactiveOnly: string[] }
}

const LANGS = new Set(['pt', 'en', 'es'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const idList = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && PROPOSAL_TOOL_IDS.includes(x)))].slice(0, 8) : [])
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')

/**
 * The block as the server will keep it: re-validated, unknown keys dropped, text capped. Null for anything that is not a proposal this server could have
 * made (a bad id, a cadence the engine cannot compute and no refusal to explain it).
 */
export function sanitizeScheduleProposal(raw: unknown): ScheduleProposalBlock | null {
  const r = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null
  if (!r || r.type !== 'schedule-proposal') return null
  if (typeof r.proposalId !== 'string' || !UUID.test(r.proposalId)) return null
  const name = str(r.name, MAX_NAME)
  const prompt = str(r.prompt, MAX_PROMPT)
  const refusal = typeof r.refusal === 'string' && (PROPOSAL_REFUSALS as readonly string[]).includes(r.refusal) ? (r.refusal as ProposalRefusal) : undefined
  let cadence: AgentSchedule | null = null
  try {
    cadence = parseCadence(r.cadence)
  } catch {
    if (!refusal) return null
  }
  if (!refusal && (!name || !prompt || !cadence)) return null
  const next = typeof r.nextRunAt === 'string' && Number.isFinite(Date.parse(r.nextRunAt)) ? new Date(r.nextRunAt).toISOString() : null
  return {
    type: 'schedule-proposal',
    proposalId: r.proposalId.toLowerCase(),
    name,
    prompt,
    cadence,
    cadenceLabel: str(r.cadenceLabel, 200),
    nextRunAt: refusal ? null : next,
    ...(typeof r.language === 'string' && LANGS.has(r.language) ? { language: r.language as 'pt' | 'en' | 'es' } : {}),
    ...(refusal ? { refusal } : {}),
    ...(typeof r.stagedBy === 'string' && r.stagedBy ? { stagedBy: r.stagedBy.slice(0, 254).toLowerCase() } : {}),
    ...(Array.isArray(r.tools) ? { tools: idList(r.tools) } : {}),
    // `genieSpaces` is never kept: nothing stands in for Genie One offline, so a card never promises it
    ...(r.offline && typeof r.offline === 'object' ? { offline: { interactiveOnly: idList((r.offline as Record<string, unknown>).interactiveOnly) } } : {}),
  }
}

export function scheduleToolDef() {
  return {
    def: {
      type: 'function',
      function: {
        name: SCHEDULE_TOOL_NAME,
        description:
          'Propose a task that runs on a repeating schedule (for example "every Monday at 8"). It shows the user a card with the schedule and the prompt; nothing is created or saved ' +
          'until the user clicks "Schedule" on that card, so never say the task is already scheduled. The prompt is what will run each time, written so it makes sense with no ' +
          'conversation around it (it does not see this chat). Frequencies: hourly, daily, weekdays, weekly, monthly; the shortest interval is one hour. ' +
          'weekday is 0 (Sunday) to 6 (Saturday); monthday is 1 to 28; hour is 0 to 23 in the zone. Omit tz to use the user\'s own time zone.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'A short title for the task (at most 80 characters).' },
            prompt: { type: 'string', description: 'The full request to run each time.' },
            frequency: { type: 'string', enum: FREQS, description: 'How often it repeats.' },
            hour: { type: 'integer', minimum: 0, maximum: 23, description: 'Hour of the day (not for hourly).' },
            minute: { type: 'integer', minimum: 0, maximum: 59, description: 'Minute of the hour; default 0.' },
            weekday: { type: 'integer', minimum: 0, maximum: 6, description: 'For weekly: 0 = Sunday … 6 = Saturday.' },
            monthday: { type: 'integer', minimum: 1, maximum: 28, description: 'For monthly: the day of the month.' },
            tz: { type: 'string', description: 'IANA time zone, for example America/Sao_Paulo. Omit to use the user\'s.' },
          },
          required: ['name', 'prompt', 'frequency'],
        },
      },
    },
    resolver: { kind: SCHEDULE_TOOL_KIND },
  }
}

interface ToolArgs {
  name?: unknown
  prompt?: unknown
  frequency?: unknown
  hour?: unknown
  minute?: unknown
  weekday?: unknown
  monthday?: unknown
  tz?: unknown
}
interface ToolCtx {
  email?: string
  lang?: string
  artifacts?: { stage(toolCallId: unknown, block: Record<string, unknown>, key?: unknown, o?: { sameAs?: unknown }): { ref: string }; find(key: unknown): { ref: string } | null; wouldExceed(sameAs?: unknown): boolean }
  toolCallId?: unknown
}
export interface ScheduleToolDeps {
  now?: () => Date
  countSchedules?: (owner: string) => Promise<number>
  /** the admin's envelope (tests); production reads it */
  envelope?: ProposalEnvelope
  readEnvelope?: (owner: string) => Promise<ProposalEnvelope>
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : undefined)

/** The cadence the arguments name, or the refusal that explains why not. Sub-hour words are the floor's refusal, anything else unreadable is invalid. */
function cadenceOf(a: ToolArgs, defaultTz: string): { cadence: AgentSchedule } | { refusal: ProposalRefusal } {
  const freq = typeof a.frequency === 'string' ? a.frequency.trim().toLowerCase() : ''
  if (!FREQS.includes(freq as Freq)) return { refusal: /min|sec|second|segundo|minuto/.test(freq) ? 'schedule_too_frequent' : 'schedule_invalid' }
  const tz = typeof a.tz === 'string' && a.tz.trim() ? a.tz.trim() : defaultTz
  try {
    const raw: Record<string, unknown> = { freq, minute: num(a.minute) ?? 0, tz }
    if (freq !== 'hourly') raw.hour = num(a.hour)
    if (freq === 'weekly') raw.weekday = num(a.weekday)
    if (freq === 'monthly') raw.monthday = num(a.monthday)
    return { cadence: parseCadence(raw) }
  } catch (e) {
    return { refusal: e instanceof ScheduleError && e.code === 'timezone_invalid' ? 'timezone_invalid' : 'schedule_invalid' }
  }
}

/**
 * Stages the proposal. Always resolves with text for the model (a refusal is a proposal card with a reason, not an exception); throws only when it is not
 * inside a chat turn (no stage) or the per-answer artifact limit is hit.
 */
export async function invokeScheduleTool(resolver: { tz?: string; tools?: string[]; offline?: { interactiveOnly?: string[] } } | null | undefined, args: unknown, ctx: ToolCtx, deps: ScheduleToolDeps = {}): Promise<{ resultText: string; chartCandidates: never[] }> {
  const stage = ctx.artifacts
  if (!stage) throw new Error('propose_schedule runs only inside a chat turn')
  const a = (args && typeof args === 'object' ? args : {}) as ToolArgs
  const key = `${SCHEDULE_TOOL_NAME}:${JSON.stringify(a)}`
  const already = stage.find(key)
  if (already) return { resultText: `This proposal is already shown to the user (${already.ref}). Nothing is created until the user clicks "Schedule".`, chartCandidates: [] }
  if (stage.wouldExceed()) throw new Error('artifact limit reached: at most 6 artifacts per answer')

  const owner = String(ctx.email ?? '')
  const lang = ctx.lang === 'en' || ctx.lang === 'es' ? ctx.lang : 'pt'
  const now = (deps.now ?? (() => new Date()))()
  const name = str(a.name, MAX_NAME)
  const prompt = str(a.prompt, MAX_PROMPT)
  const defaultTz = resolver?.tz || 'UTC'

  let refusal: ProposalRefusal | null = !name || !prompt ? 'schedule_invalid' : null
  let cadence: AgentSchedule | null = null
  const c = cadenceOf(a, defaultTz)
  if ('cadence' in c) cadence = c.cadence
  else refusal ??= c.refusal
  if (cadence && !refusal) {
    // the only database access of the tool: one read, scoped to the owner
    const count = await (deps.countSchedules ?? countSchedules)(owner)
    const envelope = deps.envelope ?? (await (deps.readEnvelope ?? ((o: string) => readScheduleEnvelope(o, null)))(owner))
    refusal = checkEnvelope(cadence, count, envelope)
  }
  const block: ScheduleProposalBlock = {
    type: 'schedule-proposal',
    proposalId: crypto.randomUUID(),
    name,
    prompt,
    cadence,
    cadenceLabel: cadence ? describeSchedule(cadence, lang) : '',
    nextRunAt: cadence && !refusal ? nextSlot(cadence, now, owner).toISOString() : null,
    language: lang,
    ...(refusal ? { refusal } : {}),
    stagedBy: owner.toLowerCase(),
    tools: idList(resolver?.tools),
    offline: { interactiveOnly: idList(resolver?.offline?.interactiveOnly) },
  }
  const { ref } = stage.stage(ctx.toolCallId, block as unknown as Record<string, unknown>, key)
  const text = refusal
    ? `The proposal card (${ref}) shows the user why it cannot be scheduled (${refusal}). Nothing was created. Tell them briefly; do not retry with a different schedule unless they ask.`
    : `The proposal card (${ref}) is shown to the user. NOTHING is created yet: it is scheduled only if the user clicks "Schedule" on the card. Do not say it is scheduled; ask them to confirm on the card.`
  return { resultText: text, chartCandidates: [] }
}
