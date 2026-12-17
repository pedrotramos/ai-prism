// Calls to /api/admin/schedules* and /api/admin/schedule-owners* (sched-t7). A failure keeps the HTTP status and ONE stable code; free text from a server is never
// kept, so a screen only shows what the i18n catalogs say for the code (schedAdmin.errors.*).
export class AdminSchedulesApiError extends Error {
  declare status: number
  declare code: string
  constructor(status: number, code: string) {
    super(code)
    this.name = 'AdminSchedulesApiError'
    this.status = status
    this.code = code
  }
}

export type ScheduleFrequency = 'hourly' | 'daily' | 'weekly' | 'monthly'
export interface ScheduleEnvelopeSettings {
  enabled: boolean
  maxRunCostUsd: number
  maxPerUser: number
  minFrequency: ScheduleFrequency
  ranges: { maxRunCostUsd: [number, number]; maxPerUser: [number, number] }
  frequencies: ScheduleFrequency[]
  /** SCHEDULES_ENABLED on the deployment */
  featureFlag: boolean
  /** why schedules cannot run yet (sched-k4 D2): booleans only; absent from an older server */
  readiness?: { integration: boolean; keyStore: boolean; ready: boolean }
  /** the key-store probe was too slow for a verdict (sched-k6): shown as a neutral "still checking" note */
  readinessSlow?: boolean
}
/** The allowlisted row of the admin list: metadata only, never the text of a schedule. */
export interface AdminScheduleRow {
  id: string
  ownerEmail: string
  frequency: string
  cadenceLabel: string
  status: 'active' | 'paused_user' | 'paused_admin' | 'paused_system'
  pausedBy: 'admin' | 'user' | 'system' | null
  pausedReason: string | null
  pausedAt: string | null
  disabledReason: string | null
  toolNames: string[]
  model: string | null
  createdAt: string
  nextRunAt: string | null
  lastRunAt: string | null
  lastRunStatus: string | null
  /** the error CODE of the latest finished run (a code, never text), or null */
  lastErrorCode: string | null
  runCount: number
  avgCostUsd: number | null
  totalCostUsd: number
  consecutiveFailures: number
  ownerLastAccessedAt: string | null
  bridgeState: 'active' | 'broken' | 'pending' | 'none'
  bridgeCode: string | null
}
export interface AdminSchedulePage {
  items: AdminScheduleRow[]
  nextCursor: string | null
}

const CODE = /^[a-z][a-z0-9_]{0,63}$/

async function call<T>(method: string, url: string, json?: unknown): Promise<T> {
  let r: Response
  try {
    r = await fetch(url, { method, headers: json !== undefined ? { 'Content-Type': 'application/json' } : undefined, body: json !== undefined ? JSON.stringify(json) : undefined })
  } catch {
    throw new AdminSchedulesApiError(0, 'network')
  }
  const body = await r.json().catch(() => ({}))
  if (!r.ok) {
    const raw = typeof body?.code === 'string' ? body.code : typeof body?.error === 'string' ? body.error : ''
    throw new AdminSchedulesApiError(r.status, CODE.test(raw) ? raw : 'internal_error')
  }
  return body as T
}

export const adminSchedulesApi = {
  settings: () => call<ScheduleEnvelopeSettings>('GET', '/api/admin/schedules/settings'),
  saveSettings: (patch: Partial<Pick<ScheduleEnvelopeSettings, 'enabled' | 'maxRunCostUsd' | 'maxPerUser' | 'minFrequency'>>) => call<ScheduleEnvelopeSettings>('PUT', '/api/admin/schedules/settings', patch),
  list: (o: { status?: string; owner?: string; cursor?: string } = {}) => {
    const q = new URLSearchParams()
    for (const [k, v] of Object.entries(o)) if (v) q.set(k, v)
    const s = q.toString()
    return call<AdminSchedulePage>('GET', `/api/admin/schedules${s ? `?${s}` : ''}`)
  },
  pause: (id: string, reason: string) => call<{ ok: true }>('POST', `/api/admin/schedules/${encodeURIComponent(id)}/pause`, { reason }),
  resume: (id: string) => call<{ ok: true }>('POST', `/api/admin/schedules/${encodeURIComponent(id)}/resume`, {}),
  pauseOwner: (owner: string, reason: string) => call<{ changed: number }>('POST', '/api/admin/schedule-owners/pause', { owner, reason }),
  resumeOwner: (owner: string) => call<{ changed: number }>('POST', '/api/admin/schedule-owners/resume', { owner }),
}
