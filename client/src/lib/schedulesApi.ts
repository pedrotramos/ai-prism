// The owner's schedules API (server/domains/schedules/routes/schedules.ts). Every call is as the signed-in user; a refusal throws ScheduleApiError(code).
import type { Cadence } from './scheduleUi.ts'

export interface ScheduleItem {
  id: string
  name: string
  prompt: string
  language: string | null
  cadence: Cadence
  status: string
  disabledReason: string | null
  nextRunAt: string | null
  lastRunAt: string | null
  lastRunStatus: string | null
  /** the fixed reason code of a failed last run, and the chat of the last run (null when there is none) */
  lastRunErrorCode?: string | null
  lastRunSessionId?: string | null
  runCount: number
  unread: number
}
export interface RunItem {
  id: string
  slotAt: string
  trigger: string
  status: string
  errorCode: string | null
  sessionId: string | null
  finishedAt: string | null
  unread: boolean
}
export class ScheduleApiError extends Error {
  status: number
  code: string
  constructor(status: number, code: string) {
    super(`HTTP ${status} ${code}`)
    this.status = status
    this.code = code
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/api/schedules${path}`, { method, headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  const j = (await r.json().catch(() => ({}))) as { code?: string }
  if (!r.ok) throw new ScheduleApiError(r.status, j.code ?? 'error')
  return j as T
}

export const schedulesApi = {
  list: async () => (await call<{ schedules: ScheduleItem[] }>('GET', '')).schedules,
  runs: async (id: string) => (await call<{ runs: RunItem[] }>('GET', `/${id}/runs`)).runs,
  pause: (id: string) => call<unknown>('POST', `/${id}/pause`),
  resume: (id: string) => call<unknown>('POST', `/${id}/resume`),
  remove: (id: string) => call<unknown>('DELETE', `/${id}`),
  runNow: (id: string) => call<unknown>('POST', `/${id}/run`),
  edit: async (id: string, patch: { name?: string; prompt?: string; cadence?: Cadence }) => (await call<{ schedule: ScheduleItem }>('PATCH', `/${id}`, patch)).schedule,
  opened: (sessionId: string) => call<unknown>('POST', '/opened', { sessionId }),
  unread: async () => (await call<{ sessionIds: string[]; count: number }>('GET', '/unread')).sessionIds,
}
