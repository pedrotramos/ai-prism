// Scheduled tasks, the activation state machine (design-schedules-jobs.md 7.1 D60/D63, 14.2). Pure: classifyBridge maps a
// GET /api/schedules/bridge answer to the one state the UI shows, and createBridgePoller is the watch that runs while the activation
// dialog is open (every 5 s, at most 5 min). The clock and the fetch are injected, so the tests count requests, not wall time.

export type BridgeCode =
  | 'not_run_as_owner' | 'sp_permission_too_broad' | 'sp_permission_missing' | 'script_outside_home' | 'script_outdated'
  | 'owner_inactive' | 'bridge_missing' | 'serverless_unavailable' | 'bridge_unverified'

/** GET /api/schedules/bridge (server/routes/schedules.ts). `pending` is in the design's sketch and tolerated; T2 ships none|active|broken. */
export interface BridgeView {
  state: 'none' | 'pending' | 'active' | 'broken'
  code?: BridgeCode
  capability: 'ok' | 'feature_off' | 'admin_off'
  degraded: boolean
  activateUrl: string | null
  jobId?: number
  scriptVersion?: number
  verifiedAt?: string
  jobTags?: Record<string, string>
  minVersion?: number
  appName?: string
}

export type ActivationUi =
  | { kind: 'feature_off' }
  | { kind: 'admin_off' }
  | { kind: 'not_activated'; degraded: boolean }
  | { kind: 'active'; degraded: boolean }
  | { kind: 'broken'; code: string; degraded: boolean }
  | { kind: 'unavailable' }

/** What a broken bridge asks of the user: activate again, or the administrator. Unlisted codes read as 'reactivate'. */
export const BROKEN_COPY: Record<string, 'reactivate' | 'contact_admin' | 'unavailable'> = {
  bridge_missing: 'reactivate',
  owner_inactive: 'reactivate',
  sp_permission_missing: 'reactivate',
  script_outdated: 'reactivate',
  bridge_unverified: 'reactivate',
  unknown: 'reactivate',
  not_run_as_owner: 'contact_admin',
  sp_permission_too_broad: 'contact_admin',
  script_outside_home: 'contact_admin',
  serverless_unavailable: 'contact_admin',
}

export interface FetchFailure {
  status?: number
  code?: string
}

export function classifyBridge(view: BridgeView | null, failure?: FetchFailure): ActivationUi {
  if (!view) return failure?.status === 404 && failure.code === 'schedules_disabled' ? { kind: 'feature_off' } : { kind: 'unavailable' }
  // an off capability wins over whatever state a stale row still says
  if (view.capability === 'feature_off') return { kind: 'feature_off' }
  if (view.capability === 'admin_off') return { kind: 'admin_off' }
  const degraded = view.degraded === true
  if (view.state === 'active') return { kind: 'active', degraded }
  if (view.state === 'broken') return { kind: 'broken', code: view.code ?? 'unknown', degraded }
  return { kind: 'not_activated', degraded }
}

export const POLL_MS = 5000
export const POLL_MAX_MS = 5 * 60_000

export interface BridgePollerDeps {
  fetchState: () => Promise<BridgeView>
  onState: (v: BridgeView) => void
  onTimeout: () => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (h: unknown) => void
}

/** start(): one request now, then one every 5 s until the bridge is active (or the feature is off), stop() is called, or 5 min pass
 *  (onTimeout once). A failed request is skipped, not fatal. stop() cancels the pending timer and ignores any answer in flight. */
export function createBridgePoller(d: BridgePollerDeps) {
  const now = d.now ?? Date.now
  const setTimer = d.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = d.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
  let run = 0
  let handle: unknown = null
  let startedAt = 0
  let running = false

  const stop = () => {
    running = false
    run++
    if (handle !== null) clearTimer(handle)
    handle = null
  }

  async function tick(mine: number) {
    handle = null
    let v: BridgeView | null = null
    try {
      v = await d.fetchState()
    } catch {
      v = null
    }
    if (mine !== run) return
    if (v) {
      d.onState(v)
      if (v.state === 'active' || v.capability !== 'ok') return stop()
    }
    if (now() - startedAt + POLL_MS > POLL_MAX_MS) {
      stop()
      d.onTimeout()
      return
    }
    handle = setTimer(() => void tick(mine), POLL_MS)
  }

  return {
    start() {
      if (running) return
      running = true
      startedAt = now()
      void tick(++run)
    },
    stop,
  }
}
