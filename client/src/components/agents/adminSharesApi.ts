// The admin queue's calls (server/domains/agents/routes/adminAgentShares.ts). One error type with the stable `code`; the panel decides by code, never by text.
export class AdminSharesError extends Error {
  status: number
  code: string
  constructor(status: number, code: string) {
    super(code || `HTTP ${status}`)
    this.status = status
    this.code = code
  }
}
export interface Connector {
  kind: string
  target: string | null
  sends: boolean
}
export interface ShareRequestItem {
  id: number
  agentId: number
  agentName: string
  ownerLabel: string
  version: number
  versionHash: string
  scope: 'workspace' | 'account' | string
  note: string | null
  createdAt: number | string
  connectors: Connector[]
}
export interface ShareRequestDetail extends ShareRequestItem {
  status: string
  graph: unknown
}

async function call<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await fetch(url, { method, signal, ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) })
  if (!r.ok) {
    const p = (await r.json().catch(() => ({}))) as { code?: unknown; error?: unknown }
    throw new AdminSharesError(r.status, typeof p.code === 'string' ? p.code : typeof p.error === 'string' ? p.error : '')
  }
  return r.json() as Promise<T>
}
const base = '/api/admin/agent-share-requests'

export const adminSharesApi = {
  list: (status = 'pending', signal?: AbortSignal) => call<{ requests: ShareRequestItem[] }>('GET', `${base}?status=${encodeURIComponent(status)}`, undefined, signal),
  detail: (id: number, signal?: AbortSignal) => call<ShareRequestDetail>('GET', `${base}/${id}`, undefined, signal),
  approve: (id: number, expectedHash: string, reason?: string | null) => call<{ status: string }>('POST', `${base}/${id}/approve`, { expectedHash, ...(reason ? { reason } : {}) }),
  reject: (id: number, reason: string) => call<{ status: string }>('POST', `${base}/${id}/reject`, { reason }),
  revoke: (id: number, reason: string) => call<{ status: string }>('POST', `${base}/${id}/revoke`, { reason }),
}
