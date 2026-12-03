// Calls to /api/shares. Like projectsApi and artifactsApi it keeps the HTTP status, the server's code and Retry-After (the shared helpers
// in api.ts drop them), because the dialog tells a 409 from a 503 and honours the retry delay.
import { previewUrl, retryAfterSeconds } from './shareLogic.ts'
import type { LiveRole, Preview, Recipient, ShareSummary, Source } from './shareLogic.ts'

export class ShareApiError extends Error {
  declare status: number
  declare code: string | null
  declare retryAfter: number | null
  constructor(status: number, code?: string | null, retryAfter?: number | null) {
    super(code || `HTTP ${status}`)
    this.name = 'ShareApiError'
    this.status = status
    this.code = code || null
    this.retryAfter = retryAfter ?? null
  }
}

async function call<T>(method: string, url: string, json?: unknown): Promise<T> {
  let r: Response
  try {
    r = await fetch(url, { method, headers: json !== undefined ? { 'Content-Type': 'application/json' } : undefined, body: json !== undefined ? JSON.stringify(json) : undefined })
  } catch {
    throw new ShareApiError(0, 'network')
  }
  if (!r.ok) {
    const body = await r.json().catch(() => ({}))
    throw new ShareApiError(r.status, body?.error, retryAfterSeconds(r.headers.get('Retry-After')))
  }
  if (r.status === 204) return undefined as T
  return r.json()
}

const enc = encodeURIComponent
export interface RecipientRow extends Recipient {
  role: LiveRole
  addedBy?: string
  addedAt?: string
}
export interface CreatedShare {
  token: string
  expiresAt: string | null
}
export interface SnapshotView {
  messages: { role: string; content: string; sentBy: string | null; createdAt: string | null; toolCalls?: { name: string; label: string | null; status: string | null }[] }[]
  artifacts: { kind: string; id: string; title: string; body: { markdown?: string; slides?: unknown[]; spec?: unknown } | null }[]
  images?: string[]
}
export interface ReceivedShare {
  mode: 'snapshot' | 'live'
  kind?: 'chat' | 'artifact'
  title?: string
  owner?: string
  createdAt?: string
  expiresAt?: string | null
  myRole?: string
  snapshot?: SnapshotView
  /** live: the chat to open, or the artifact it points at (SH7 body of GET /api/shares/:token) */
  sessionId?: string
  artifact?: { kind: string; id: string }
}
// metadata only (arch review #10): no title, no token, never content
export interface AdminShareRow {
  id: string
  mode: 'snapshot' | 'live'
  kind: 'chat' | 'artifact'
  artifactKind: string | null
  createdBy: string
  createdAt: string
  expiresAt: string | null
  recipients: number
}

export const shareApi = {
  preview: (source: Source) => call<Preview>('GET', previewUrl(source)),
  create: (body: unknown) => call<CreatedShare>('POST', '/api/shares', body),
  listOut: (sourceKind?: 'chat' | 'artifact') => call<{ items: ShareSummary[]; nextCursor: string | null }>('GET', `/api/shares?direction=out${sourceKind ? `&sourceKind=${sourceKind}` : ''}`),
  recipients: (token: string) => call<RecipientRow[]>('GET', `/api/shares/${enc(token)}/recipients`),
  addRecipient: (token: string, r: Recipient) => call<unknown>('POST', `/api/shares/${enc(token)}/recipients`, { kind: r.kind, principal: r.principal, ...(r.role ? { role: r.role } : {}) }),
  setRecipientRole: (token: string, r: Recipient, role: LiveRole) => call<unknown>('PATCH', `/api/shares/${enc(token)}/recipients/${enc(r.kind)}/${enc(r.principal)}`, { role }),
  listIn: (sourceKind?: 'chat' | 'artifact') => call<{ items: ShareSummary[]; nextCursor: string | null }>('GET', `/api/shares?direction=in${sourceKind ? `&sourceKind=${sourceKind}` : ''}`),
  removeRecipient: (token: string, r: Recipient) => call<void>('DELETE', `/api/shares/${enc(token)}/recipients/${enc(r.kind)}/${enc(r.principal)}`),
  setExpiry: (token: string, expiresIn: { value: number; unit: 'hours' | 'days' } | null) => call<{ expiresAt: string | null }>('PATCH', `/api/shares/${enc(token)}`, { expiresIn }),
  revoke: (token: string) => call<void>('DELETE', `/api/shares/${enc(token)}`),
  read: (token: string) => call<ReceivedShare>('GET', `/api/shares/${enc(token)}`),
  fork: (token: string) => call<{ sessionId?: string; artifact?: { kind: string; id: string } }>('POST', `/api/shares/${enc(token)}/fork`),
  imageUrl: (token: string, id: string) => `/api/shares/${enc(token)}/images/${enc(id)}`,
  chatSnapshots: (url: string) => call<{ count: number }>('GET', url),
  adminList: (cursor?: string | null) => call<{ items: AdminShareRow[]; nextCursor: string | null }>('GET', `/api/admin/shares?limit=25${cursor ? `&cursor=${enc(cursor)}` : ''}`),
  adminRevoke: (id: string) => call<void>('DELETE', `/api/admin/shares/${enc(id)}`),
}
