// The caller's first-visit product tour state (v2-scope w1-tour).
//
//   GET /api/tour                          { status, step }   not_started / 0 when nothing was ever saved
//   PUT /api/tour { status, step?, seq? }  { status, step }   | 400 invalid_tour
//
// seq (a non-negative safe integer; the client's clock at click time) orders the user's choices: a write older than the stored one
// changes nothing and the answer is what is stored. status is not_started | skipped | completed; step (0..20, default 0) is the last step shown. Own row only (user_tour is owner-only
// under row-level security and the SQL names the caller). The data layer is a TourStore so the tests (and a later move to the
// preferences store) do not touch the routes.
import type { Express, RequestHandler } from 'express'
import { authed } from './authed.ts'
import { auth as defaultAuth } from '../middleware/auth.ts'
import { MAX_TOUR_STEP, TOUR_STATUSES, pgTourStore } from '../db/tour.ts'
import type { TourState, TourStatus, TourStore } from '../db/tour.ts'
import { logger } from '../log.ts'

export interface TourDeps {
  auth?: RequestHandler
  store?: TourStore
}

/** The state a PUT body asks for, or null when it is not one (an unknown status, a step that is not a 0..20 integer). */
function parseBody(body: unknown): (TourState & { seq?: number }) | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const { status, step, seq } = body as { status?: unknown; step?: unknown; seq?: unknown }
  if (seq !== undefined && (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0)) return null
  if (typeof status !== 'string' || !(TOUR_STATUSES as readonly string[]).includes(status)) return null
  if (step !== undefined && (typeof step !== 'number' || !Number.isInteger(step) || step < 0 || step > MAX_TOUR_STEP)) return null
  return { status: status as TourStatus, step: step ?? 0, ...(seq !== undefined ? { seq } : {}) }
}

export default function registerTourRoutes(app: Express, deps: TourDeps = {}) {
  const auth = deps.auth || defaultAuth
  const store = deps.store || pgTourStore

  app.get('/api/tour', auth, async (req, res) => {
    try {
      res.json(await store.read(authed(req).email, authed(req).token))
    } catch (e) {
      logger.warn('tour read failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })

  app.put('/api/tour', auth, async (req, res) => {
    const next = parseBody(req.body)
    if (!next) return res.status(400).json({ error: 'invalid_tour' })
    try {
      res.json(await store.write(authed(req).email, authed(req).token, { status: next.status, step: next.step }, next.seq))
    } catch (e) {
      logger.warn('tour write failed', { err: e })
      res.status(500).json({ error: 'internal_error' })
    }
  })
}
