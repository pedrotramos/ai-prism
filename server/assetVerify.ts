// Verifies the assets Genie One named, with the USER's token against DATABRICKS_HOST only (the same rule as apiFetch in
// server/domains/genie/genie.ts). One GET per asset: it both types a UC asset (table_type) and proves the user can see it (a 403/404
// means the name stays but no link is made). Bounded (4 in parallel, 2.5 s per GET, 3 s overall) and it never throws:
// a slow or degraded workspace only means fewer links. Only table_type and title are read: a table comment or a space
// description is user-authored text and must never reach the model this way. Design: A.4 "Verifier".

import type { GenieAssetRefs } from './domains/genie/genieProvenance.ts'
import { sanitizeLabel } from './domains/chat/toolMetadata.ts'
import { workspaceHostOf } from './domains/chat/citations.ts'

export type VerifiedTable = { fullName: string; kind: 'uc-table' | 'uc-view' | 'uc-metric-view'; visible: boolean }
export type VerifiedAgent = { spaceId: string; title: string; visible: boolean }
export interface VerifyResult {
  tables: VerifiedTable[]
  agents: VerifiedAgent[]
  failed: number
  ms: number
}

/** the verifier's request budget per Genie call (design A.4: at most 10) */
export const MAX_GETS = 10

const TABLE_KIND = (tableType: unknown): VerifiedTable['kind'] => (tableType === 'METRIC_VIEW' ? 'uc-metric-view' : tableType === 'VIEW' ? 'uc-view' : 'uc-table')

export async function verifyAssets(
  token: string,
  refs: Pick<GenieAssetRefs, 'agents' | 'tables'>,
  opts: { signal?: AbortSignal; timeoutMs?: number; deadlineMs?: number; concurrency?: number; fetchImpl?: typeof fetch; host?: string } = {}
): Promise<VerifyResult> {
  const t0 = Date.now()
  const tables: VerifiedTable[] = refs.tables.map((fullName) => ({ fullName, kind: 'uc-table', visible: false }))
  const agents: VerifiedAgent[] = refs.agents.map((a) => ({ spaceId: a.spaceId, title: a.linkText, visible: false }))
  const out: VerifyResult = { tables, agents, failed: 0, ms: 0 }
  try {
    const host = opts.host !== undefined ? opts.host : workspaceHostOf()
    if (!host || !token) return { ...out, ms: Date.now() - t0 }
    const fetchImpl = opts.fetchImpl ?? fetch
    const timeoutMs = opts.timeoutMs ?? 2500
    const concurrency = Math.max(1, opts.concurrency ?? 4)
    const overall = new AbortController()
    const deadline = setTimeout(() => overall.abort(), opts.deadlineMs ?? 3000)
    const onOuterAbort = () => overall.abort()
    if (opts.signal?.aborted) overall.abort()
    else opts.signal?.addEventListener('abort', onOuterAbort, { once: true })

    const get = async (path: string): Promise<{ status: number; body: Record<string, unknown> | null } | null> => {
      if (overall.signal.aborted) return null
      const per = new AbortController()
      const kill = () => per.abort()
      overall.signal.addEventListener('abort', kill, { once: true })
      const timer = setTimeout(kill, timeoutMs)
      try {
        // redirect: 'manual' so the token can never follow a redirect off the workspace host
        const res = await fetchImpl(`https://${host}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: per.signal, redirect: 'manual' })
        let body: Record<string, unknown> | null = null
        if (res.status === 200) body = ((await res.json().catch(() => null)) as Record<string, unknown> | null) ?? null
        return { status: res.status, body }
      } catch {
        return null
      } finally {
        clearTimeout(timer)
        overall.signal.removeEventListener('abort', kill)
      }
    }

    // at most MAX_GETS requests per call, agents first (a routed agent is the headline source); the rest stay named, never linked
    let budget = MAX_GETS
    const take = <T,>(list: T[]): T[] => {
      const got = list.slice(0, budget)
      budget -= got.length
      return got
    }
    const agentJobs = take(agents)
    const tableJobs = take(tables)
    const jobs: Array<() => Promise<void>> = [
      ...agentJobs.map((a) => async () => {
        const r = await get(`/api/2.0/genie/spaces/${encodeURIComponent(a.spaceId)}`)
        if (!r) out.failed++
        else if (r.status === 200) {
          a.visible = true
          const title = typeof r.body?.title === 'string' ? sanitizeLabel(r.body.title, 120) : ''
          if (title) a.title = title
        } else if (r.status !== 403 && r.status !== 404) out.failed++
      }),
      ...tableJobs.map((t) => async () => {
        const r = await get(`/api/2.1/unity-catalog/tables/${encodeURIComponent(t.fullName)}?include_browse=false`)
        if (!r) out.failed++
        else if (r.status === 200) Object.assign(t, { visible: true, kind: TABLE_KIND(r.body?.table_type) })
        else if (r.status !== 403 && r.status !== 404) out.failed++
      }),
    ]
    let next = 0
    const worker = async () => {
      while (next < jobs.length) {
        const job = jobs[next++]!
        if (overall.signal.aborted) {
          out.failed++ // asked for, never answered
          continue
        }
        await job().catch(() => { out.failed++ })
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker))
    clearTimeout(deadline)
    opts.signal?.removeEventListener('abort', onOuterAbort)
  } catch {
    // never throws: what was confirmed so far stands
  }
  return { ...out, ms: Date.now() - t0 }
}
