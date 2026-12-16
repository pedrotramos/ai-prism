// POST /api/schedules/proposals/accept (sched-t6): the click on a proposal card, the ONLY write of the proposal flow (propose_schedule stages a card and writes
// nothing, server/scheduleTool.ts). It lives in its own file so the schedule CRUD routes (T5, server/routes/schedules.ts) stay theirs.
//
//   POST /api/schedules/proposals/accept  { proposalId }
//
// CONSENT BINDING: the body carries the proposal's server id and nothing else. The prompt, the cadence and the zone are read from the staged record in the
// caller's own answers (acceptScheduleProposal), so what runs is exactly what the card showed; any other field of the body is ignored. A proposal is single
// use and expires (PROPOSAL_TTL_MS); another user's id is the same 404 as an unknown one.
//     201 { id, status, needsActivation, nextRunAt }   created. `status` is the SERVER's call: 'active' only when the caller's offline grant is
//                                                      active (SCHEDULES_IDENTITY=bridge: her bridge), else 'paused_system' with disabled_reason not_authorized
//                                                      (bridge: not_activated or its code) and needsActivation=true: the card then asks her to authorize, and the
//                                                      grant callback resumes the schedule from now, with no back-fill.
//     200 { id, status, needsActivation, alreadyCreated: true }   this proposal was already accepted: the same schedule, never a second
//     404 proposal_not_found (unknown, malformed, another user's, or a copy not staged for the caller)   400 schedule_invalid | timezone_invalid
//     410 proposal_expired | proposal_used
//     422 schedule_too_frequent (below the admin envelope's floor)   409 schedule_limit (her maximum)   404 schedules_disabled
// SCHEDULES_ENABLED=1 turns the feature on.
import type { Express, RequestHandler } from 'express'
import { authed } from './authed.ts'
import { auth as defaultAuth } from '../middleware/auth.ts'
import { acceptScheduleProposal } from '../db/schedules.ts'
import type { AcceptOutcome } from '../db/schedules.ts'
import { logger } from '../log.ts'

export interface ProposalStore {
  accept(owner: string, proposalId: string, identity?: 'grant' | 'bridge'): Promise<AcceptOutcome>
}
export const pgProposalStore: ProposalStore = { accept: (owner, id, identity) => acceptScheduleProposal(owner, id, new Date(), identity) }

export interface ProposalRouteDeps {
  auth?: RequestHandler
  store?: ProposalStore
  env?: Record<string, string | undefined>
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const REFUSED_STATUS: Record<string, number> = { schedule_limit: 409, schedule_too_frequent: 422 }

export default function registerScheduleProposalRoutes(app: Express, deps: ProposalRouteDeps = {}) {
  const auth = deps.auth ?? defaultAuth
  const store = deps.store ?? pgProposalStore
  const env = deps.env ?? process.env

  app.post('/api/schedules/proposals/accept', auth, async (req, res) => {
    if (env.SCHEDULES_ENABLED !== '1') return void res.status(404).json({ error: 'schedules_disabled', code: 'schedules_disabled' })
    const proposalId = (req.body as { proposalId?: unknown } | undefined)?.proposalId
    // a malformed id is the same 404 as a foreign or unknown one: the answer never tells them apart
    if (typeof proposalId !== 'string' || !UUID.test(proposalId)) return void res.status(404).json({ error: 'proposal_not_found', code: 'proposal_not_found' })
    try {
      const owner = authed(req).email
      res.setHeader('Cache-Control', 'private, no-store')
      // SCHEDULES_IDENTITY=bridge keeps the shipped path; anything else (and the default) is the offline grant
      const r = await store.accept(owner, proposalId, env.SCHEDULES_IDENTITY === 'bridge' ? 'bridge' : 'grant')
      const say = (status: number, code: string) => void res.status(status).json({ error: code, code })
      switch (r.kind) {
        case 'not_found':
          return say(404, 'proposal_not_found')
        case 'expired':
          return say(410, 'proposal_expired')
        case 'used':
          return say(410, 'proposal_used')
        case 'refused':
          return say(REFUSED_STATUS[r.code] ?? 400, r.code)
        case 'exists':
          return void res.status(200).json({ id: r.id, status: r.status, needsActivation: r.needsActivation, alreadyCreated: true })
        case 'created':
          return void res.status(201).json({ id: r.schedule.id, status: r.schedule.status, needsActivation: r.needsActivation, nextRunAt: r.schedule.nextRunAt ? new Date(r.schedule.nextRunAt).toISOString() : null })
      }
    } catch (e) {
      logger.warn('schedule proposal accept failed', { err: e })
      if (!res.headersSent) res.status(500).json({ error: 'internal_error' })
    }
  })
}
