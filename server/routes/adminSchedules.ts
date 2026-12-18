// Scheduled tasks, the administrator's side (sched-t7). Design: design-schedules-jobs.md §5.5 (admin envelope and pause, D48), design-runner.md D.5.
//
//   GET  /api/admin/schedules?status&owner&cursor&limit   { items, nextCursor }  every owner's schedules: the D.5 allowlist plus bridgeState/bridgeCode
//   GET  /api/admin/schedules/settings                    { enabled, maxRunCostUsd, maxPerUser, minFrequency, ranges, frequencies, featureFlag, readiness: { integration, keyStore, ready } }
//   PUT  /api/admin/schedules/settings                    { enabled?, maxRunCostUsd?, maxPerUser?, minFrequency? } → the stored settings | 400 invalid_setting
//   POST /api/admin/schedules/:id/pause    { reason }     → { ok } | 400 reason_required | 404 | 409 not_active
//   POST /api/admin/schedules/:id/resume                  → { ok } | 404 | 409 not_paused | 409 grant_required (grant identity: the OWNER has no usable grant)
//   POST /api/admin/schedule-owners/pause  { owner, reason }  → { changed }
//   POST /api/admin/schedule-owners/resume { owner }          → { changed }
//
// Every route sits behind auth + requireAdmin: req.isAdmin is set there and nowhere else, and the data functions open the admin flag themselves, so no field of
// a body grants it. The routes work with SCHEDULES_ENABLED off (the admin reads how to switch the feature on); `featureFlag` says which it is. The audit row is
// written by the data function, in the mutation's own transaction. The owner of a paused schedule gets 403 admin_paused from the owner's routes.
// Answers are {error, code} with a stable key and never a message text.
import { authed } from './authed.ts'
import type { Express, RequestHandler, Request, Response } from 'express'
import { auth as realAuth } from '../middleware/auth.ts'
import { requireAdmin as realRequireAdmin } from '../middleware/requireAdmin.ts'
import * as realDb from '../db/schedulesAdmin.ts'
import { SCHEDULE_FREQUENCIES, SCHEDULE_SETTING_RANGES, ADMIN_PAGE_MAX } from '../db/schedulesAdmin.ts'
import { ScheduleError } from '../db/schedules.ts'
import { grantUsable } from '../scheduler/grantUsable.ts'
import type { GrantStateFn } from '../scheduler/grantUsable.ts'
import { schedulesIdentity } from '../scheduler/grantDispatch.ts'
import { sharedOfflineGrant } from '../scheduler/offlineGrant.ts'
import { notifySchedulesChanged } from '../scheduler/scheduleEvents.ts'
import type { ScheduleSignal } from '../scheduler/scheduleEvents.ts'
import { configFromEnv } from '../scheduler/offlineGrant.ts'
import { keyStoreConfig } from '../keyStores.ts'
import { logger } from '../log.ts'

type Env = Record<string, string | undefined>

/** The slice of server/db/schedulesAdmin.ts the routes use (injectable for tests). */
export type AdminSchedulesDb = Pick<
  typeof realDb,
  'listSchedulesForAdmin' | 'pauseScheduleAsAdmin' | 'resumeScheduleAsAdmin' | 'scheduleOwnerAsAdmin' | 'pauseOwnerAsAdmin' | 'resumeOwnerAsAdmin' | 'readScheduleEnvelope' | 'writeScheduleEnvelope'
>

export interface AdminScheduleRouteDeps {
  auth?: RequestHandler
  requireAdmin?: RequestHandler
  env?: Env
  db?: AdminSchedulesDb
  /** tells THIS process's engine what the admin just switched (default: notifySchedulesChanged) */
  signal?: (s: ScheduleSignal) => void
  /** the key ring the grant start uses (default: the process's shared provider); injectable for tests */
  keyRing?: () => Promise<{ canEncrypt: boolean }>
  /** an OWNER's grant view (tests); production: the shared offline grant's `state`. Read by the schedule's owner, never the admin. */
  grantState?: GrantStateFn
}

const SETTING_KEYS = ['enabled', 'maxRunCostUsd', 'maxPerUser', 'minFrequency'] as const
const STATUSES: ReadonlySet<string> = new Set(['active', 'paused_user', 'paused_admin', 'paused_system'])
const REASON_MAX = 500
const EMAIL_RE = /^[^\s@]{1,128}@[^\s@]{1,255}$/
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const code = (res: Response, status: number, c: string) => res.status(status).json({ error: c, code: c })

/**
 * Why schedules cannot run yet (sched-k4 D2), for the admin's panel: the SAME checks the user's grant uses for its capability (the integration the deploy configured:
 * offlineGrant configFromEnv) and the key store the app can read (keyStoreConfig). Booleans only: no client id, host or scope name leaves here. It never blocks a save: an
 * admin may pre-enable the envelope before the account step has run.
 */
/** The ring as the grant start sees it: it resolves when a usable primary key can SEAL (the provider's own check, cached by it), and rejects (key_unavailable, uc_secrets_unavailable...) when not. */
type KeyRingProbe = () => Promise<{ canEncrypt: boolean }>
const RING_PROBE_MS = 5000

async function readiness(env: Env, keyRing: KeyRingProbe): Promise<{ integration: boolean; keyStore: boolean; ready: boolean; slow: boolean }> {
  const integration = configFromEnv(env) !== null
  // "key store ready" is what grant start needs (offlineGrant begin: a ring that can encrypt), not only a store config the app can parse: an unset store defaults to UC and
  // parses fine with no key in it. A config the app cannot read never asks the ring; a ring that fails, hangs or cannot encrypt is not ready (fails closed).
  let keyStore = false
  let slow = false
  if (keyStoreConfig(env).ok) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // The grant start awaits this very ring with NO deadline and decides by what it answers. The panel cannot wait that long, so a probe that has not answered within
      // RING_PROBE_MS is UNDECIDED, not "not ready": it is reported as ready (start has not refused either) and flagged `slow`. Only an answer is a verdict: a ring that
      // rejects or cannot encrypt is not ready, exactly as start refuses it (key_unavailable), so the two cannot diverge on the same ring.
      const r = await Promise.race([keyRing(), new Promise<'slow'>((res) => (timer = setTimeout(() => res('slow'), RING_PROBE_MS)))])
      if (r === 'slow') {
        slow = true
        keyStore = true
      } else keyStore = r.canEncrypt === true
    } catch {
      keyStore = false
    } finally {
      clearTimeout(timer)
    }
  }
  return { integration, keyStore, ready: integration && keyStore, slow }
}

const REFUSALS: Record<string, number> = { invalid_setting: 400, bad_status: 400, bad_cursor: 400, bad_limit: 400 }

export default function registerAdminScheduleRoutes(app: Express, deps: AdminScheduleRouteDeps = {}) {
  const auth = deps.auth || realAuth
  const requireAdmin = deps.requireAdmin || realRequireAdmin
  const env = deps.env || process.env
  const db: AdminSchedulesDb = deps.db || realDb
  const signal = deps.signal || notifySchedulesChanged
  const grantState: GrantStateFn = deps.grantState || ((o) => sharedOfflineGrant().state(o))
  const keyRing: KeyRingProbe = deps.keyRing || (async () => (await import('../scheduler/sharedKeyProvider.ts')).sharedTokenKeyProvider().ring())

  const guarded =
    (what: string, fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
    async (req, res) => {
      try {
        await fn(req, res)
      } catch (e) {
        const c = e instanceof ScheduleError ? e.code : ''
        if (REFUSALS[c]) return code(res, REFUSALS[c]!, c)
        logger.warn(`${what} failed`, { err: e })
        code(res, 500, 'internal_error')
      }
    }

  const settingsAnswer = async (email: string, token: string) => ({
    ...(await db.readScheduleEnvelope(email, token)),
    ranges: SCHEDULE_SETTING_RANGES,
    frequencies: SCHEDULE_FREQUENCIES,
    featureFlag: env.SCHEDULES_ENABLED === '1',
    ...(await (async () => {
      const { slow, ...readinessBody } = await readiness(env, keyRing)
      return { readiness: readinessBody, ...(slow ? { readinessSlow: true } : {}) }
    })()),
  })
  const reasonOf = (body: unknown): string | { code: string } => {
    const r = isObj(body) && typeof body.reason === 'string' ? body.reason.trim() : ''
    if (!r) return { code: 'reason_required' }
    return r.length > REASON_MAX ? { code: 'reason_too_long' } : r
  }

  app.get('/api/admin/schedules', auth, requireAdmin, guarded('admin schedules list', async (req, res) => {
    const q = req.query
    const o: { status?: string; owner?: string; cursor?: string; limit?: number } = {}
    if (typeof q.status === 'string' && q.status) {
      if (!STATUSES.has(q.status)) return code(res, 400, 'bad_status')
      o.status = q.status
    }
    if (typeof q.owner === 'string' && q.owner) o.owner = q.owner
    if (typeof q.cursor === 'string' && q.cursor) {
      if (!/^\d{1,18}$/.test(q.cursor)) return code(res, 400, 'bad_cursor')
      o.cursor = q.cursor
    }
    if (typeof q.limit === 'string' && q.limit) {
      const n = Number(q.limit)
      if (!Number.isInteger(n) || n < 1 || n > ADMIN_PAGE_MAX) return code(res, 400, 'bad_limit')
      o.limit = n
    }
    res.json(await db.listSchedulesForAdmin(authed(req).email, authed(req).token, o))
  }))

  app.get('/api/admin/schedules/settings', auth, requireAdmin, guarded('admin schedules settings read', async (req, res) => {
    res.json(await settingsAnswer(authed(req).email, authed(req).token))
  }))

  app.put('/api/admin/schedules/settings', auth, requireAdmin, guarded('admin schedules settings write', async (req, res) => {
    const body = req.body
    const keys = isObj(body) ? Object.keys(body) : []
    if (!isObj(body) || !keys.length || keys.some((k) => !(SETTING_KEYS as readonly string[]).includes(k))) return code(res, 400, 'invalid_setting')
    if ('enabled' in body && typeof body.enabled !== 'boolean') return code(res, 400, 'invalid_setting')
    if ('minFrequency' in body && typeof body.minFrequency !== 'string') return code(res, 400, 'invalid_setting')
    for (const k of ['maxRunCostUsd', 'maxPerUser'] as const) if (k in body && typeof body[k] !== 'number') return code(res, 400, 'invalid_setting')
    // the ranges and the audit row are the data function's: one transaction, validated before any write
    await db.writeScheduleEnvelope(authed(req).email, authed(req).token, body as never)
    if (typeof body.enabled === 'boolean') signal({ enabled: body.enabled })
    res.json(await settingsAnswer(authed(req).email, authed(req).token))
  }))

  app.post('/api/admin/schedules/:id/pause', auth, requireAdmin, guarded('admin schedule pause', async (req, res) => {
    const id = req.params.id as string
    if (!/^\d{1,18}$/.test(id)) return code(res, 404, 'not_found')
    const reason = reasonOf(req.body)
    if (typeof reason !== 'string') return code(res, 400, reason.code)
    const r = await db.pauseScheduleAsAdmin(authed(req).email, authed(req).token, id, reason)
    if (r === 'not_found') return code(res, 404, 'not_found')
    if (r === 'not_active') return code(res, 409, 'not_active')
    res.json({ ok: true })
  }))

  app.post('/api/admin/schedules/:id/resume', auth, requireAdmin, guarded('admin schedule resume', async (req, res) => {
    const id = req.params.id as string
    if (!/^\d{1,18}$/.test(id)) return code(res, 404, 'not_found')
    if (schedulesIdentity(env) === 'grant') {
      // An admin cannot authorize for someone else: the grant that matters is the schedule's OWNER's.
      const owner = await db.scheduleOwnerAsAdmin(authed(req).email, authed(req).token, id)
      if (!owner) return code(res, 404, 'not_found')
      if (!(await grantUsable(grantState, owner))) return code(res, 409, 'grant_required')
    }
    const r = await db.resumeScheduleAsAdmin(authed(req).email, authed(req).token, id)
    if (r === 'not_found') return code(res, 404, 'not_found')
    if (r === 'not_paused') return code(res, 409, 'not_paused')
    res.json({ ok: true })
  }))

  app.post('/api/admin/schedule-owners/pause', auth, requireAdmin, guarded('admin owner pause', async (req, res) => {
    const owner = isObj(req.body) && typeof req.body.owner === 'string' ? req.body.owner.trim() : ''
    if (!EMAIL_RE.test(owner)) return code(res, 400, 'owner_required')
    const reason = reasonOf(req.body)
    if (typeof reason !== 'string') return code(res, 400, reason.code)
    res.json({ changed: await db.pauseOwnerAsAdmin(authed(req).email, authed(req).token, owner, reason) })
  }))

  app.post('/api/admin/schedule-owners/resume', auth, requireAdmin, guarded('admin owner resume', async (req, res) => {
    const owner = isObj(req.body) && typeof req.body.owner === 'string' ? req.body.owner.trim() : ''
    if (!EMAIL_RE.test(owner)) return code(res, 400, 'owner_required')
    if (schedulesIdentity(env) === 'grant' && !(await grantUsable(grantState, owner))) return code(res, 409, 'grant_required')
    res.json({ changed: await db.resumeOwnerAsAdmin(authed(req).email, authed(req).token, owner) })
  }))
}
