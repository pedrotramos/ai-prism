import { sseData } from '../../../../shared/sse.ts'
import type { Graph, GraphError } from '../../../../shared/agentGraph.ts'
import type { NodeCatalog } from './studioLogic.ts'
import type { BroadRequest } from './shareLogic.ts'

// The Studio's calls to /api/studio-agents (server/domains/agents/routes/studioAgents.ts). One error type for every failure, with the HTTP status, the stable
// `code` and the graph errors of a 422, so the screen decides by code and never by message text.

export class StudioApiError extends Error {
  status: number
  code: string
  errors: GraphError[]
  constructor(status: number, code: string, errors: GraphError[] = []) {
    super(code || `HTTP ${status}`)
    this.status = status
    this.code = code
    this.errors = errors
  }
}

async function failure(r: Response): Promise<StudioApiError> {
  const p = (await r.json().catch(() => ({}))) as { code?: unknown; error?: unknown; errors?: unknown }
  return new StudioApiError(r.status, typeof p.code === 'string' ? p.code : typeof p.error === 'string' ? p.error : '', Array.isArray(p.errors) ? (p.errors as GraphError[]) : [])
}

async function call<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await fetch(url, { method, signal, ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) })
  if (!r.ok) throw await failure(r)
  if (r.status === 204) return undefined as T
  return r.json() as Promise<T>
}

export interface AgentDetail {
  agent: { key: string; name: string; description: string; icon?: string; publishedVersion?: number }
  access: 'owner' | 'editor'
  draftGraph: Graph
  /** the owner's people and groups (an editor's response has none) */
  members?: { kind: 'user' | 'group'; principal: string; role: 'editor' | 'user' }[]
  /** the metadata revision (PATCH) */
  revision: number
  /** the newest saved version, 0 when none: the `baseVersion` of the next save */
  latestVersion: number
  publishedVersion: number | null
}
export interface VersionRow {
  version: number
  graphHash: string
  createdBy?: string
  createdAt: string
}
export interface RunEvent {
  type: string
  [k: string]: unknown
}

const base = (id: number | string) => `/api/studio-agents/${encodeURIComponent(String(id))}`

export const studioApi = {
  catalog: (signal?: AbortSignal) => call<NodeCatalog>('GET', '/api/studio-agents/node-catalog', undefined, signal),
  validate: (graph: Graph, signal?: AbortSignal) => call<{ ok: boolean; errors: GraphError[] }>('POST', '/api/studio-agents/validate', { graph }, signal),
  create: (body: { name: string; description?: string }) => call<{ id: number }>('POST', '/api/studio-agents', body),
  get: (id: number | string, signal?: AbortSignal) => call<AgentDetail>('GET', base(id), undefined, signal),
  patch: (id: number | string, body: { name?: string; description?: string; revision: number }) =>
    call<{ id: number; name: string; description: string; revision: number; publishedVersion: number | null }>('PATCH', base(id), body),
  remove: (id: number | string) => call<void>('DELETE', base(id)),
  saveGraph: (id: number | string, graph: Graph, baseVersion: number) => call<{ version: number; hash: string }>('PUT', `${base(id)}/graph`, { graph, baseVersion }),
  versions: (id: number | string) => call<{ versions: VersionRow[]; publishedVersion?: number | null }>('GET', `${base(id)}/versions`),
  version: (id: number | string, v: number) => call<{ version: number; graph: Graph; graphHash: string; createdAt: string }>('GET', `${base(id)}/versions/${v}`),
  publish: (id: number | string, version: number) => call<{ publishedVersion: number; hash: string }>('POST', `${base(id)}/publish`, { version }),
  approve: (runId: number, decision: 'approve' | 'reject', stepId?: string) => call<{ ok: boolean }>('POST', `/api/studio-agent-runs/${runId}/approval`, { decision, ...(stepId ? { stepId } : {}) }),
  members: (id: number | string, members: { kind: 'user' | 'group'; principal: string; role: 'editor' | 'user' }[]) =>
    call<{ members: { kind: 'user' | 'group'; principal: string; role: 'editor' | 'user' }[] }>('PUT', `${base(id)}/members`, { members }),
  broadList: (id: number | string, signal?: AbortSignal) => call<{ requests: BroadRequest[] }>('GET', `${base(id)}/broad-share-requests`, undefined, signal),
  broadRequest: (id: number | string, body: { version: number; scope: 'workspace' | 'account'; note?: string }) => call<{ requestId: number }>('POST', `${base(id)}/broad-share-requests`, body),
  /** withdraws a pending request or unshares an approved one (the same DELETE) */
  broadWithdraw: (id: number | string, rid: number) => call<void>('DELETE', `${base(id)}/broad-share-requests/${rid}`),
  /** copies the version the caller may read; the copy is private to the caller */
  duplicate: (id: number | string) => call<{ id: number }>('POST', `${base(id)}/duplicate`, {}),
  cancel: (runId: number) => call<{ ok: boolean }>('POST', `/api/studio-agent-runs/${runId}/cancel`, {}),

  /** Runs the agent and calls `onEvent` for each SSE frame (run.start, step.start, step.end, awaiting_approval, token, run.end). Resolves when the stream ends. */
  async run(id: number | string, body: { input: string; version?: number; lang?: string }, onEvent: (e: RunEvent) => void, signal?: AbortSignal): Promise<void> {
    const r = await fetch(`${base(id)}/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal })
    if (!r.ok || !r.body) throw await failure(r)
    const reader = r.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let i: number
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const data = sseData(block)
        if (data === null) continue
        try {
          const ev = JSON.parse(data) as RunEvent
          if (ev && typeof ev.type === 'string') onEvent(ev)
        } catch {
          /* a frame that is not JSON is skipped */
        }
      }
    }
  },
}
