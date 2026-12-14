// The app service principal's view of a user's bridge job. It holds CAN_MANAGE_RUN only, so the one thing the app reads is
// jobs/get. This client has NO write verb on purpose: the app never creates, edits or deletes a bridge job (the dispatcher of
// T3 adds `runNow` in its own module, which is the only thing a CAN_MANAGE_RUN grant allows besides reading).
import { appServiceToken } from '../db.ts'
import { workspaceHost } from '../authz.ts'
import type { JobSnapshot } from './bridgeVerify.ts'

export interface SpJobs {
  /** status is the HTTP status of jobs/get (0 when the call itself failed); job only on 200 */
  getJob(jobId: number): Promise<{ status: number; job?: JobSnapshot }>
}

export interface SpJobsDeps {
  token?: () => Promise<string | null>
  host?: () => string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export function createSpJobs(deps: SpJobsDeps = {}): SpJobs {
  const token = deps.token ?? appServiceToken
  const host = deps.host ?? workspaceHost
  const doFetch = deps.fetchImpl ?? fetch
  return {
    async getJob(jobId) {
      if (!Number.isSafeInteger(jobId) || jobId <= 0) return { status: 400 }
      try {
        const t = await token()
        if (!t) return { status: 0 }
        const r = await doFetch(`${host()}/api/2.2/jobs/get?job_id=${jobId}`, {
          headers: { authorization: `Bearer ${t}` },
          signal: AbortSignal.timeout(deps.timeoutMs ?? 10_000),
        })
        if (r.status !== 200) return { status: r.status }
        return { status: 200, job: (await r.json()) as JobSnapshot }
      } catch {
        return { status: 0 }
      }
    },
  }
}

let shared: SpJobs | null = null
export const defaultSpJobs = (): SpJobs => (shared ??= createSpJobs())
