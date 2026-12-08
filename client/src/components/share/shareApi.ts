// Calls to /api/shares. Like projectsApi and artifactsApi it keeps the HTTP status, the server's code and Retry-After (the shared helpers
// in api.ts drop them), because the dialog tells a 409 from a 503 and honours the retry delay.
import { previewUrl, retryAfterSeconds } from './shareLogic.ts'
import type { AdminShareRow } from '../../../../shared/observability.ts'
import { sharesQuery } from '../../lib/observabilityUi.ts'
import type { LiveRole, Preview, ReceivedAccess, Recipient, ShareSummary, Source } from './shareLogic.ts'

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

async function call<T>(method: string, url: string, json?: unknown, signal?: AbortSignal): Promise<T> {
  let r: Response
  try {
    r = await fetch(url, { method, signal, headers: json !== undefined ? { 'Content-Type': 'application/json' } : undefined, body: json !== undefined ? JSON.stringify(json) : undefined })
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
/** One version of an artifact, as the versions API lists it (metadata only). */
export interface VersionMeta {
  versionNo: number
  title: string
  source: string
  createdBy: string
  createdAt: string
  sealed: boolean
  review: string
  baseVersionNo: number | null
  bytes: number
}
/** One version with its content: deck { slides, meta }, spreadsheet { spec }, document { markdown }. */
export interface VersionFull extends VersionMeta {
  kind: 'deck' | 'spreadsheet' | 'document'
  artifactId: string
  content: { slides?: unknown[]; meta?: unknown; spec?: { sheets?: unknown[] } & Record<string, unknown>; markdown?: string } | null
}
export interface ReceivedShare {
  /** versioning-v5: what the share grants; `versions` carries the listed versions instead of a snapshot */
  access?: ReceivedAccess
  versions?: VersionMeta[]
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
/** The admin rows are the Observability Center's (shared/observability.ts): metadata only, never a title, a token or content. */
export type { AdminShareRow } from '../../../../shared/observability.ts'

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
  fork: (token: string, versionNo?: number) => call<{ sessionId?: string; artifact?: { kind: string; id: string } }>('POST', `/api/shares/${enc(token)}/fork`, versionNo === undefined ? undefined : { versionNo }),
  /** versioning-v5: the versions a `versions` share lists, one of them, and the exports of one (a deck's is a POST of the paint-ops) */
  version: (token: string, n: number) => call<VersionFull>('GET', `/api/shares/${enc(token)}/versions/${n}`),
  versionExportUrl: (token: string, n: number, format?: string) => `/api/shares/${enc(token)}/versions/${n}/export${format ? `?format=${enc(format)}` : ''}`,
  exportDeckVersion: async (token: string, n: number, slides: unknown, embedFonts: boolean): Promise<Blob> => {
    let r: Response
    try {
      r = await fetch(`/api/shares/${enc(token)}/versions/${n}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slides, embedFonts }) })
    } catch {
      throw new ShareApiError(0, 'network')
    }
    if (!r.ok) throw new ShareApiError(r.status, (await r.json().catch(() => ({})))?.error)
    return r.blob()
  },
  /** the sharer's side: the versions of an artifact she may pick, and the revision a legacy artifact's v1 is written against */
  artifactVersions: (kind: string, id: string) => call<{ items: VersionMeta[]; draft: boolean }>('GET', `/api/artifacts/${enc(kind)}/${enc(id)}/versions`),
  artifactState: (kind: string, id: string) => call<{ revision: number; versionNo: number; draft: boolean }>('GET', `/api/artifacts/${enc(kind)}/${enc(id)}/state`),
  imageUrl: (token: string, id: string) => `/api/shares/${enc(token)}/images/${enc(id)}`,
  chatSnapshots: (url: string) => call<{ count: number }>('GET', url),
  /** Admin: every share of the workspace as metadata (GET /api/admin/shares), filtered and keyset-paged. */
  adminList: (q: { status?: string; owner?: string; cursor?: string | null }, signal?: AbortSignal) =>
    call<{ items: AdminShareRow[]; nextCursor: string | null }>('GET', `/api/admin/shares?${sharesQuery(q)}`, undefined, signal),
  /** Admin: revoke a share with a reason (1..500); the owner is notified and the audit row is written by the server. */
  adminRevoke: (id: string, reason: string) => call<void>('POST', `/api/admin/shares/${enc(id)}/revoke`, { reason }),
}
