// Calls to /api/artifacts. Like projectsApi, it keeps the HTTP status and the server's code (the shared helpers drop the status),
// because the tab tells a 403 (not the chat's owner) from a 404 (already gone) from a network failure.
import { listUrl } from './artifactsLogic.ts'
import type { ApiFailure, ArtifactKind, ArtifactsPage, ListParams } from './artifactsLogic.ts'

export class ArtifactsApiError extends Error implements ApiFailure {
  declare status: number
  declare code: string | null
  constructor(status: number, code?: string | null) {
    super(code || `HTTP ${status}`)
    this.name = 'ArtifactsApiError'
    this.status = status
    this.code = code || null
  }
}

async function call(method: string, url: string, signal?: AbortSignal): Promise<Response> {
  let r: Response
  try {
    r = await fetch(url, { method, signal })
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e
    throw new ArtifactsApiError(0, 'network')
  }
  if (!r.ok) {
    const body = await r.json().catch(() => ({}))
    throw new ArtifactsApiError(r.status, body?.error)
  }
  return r
}

export const artifactsApi = {
  list: async (params: ListParams, signal?: AbortSignal): Promise<ArtifactsPage> => (await call('GET', listUrl(params), signal)).json(),
  remove: async (kind: ArtifactKind, id: string): Promise<void> => {
    await call('DELETE', `/api/artifacts/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`)
  },
}
