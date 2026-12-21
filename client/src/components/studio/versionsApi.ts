// versioning-v4: the client of the versions API (server/domains/artifacts/routes/artifactVersions.ts). One place that:
//  - sends Accept-Language on every call, so error bodies come back in the UI language;
//  - sends the revision a write is based on as an If-Match header (never a blind write: with no known revision it refuses before the network);
//  - sorts a refusal: 409 conflict (the existing conflict dialog), 409 busy (the lock; phase and retryAfterMs), 428 (a client bug: logged, never retried);
//  - exports a deck version from paint-ops the CALLER extracted off that version's rendered slides: this module never reads a head.
import type { ArtifactState, ArtifactVersion, ArtifactVersionsPage, VersionWriteResponse, VersionedKind } from '../../../../shared/artifactVersions.ts'

export interface VersionApiError extends Error {
  status?: number
  code?: string
  conflict?: boolean
  /** the artifact's current revision, on a 409 conflict */
  revision?: number
  busy?: boolean
  phase?: 'generating' | 'reviewing'
  retryAfterMs?: number
}

interface Deps {
  fetch?: typeof fetch
  lang: () => string
  log?: (...args: unknown[]) => void
}

const base = (kind: VersionedKind, id: string | number) => `/api/artifacts/${kind}/${id}`

function clientError(code: string, message: string): VersionApiError {
  return Object.assign(new Error(message), { code })
}

export function createVersionsApi({ fetch: f = (...a) => globalThis.fetch(...a), lang, log = (...a) => console.warn(...a) }: Deps) {
  const headers = (extra: Record<string, string> = {}): Record<string, string> => ({ 'Accept-Language': lang(), ...extra })

  async function fail(r: Response, kind: VersionedKind): Promise<never> {
    const body = (await r.json().catch(() => null)) as { code?: string; message?: string; error?: string; phase?: string; retryAfterMs?: number; revision?: number } | null
    const err: VersionApiError = Object.assign(new Error(body?.message || body?.error || `HTTP ${r.status}`), { status: r.status, code: body?.code })
    if (r.status === 409 && body?.code === `${kind}_conflict`) {
      err.conflict = true
      if (typeof body.revision === 'number') err.revision = body.revision
    } else if (r.status === 409 && body?.code === `${kind}_busy`) {
      err.busy = true
      if (typeof body.retryAfterMs === 'number') err.retryAfterMs = body.retryAfterMs
      if (body.phase === 'generating' || body.phase === 'reviewing') err.phase = body.phase
    } else if (r.status === 428 || body?.code === 'export_slides_mismatch') {
      // a client bug (a write that named no base; ops that are not the version's): said once in the log, never retried
      log('versions api: client bug', { status: r.status, code: body?.code })
    }
    throw err
  }

  async function json<T>(kind: VersionedKind, url: string, init: RequestInit = {}): Promise<T> {
    const r = await f(url, { ...init, headers: headers((init.headers as Record<string, string>) || {}) })
    if (!r.ok) return fail(r, kind)
    return r.json() as Promise<T>
  }

  function needRevision(revision: number | null | undefined): number {
    if (!Number.isInteger(revision)) throw clientError('revision_unknown', 'no revision to base the write on')
    return revision as number
  }

  return {
    state: (kind: VersionedKind, id: string | number) => json<ArtifactState>(kind, `${base(kind, id)}/state`),
    list: (kind: VersionedKind, id: string | number, cursor?: string | null) =>
      json<ArtifactVersionsPage>(kind, `${base(kind, id)}/versions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`),
    get: (kind: VersionedKind, id: string | number, n: number) => json<ArtifactVersion>(kind, `${base(kind, id)}/versions/${n}`),
    /** "Save version": seals the draft as vN+1. */
    save: async (kind: VersionedKind, id: string | number, revision: number | null | undefined) =>
      json<VersionWriteResponse>(kind, `${base(kind, id)}/versions`, { method: 'POST', headers: { 'If-Match': String(needRevision(revision)) } }),
    restore: async (kind: VersionedKind, id: string | number, n: number, revision: number | null | undefined) =>
      json<VersionWriteResponse>(kind, `${base(kind, id)}/versions/${n}/restore`, { method: 'POST', headers: { 'If-Match': String(needRevision(revision)) } }),
    /**
     * Spreadsheet and document: GET (`format: 'md'` for markdown). Deck: POST of the paint-ops the caller extracted from the rendered version, with the
     * same `embedFonts` option as the head's export.
     */
    async exportVersion(kind: VersionedKind, id: string | number, n: number, opts: { format?: string; ops?: unknown[]; embedFonts?: boolean }): Promise<Blob> {
      const url = `${base(kind, id)}/versions/${n}/export`
      if (kind === 'deck') {
        if (!Array.isArray(opts.ops) || !opts.ops.length) throw clientError('ops_required', 'a deck version exports from the paint-ops of its own rendered slides')
        const r = await f(url, { method: 'POST', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify({ slides: opts.ops, embedFonts: opts.embedFonts === true }) })
        if (!r.ok) return fail(r, kind)
        return r.blob()
      }
      const r = await f(opts.format ? `${url}?format=${encodeURIComponent(opts.format)}` : url, { method: 'GET', headers: headers() })
      if (!r.ok) return fail(r, kind)
      return r.blob()
    },
  }
}
export type VersionsApi = ReturnType<typeof createVersionsApi>
