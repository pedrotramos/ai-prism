// POST /api/schedules/proposals/accept (sched-t6): the click on a proposal card, the ONLY write of the proposal flow (propose_schedule stages a card and writes
// nothing, server/scheduleTool.ts). It lives in its own file so the schedule CRUD routes (T5, server/routes/schedules.ts) stay theirs; it uses the same owner-scoped
// functions of server/db/schedules.ts.
//
//   POST /api/schedules/proposals/accept  { name, prompt, cadence, language? }
//     201 { id, status, needsActivation, nextRunAt }   created. `status` is the SERVER's call: 'active' only when the caller's bridge is active, else
//                                                      'paused_system' with disabled_reason not_activated (or the broken bridge's code) and needsActivation=true:
//                                                      the card then opens the activation dialog, and the user resumes the schedule on her page once it is on.
//     200 { id, status, needsActivation, alreadyCreated: true }   the same text and cadence is already hers: one schedule, never two
//     400 { code }  name_invalid | prompt_invalid | language_invalid | schedule_invalid | timezone_invalid
//     422 schedule_too_frequent (below the envelope's floor)   409 schedule_limit (her maximum)   404 schedules_disabled
// The body is never trusted for status or owner; the owner is the proxy's identity. SCHEDULES_ENABLED=1 turns the feature on.
import type { Express, RequestHandler } from 'express'
import { authed } from './authed.ts'
import { auth as defaultAuth } from '../middleware/auth.ts'
import { ScheduleError, countSchedules, createSchedule, findSameSchedule, getBridge, parseCadence } from '../db/schedules.ts'
import type { ScheduleInput } from '../db/schedules.ts'
import { MAX_NAME, MAX_PROMPT, checkEnvelope, scheduleEnvelope } from '../scheduleTool.ts'
import type { ScheduleEnvelope } from '../scheduleTool.ts'
import { logger } from '../log.ts'

export interface ProposalStore {
  bridge(owner: string): Promise<{ state: string; code?: string | null } | null>
  count(owner: string): Promise<number>
  findSame(owner: string, input: { name: string; prompt: string; cadence: ScheduleInput['cadence'] }): Promise<{ id: string; status: string } | null>
  create(owner: string, input: ScheduleInput): Promise<{ id: string; status: string; nextRunAt?: Date | null }>
}

export const pgProposalStore: ProposalStore = {
  bridge: (owner) => getBridge(owner),
  count: (owner) => countSchedules(owner),
  findSame: (owner, input) => findSameSchedule(owner, input),
  create: async (owner, input) => {
    const r = await createSchedule(owner, input)
    return { id: r.id, status: r.status, nextRunAt: r.nextRunAt }
  },
}

export interface ProposalRouteDeps {
  auth?: RequestHandler
  store?: ProposalStore
  env?: Record<string, string | undefined>
  envelope?: ScheduleEnvelope
}

const LANGS = new Set(['pt', 'en', 'es'])

export default function registerScheduleProposalRoutes(app: Express, deps: ProposalRouteDeps = {}) {
  const auth = deps.auth ?? defaultAuth
  const store = deps.store ?? pgProposalStore
  const env = deps.env ?? process.env

  app.post('/api/schedules/proposals/accept', auth, async (req, res) => {
    if (env.SCHEDULES_ENABLED !== '1') return void res.status(404).json({ error: 'schedules_disabled', code: 'schedules_disabled' })
    const bad = (code: string) => res.status(400).json({ error: code, code })
    const b = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null) as Record<string, unknown> | null
    if (!b) return void bad('schedule_invalid')
    const name = typeof b.name === 'string' ? b.name.trim() : ''
    const prompt = typeof b.prompt === 'string' ? b.prompt : ''
    if (name.length < 1 || name.length > MAX_NAME) return void bad('name_invalid')
    if (prompt.trim().length < 1 || prompt.length > MAX_PROMPT) return void bad('prompt_invalid')
    if (b.language != null && !(typeof b.language === 'string' && LANGS.has(b.language))) return void bad('language_invalid')
    let cadence: ScheduleInput['cadence']
    try {
      cadence = parseCadence(b.cadence)
    } catch (e) {
      return void bad(e instanceof ScheduleError ? e.code : 'schedule_invalid')
    }
    try {
      const owner = authed(req).email
      res.setHeader('Cache-Control', 'private, no-store')
      const same = await store.findSame(owner, { name, prompt, cadence })
      if (same) return void res.status(200).json({ id: same.id, status: same.status, needsActivation: same.status === 'paused_system', alreadyCreated: true })
      const refusal = checkEnvelope(cadence, await store.count(owner), deps.envelope ?? scheduleEnvelope(env))
      if (refusal) return void res.status(refusal === 'schedule_limit' ? 409 : 422).json({ error: refusal, code: refusal })
      // the status is the server's: only an active bridge lets a schedule run
      const bridge = await store.bridge(owner)
      const active = bridge?.state === 'active'
      const made = await store.create(owner, {
        name,
        prompt,
        cadence,
        language: (b.language as 'pt' | 'en' | 'es' | undefined) ?? null,
        status: active ? 'active' : 'paused_system',
        ...(active ? {} : { disabledReason: bridge?.state === 'broken' && bridge.code ? bridge.code : 'not_activated' }),
      })
      res.status(201).json({ id: made.id, status: made.status, needsActivation: !active, nextRunAt: made.nextRunAt ? new Date(made.nextRunAt).toISOString() : null })
    } catch (e) {
      if (e instanceof ScheduleError) return void bad(e.code)
      logger.warn('schedule proposal accept failed', { err: e })
      if (!res.headersSent) res.status(500).json({ error: 'internal_error' })
    }
  })
}
