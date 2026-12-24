// Scheduled tasks: the owner's own schedules ("Meus agendamentos", design-schedules-jobs.md 14.2, §15). Every call names the caller as the owner, and another user's
// id is indistinguishable from none (404). Scheduled runs happen in the app process with the owner's offline grant (server/domains/schedules/routes/schedulesGrant.ts and
// server/domains/schedules/grantDispatch.ts); there is no job, notebook or registration route here.
//
//   GET    /api/schedules                list      GET /api/schedules/unread    sessions with an unread run      POST /api/schedules/opened   mark a run chat opened
//   PATCH  /api/schedules/:id            edit      POST /api/schedules/:id/(pause|resume)    DELETE /api/schedules/:id
//   GET    /api/schedules/:id/runs       history (?limit&offset)   POST /api/schedules/:id/run  "Executar agora"
// SCHEDULES_ENABLED=1 turns the feature on (404 schedules_disabled otherwise).
import type { Express, RequestHandler } from 'express'
import { authed } from '../../../routes/authed.ts'
import { auth as defaultAuth } from '../../../middleware/auth.ts'
import { pageBounds } from '../../../../shared/pagination.ts'
import { logger } from '../../../log.ts'
import { getFireDeps } from '../fireRuns.ts'
import type { RunNowResult } from '../fireRuns.ts'
import { grantUsable } from '../grantUsable.ts'
import type { GrantStateFn } from '../grantUsable.ts'
import type { ScheduleService } from '../scheduleService.ts'
export type { ScheduleService } from '../scheduleService.ts'

/** Run history: 10 per page (the page the client asks for), never more than 50 in one answer. */
const RUNS_PAGE_SIZE = 10
const RUNS_PAGE_MAX = 50

type Env = Record<string, string | undefined>
export interface ScheduleRouteDeps {
  auth?: RequestHandler
  env?: Env
  /** the owner's CRUD (tests); production: server/db/schedules.ts */
  svc?: ScheduleService
  /** "Executar agora" (tests); production: the wiring server/domains/schedules/fireWiring.ts sets */
  runNow?: (ownerEmail: string, scheduleId: string) => Promise<RunNowResult>
  /** the owner's own grant view (tests); production: the shared offline grant's `state`. Read by the CALLER's e-mail only. */
  grantState?: GrantStateFn
}

export default function registerScheduleRoutes(app: Express, deps: ScheduleRouteDeps = {}) {
  const auth = deps.auth ?? defaultAuth
  const env = deps.env ?? process.env
  const enabled = () => env.SCHEDULES_ENABLED === '1'

  /** the owner's CRUD: injected (tests) or the wiring's; none yet answers 503 */
  const svc = (): ScheduleService => {
    const v = deps.svc ?? getFireDeps()?.svc
    if (!v) throw Object.assign(new Error('schedules_unavailable'), { code: 'schedules_unavailable' })
    return v
  }

  const guard: RequestHandler = (_req, res, next) => {
    if (!enabled()) return void res.status(404).json({ error: 'schedules_disabled', code: 'schedules_disabled' })
    next()
  }
  const fail = (res: Parameters<RequestHandler>[1], e: unknown, what: string) => {
    logger.warn(`schedule ${what} failed`, { err: e })
    if (res.headersSent) return
    if ((e as { code?: string } | null)?.code === 'schedules_unavailable') return void res.status(503).json({ error: 'schedules_unavailable', code: 'schedules_unavailable' })
    res.status(500).json({ error: 'internal_error' })
  }

  // ---- "Meus agendamentos" (sched-t5): the owner's schedules. The identity is the proxy's; every call names the caller as the owner, and another user's id is
  // indistinguishable from none (404 not_found). The flag off is 404 schedules_disabled, except /unread, which answers empty (the sidebar asks on every load).
  const ID = /^\d{1,18}$/
  const notFound = (res: Parameters<RequestHandler>[1]) => void res.status(404).json({ error: 'not_found', code: 'not_found' })
  const refuse = (res: Parameters<RequestHandler>[1], e: unknown, what: string): void => {
    const code = (e as { code?: string } | null)?.code
    const status = code === 'admin_paused' ? 403 : code === 'frequency_too_high' || code === 'frequency_below_floor' ? 422 : code === 'schedule_invalid' || code === 'timezone_invalid' || code === 'name_invalid' || code === 'prompt_invalid' ? 400 : 0
    if (status) return void res.status(status).json({ error: code, code })
    fail(res, e, what)
  }
  const idOf = (req: Parameters<RequestHandler>[0]): string | null => (ID.test(String(req.params.id)) ? String(req.params.id) : null)

  app.get('/api/schedules', auth, guard, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store')
      res.json({ schedules: await svc().list(authed(req).email) })
    } catch (e) {
      fail(res, e, 'list')
    }
  })

  app.get('/api/schedules/unread', auth, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store')
      if (!enabled()) return void res.json({ sessionIds: [], count: 0 })
      const sessionIds = await svc().unread(authed(req).email)
      res.json({ sessionIds, count: sessionIds.length })
    } catch (e) {
      fail(res, e, 'unread')
    }
  })

  app.post('/api/schedules/opened', auth, guard, async (req, res) => {
    const sessionId = (req.body as { sessionId?: unknown } | undefined)?.sessionId
    if (typeof sessionId !== 'string' || !ID.test(sessionId)) return void res.status(400).json({ error: 'invalid_session', code: 'invalid_session' })
    try {
      await svc().markOpened(authed(req).email, sessionId)
      res.json({ ok: true })
    } catch (e) {
      fail(res, e, 'opened')
    }
  })

  app.patch('/api/schedules/:id', auth, guard, async (req, res) => {
    const id = idOf(req)
    if (!id) return notFound(res)
    const b = req.body as Record<string, unknown> | null
    const keys = b && typeof b === 'object' && !Array.isArray(b) ? Object.keys(b) : []
    const ok =
      keys.length > 0 &&
      keys.every((k) => k === 'name' || k === 'prompt' || k === 'cadence') &&
      (b!.name === undefined || (typeof b!.name === 'string' && b!.name.trim().length >= 1 && b!.name.length <= 200)) &&
      (b!.prompt === undefined || (typeof b!.prompt === 'string' && b!.prompt.length >= 1 && b!.prompt.length <= 8000)) &&
      (b!.cadence === undefined || (typeof b!.cadence === 'object' && b!.cadence !== null && !Array.isArray(b!.cadence)))
    if (!ok) return void res.status(400).json({ error: 'invalid_schedule', code: 'invalid_schedule' })
    try {
      const v = await svc().update(authed(req).email, id, { name: b!.name as string | undefined, prompt: b!.prompt as string | undefined, cadence: b!.cadence })
      if (!v) return notFound(res)
      res.json({ schedule: v })
    } catch (e) {
      refuse(res, e, 'edit')
    }
  })

  for (const paused of [true, false]) {
    app.post(`/api/schedules/:id/${paused ? 'pause' : 'resume'}`, auth, guard, async (req, res) => {
      const id = idOf(req)
      if (!id) return notFound(res)
      try {
        // Resuming under the grant identity needs a usable grant of the CALLER (never a request parameter): else 409 and the schedule stays paused,
        // and the client starts the authorization (a stale view of the grant lands here too).
        if (!paused && !(await grantUsable(deps.grantState ?? getFireDeps()?.grantState ?? (async () => { throw new Error('schedules_unavailable') }), authed(req).email))) {
          return void res.status(409).json({ error: 'grant_required', code: 'grant_required' })
        }
        if (!(await svc().setPaused(authed(req).email, id, paused))) return notFound(res)
        res.json({ ok: true })
      } catch (e) {
        refuse(res, e, paused ? 'pause' : 'resume')
      }
    })
  }

  app.delete('/api/schedules/:id', auth, guard, async (req, res) => {
    const id = idOf(req)
    if (!id) return notFound(res)
    try {
      if (!(await svc().remove(authed(req).email, id))) return notFound(res)
      res.json({ ok: true })
    } catch (e) {
      fail(res, e, 'delete')
    }
  })

  app.get('/api/schedules/:id/runs', auth, guard, async (req, res) => {
    const id = idOf(req)
    if (!id) return notFound(res)
    try {
      res.setHeader('Cache-Control', 'private, no-store')
      const { limit, offset } = pageBounds(req.query, { def: RUNS_PAGE_SIZE, max: RUNS_PAGE_MAX })
      const page = await svc().runs(authed(req).email, id, { limit, offset })
      if (!page) return notFound(res)
      res.json({ runs: page.runs, total: page.total, limit, offset })
    } catch (e) {
      fail(res, e, 'runs')
    }
  })

  // "Executar agora": one manual run through the same dispatcher a due slot uses. 409 run_pending while a run of this schedule is waiting or running.
  app.post('/api/schedules/:id/run', auth, guard, async (req, res) => {
    const id = idOf(req)
    if (!id) return notFound(res)
    const runNow = deps.runNow ?? getFireDeps()?.runNow
    if (!runNow) return void res.status(503).json({ error: 'schedules_unavailable', code: 'schedules_unavailable' })
    try {
      const r = await runNow(authed(req).email, id)
      switch (r.kind) {
        case 'queued':
          return void res.status(202).json({ status: 'queued', runId: r.runId })
        case 'not_found':
          return notFound(res)
        case 'admin_paused':
          return void res.status(403).json({ error: 'admin_paused', code: 'admin_paused' })
        default:
          return void res.status(409).json({ error: r.kind, code: r.kind })
      }
    } catch (e) {
      fail(res, e, 'run now')
    }
  })
}
