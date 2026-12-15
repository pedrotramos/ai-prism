// Scheduled tasks: the caller's bridge registration (design-schedules-jobs.md 5.2, 14.2).
//
//   GET    /api/schedules/bridge   { state: none|active|broken, code?, jobId?, scriptVersion?, verifiedAt?, jobTags, minVersion, appName,
//                                    capability: ok|feature_off|admin_off, degraded, activateUrl|null }  (capability/degraded/activateUrl: T4, the activation UX)
//   POST   /api/schedules/bridge   { jobId, scriptVersion, acl: { spLevel, otherManagers } }  → the same shape, verified
//   DELETE /api/schedules/bridge   forget the registration (idempotent)
//   POST   /api/schedules/fire     { dispatchId }  → the bridge, as the user, asks the app to run a dispatch's turns (sched-t3, below)
//
// POST is called by the activation page with an exchanged token, as the user. The app then reads the job as the app SP (CAN_MANAGE_RUN:
// jobs/get only) and refuses a bridge that is not exactly what activation makes (server/scheduler/bridgeVerify.ts). The app never
// edits or deletes a job: DELETE only forgets the row, and the deactivation page removes the job as the user. GET re-checks the job
// lazily when the last check is over 24 h old (no background sweep, D52). Own row only: the store names the caller.
// SCHEDULES_ENABLED=1 turns the feature on (404 schedules_disabled otherwise).
import { schedulesEnvelopeEnabled } from '../scheduler/envelope.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Express, RequestHandler } from 'express'
import { authed } from './authed.ts'
import { auth as defaultAuth } from '../middleware/auth.ts'
import { pgBridgeStore } from '../scheduler/bridgeStore.ts'
import type { BridgeRow, BridgeStore } from '../scheduler/bridgeStore.ts'
import { checkScriptVersion, verifyAcl, verifyJob } from '../scheduler/bridgeVerify.ts'
import type { BridgeCode, SelfReportedAcl, VerifyResult } from '../scheduler/bridgeVerify.ts'
import { defaultSpJobs } from '../scheduler/spJobs.ts'
import type { SpJobs } from '../scheduler/spJobs.ts'
import { getResourceTags } from '../resourceTags.ts'
import { logger } from '../log.ts'
import { getFireDeps } from '../scheduler/fireRuns.ts'
import type { FireDeps } from '../scheduler/fireRuns.ts'

/** Oldest script the app still accepts; raise it when bridge.py changes in a way the app depends on. */
export const SCHEDULE_BRIDGE_MIN_VERSION = 1
const REVERIFY_AFTER_MS = 24 * 3600_000
const MAX_MANAGERS = 20

/** A workspace path the activation page can live at: absolute, no scheme, query, fragment or whitespace. */
const ACTIVATE_PATH = /^\/(?!\/)[^\s?#]+$/

/** bundle/schedules/_app.json, written by deploy.sh / deploy.ps1 before `bundle deploy` and synced with the app source. The bundle's `config.env`
 *  does not reach the running app, so this file is how the activation path arrives. Null when missing, unreadable or not a JSON object. */
export function readAppJson(root: string = process.cwd()): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(readFileSync(join(root, 'bundle', 'schedules', '_app.json'), 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** https://<workspace host>/#workspace<path>: where the user runs the activation once. The path is SCHEDULES_ACTIVATE_PATH (an override) or else
 *  the one the deploy wrote in _app.json. Null (fail closed: the dialog shows no link) when the host or the path is missing or malformed,
 *  e.g. after a bare `bundle deploy`. Not verified live (T9). */
export function activateUrlOf(env: Record<string, string | undefined>, appJson: Record<string, unknown> | null = null): string | null {
  const host = String(env.DATABRICKS_HOST ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  const fromFile = typeof appJson?.SCHEDULES_ACTIVATE_PATH === 'string' ? appJson.SCHEDULES_ACTIVATE_PATH : ''
  const path = String(env.SCHEDULES_ACTIVATE_PATH || fromFile).trim()
  if (!host || !/^[A-Za-z0-9.-]+(:\d+)?$/.test(host) || !ACTIVATE_PATH.test(path)) return null
  return `https://${host}/#workspace${path}`
}

export type ScheduleCapability = 'ok' | 'feature_off' | 'admin_off'

type Env = Record<string, string | undefined>
export interface ScheduleRouteDeps {
  auth?: RequestHandler
  store?: BridgeStore
  spJobs?: SpJobs
  env?: Env
  minVersion?: number
  now?: () => Date
  /** the fire path (tests); production: the wiring server/scheduler/fireWiring.ts sets */
  fire?: FireDeps
  /** the admin envelope switch as the engine cache holds it, with no database read (tests); production: schedulesEnvelopeEnabled */
  envelopeEnabled?: () => boolean
  /** the deploy's _app.json (tests); production: read once at registration */
  appJson?: () => Record<string, unknown> | null
}

const DISPATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface Registration {
  jobId: number
  scriptVersion: number
  acl: SelfReportedAcl
}

function parseRegistration(body: unknown): Registration | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const { jobId, scriptVersion, acl } = body as Record<string, unknown>
  if (typeof jobId !== 'number' || !Number.isSafeInteger(jobId) || jobId <= 0) return null
  if (typeof scriptVersion !== 'number' || !Number.isInteger(scriptVersion) || scriptVersion < 1 || scriptVersion > 10_000) return null
  if (!acl || typeof acl !== 'object' || Array.isArray(acl)) return null
  const { spLevel, otherManagers } = acl as Record<string, unknown>
  if (typeof spLevel !== 'string' || spLevel.length > 40) return null
  if (!Array.isArray(otherManagers) || otherManagers.length > MAX_MANAGERS || otherManagers.some((m) => typeof m !== 'string' || m.length > 254)) return null
  return { jobId, scriptVersion, acl: { spLevel, otherManagers: otherManagers as string[] } }
}

type Checked = { kind: 'ok' } | { kind: 'broken'; code: BridgeCode } | { kind: 'transient' }

export default function registerScheduleRoutes(app: Express, deps: ScheduleRouteDeps = {}) {
  const auth = deps.auth ?? defaultAuth
  const store = deps.store ?? pgBridgeStore
  const env = deps.env ?? process.env
  const appJson = (deps.appJson ?? readAppJson)()
  const minVersion = deps.minVersion ?? SCHEDULE_BRIDGE_MIN_VERSION
  const now = deps.now ?? (() => new Date())
  const spJobs = (): SpJobs => deps.spJobs ?? defaultSpJobs()
  const enabled = () => env.SCHEDULES_ENABLED === '1'

  const appName = () => env.DATABRICKS_APP_NAME || 'ai-prism'
  const tags = () => getResourceTags(env)
  /** what the activation page needs besides the state: the tags to put on the job (the operator's, 6.4) and the minimum script */
  const extras = () => ({ jobTags: tags(), minVersion, appName: appName(), capability: capability(), degraded: degraded(), activateUrl: activateUrlOf(env, appJson) })

  const envelopeEnabled = deps.envelopeEnabled ?? schedulesEnvelopeEnabled
  /** What the UI may offer (D60): the env flag first, then the admin's envelope switch (the engine cache: no database read). */
  const capability = (): ScheduleCapability => (!enabled() ? 'feature_off' : envelopeEnabled() ? 'ok' : 'admin_off')
  /** TODO(T3): true after 3+ consecutive bridge_run_failed workspace-wide in 24 h (7.1); nothing records runs yet. */
  const degraded = (): boolean => false

  function view(row: BridgeRow | null) {
    if (!row) return { state: 'none' as const, ...extras() }
    return {
      state: row.state,
      ...(row.code ? { code: row.code } : {}),
      jobId: row.jobId,
      scriptVersion: row.scriptVersion,
      verifiedAt: row.verifiedAt.toISOString(),
      ...extras(),
    }
  }

  /** The job as the SP sees it, against the owner's expectation. 404/400 gone, 403 not shared with the SP, anything else transient. */
  async function checkJob(ownerEmail: string, jobId: number): Promise<Checked> {
    const r = await spJobs().getJob(jobId)
    if (r.status === 404 || r.status === 400) return { kind: 'broken', code: 'bridge_missing' }
    if (r.status === 403) return { kind: 'broken', code: 'sp_permission_missing' }
    if (r.status !== 200 || !r.job) return { kind: 'transient' }
    const v: VerifyResult = verifyJob(r.job, { ownerEmail, appTag: tags().ai_prism_app ?? '' })
    return v.ok ? { kind: 'ok' } : { kind: 'broken', code: v.code }
  }

  const guard: RequestHandler = (_req, res, next) => {
    if (!enabled()) return void res.status(404).json({ error: 'schedules_disabled', code: 'schedules_disabled' })
    next()
  }
  const fail = (res: Parameters<RequestHandler>[1], e: unknown, what: string) => {
    logger.warn(`schedule bridge ${what} failed`, { err: e })
    if (!res.headersSent) res.status(500).json({ error: 'internal_error' })
  }

  app.get('/api/schedules/bridge', auth, async (req, res) => {
    try {
      const a = authed(req)
      res.setHeader('Cache-Control', 'private, no-store')
      // flag off or the admin's envelope off: the UI needs the reason (the disabled toggle and its hover), so this verb answers 200 and reads nothing
      if (capability() !== 'ok') return void res.json(view(null))
      let row = await store.read(a.email, a.token)
      if (row && now().getTime() - row.verifiedAt.getTime() > REVERIFY_AFTER_MS) {
        const c = await checkJob(a.email, row.jobId)
        const at = now()
        if (c.kind === 'broken') {
          row = { ...row, state: 'broken', code: c.code, verifiedAt: at }
          await store.touch(a.email, a.token, { state: 'broken', code: c.code, verifiedAt: at })
        } else if (c.kind === 'ok' && row.state === 'active') {
          row = { ...row, verifiedAt: at }
          await store.touch(a.email, a.token, { state: 'active', code: null, verifiedAt: at })
        }
      }
      res.json(view(row))
    } catch (e) {
      fail(res, e, 'read')
    }
  })

  app.post('/api/schedules/bridge', auth, guard, async (req, res) => {
    const reg = parseRegistration(req.body)
    if (!reg) return void res.status(400).json({ error: 'invalid_bridge', code: 'invalid_bridge' })
    try {
      const a = authed(req)
      res.setHeader('Cache-Control', 'private, no-store')
      const at = now()
      let code: BridgeCode | null = null
      const ver = checkScriptVersion(reg.scriptVersion, minVersion)
      if (!ver.ok) code = ver.code
      if (!code) {
        const c = await checkJob(a.email, reg.jobId)
        if (c.kind === 'transient') return void res.status(503).json({ error: 'jobs_unavailable', code: 'jobs_unavailable' })
        if (c.kind === 'broken') code = c.code
      }
      if (!code) {
        const v = verifyAcl(reg.acl)
        if (!v.ok) code = v.code
      }
      const row: BridgeRow = { jobId: reg.jobId, scriptVersion: reg.scriptVersion, state: code ? 'broken' : 'active', code, verifiedAt: at, registeredAt: at }
      await store.upsert(a.email, a.token, row)
      res.json(view(row))
    } catch (e) {
      fail(res, e, 'register')
    }
  })

  app.delete('/api/schedules/bridge', auth, guard, async (req, res) => {
    try {
      const a = authed(req)
      res.setHeader('Cache-Control', 'private, no-store')
      await store.remove(a.email, a.token)
      res.json(view(null))
    } catch (e) {
      fail(res, e, 'remove')
    }
  })

  // POST /api/schedules/fire (design 5.4, 14.1): called by the bridge job AS THE USER (an exchanged token, audience = this app). The identity is the proxy's;
  // the dispatch must be the caller's own, and anyone else's is indistinguishable from none (404). The turns then run as that user, one chat per run.
  app.post('/api/schedules/fire', auth, guard, async (req, res) => {
    const dispatchId = (req.body as { dispatchId?: unknown } | undefined)?.dispatchId
    if (typeof dispatchId !== 'string' || !DISPATCH_ID.test(dispatchId)) return void res.status(400).json({ error: 'invalid_dispatch', code: 'invalid_dispatch' })
    const f = deps.fire ?? getFireDeps()
    if (!f) return void res.status(503).json({ error: 'schedules_unavailable', code: 'schedules_unavailable' })
    try {
      const a = authed(req)
      res.setHeader('Cache-Control', 'private, no-store')
      const r = await f.claim(a.email, a.token, dispatchId)
      switch (r.kind) {
        case 'not_found':
          return void res.status(404).json({ error: 'not_found', code: 'not_found' })
        case 'not_dispatched':
          return void res.status(409).json({ error: 'not_dispatched', code: 'not_dispatched' })
        case 'gone':
          return void res.status(410).json({ error: 'dispatch_expired', code: 'dispatch_expired' })
        case 'already':
          return void res.status(200).json({ status: 'already_started' })
        case 'started':
          // the fire arrived: no watchdog, and the bridge works (the degraded streak is over)
          f.watchdog.fired(dispatchId)
          f.degraded.recordSuccess()
          f.start({ ownerEmail: a.email, token: a.token, runs: r.runs })
          return void res.status(202).json({ status: 'started', started: r.runs.length })
      }
    } catch (e) {
      fail(res, e, 'fire')
    }
  })
}
