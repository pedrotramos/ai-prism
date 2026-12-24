// Why a node failed, as a code the user can act on (names follow design-agent-studio.md). The text of a thrown error can carry a host, a
// path, a token or an upstream body, so it is read here and never forwarded: only one of these fixed codes leaves (the user-facing line is
// in ../studioAgentErrors.ts).
export const NODE_ERROR_CODES = ['model_not_found', 'model_permission_denied', 'model_rate_limited', 'model_timeout', 'model_bad_request', 'model_error', 'node_failed'] as const
export type NodeErrorCode = (typeof NODE_ERROR_CODES)[number]

const UPSTREAM = /^Endpoint .{0,200}? returned (\d{3})\b/

/** The upstream status of a model error: the one the error carries, else the one the stream layer wrote in its message. */
function statusOf(e: unknown): number | null {
  const s = (e as { status?: unknown } | null)?.status
  if (typeof s === 'number' && s >= 100 && s <= 599) return s
  const m = e instanceof Error ? UPSTREAM.exec(e.message) : null
  return m ? Number(m[1]) : null
}

export function classifyNodeError(e: unknown): NodeErrorCode {
  const status = statusOf(e)
  if (status !== null) {
    if (status === 404) return 'model_not_found'
    if (status === 401 || status === 403) return 'model_permission_denied'
    if (status === 429) return 'model_rate_limited'
    if (status === 408 || status === 504) return 'model_timeout'
    if (status >= 400 && status < 500) return 'model_bad_request'
    return 'model_error'
  }
  const o = e as { name?: unknown; code?: unknown } | null
  if (o?.name === 'TimeoutError' || o?.code === 'ETIMEDOUT') return 'model_timeout'
  if (o?.code === 'ECONNREFUSED' || o?.code === 'ECONNRESET' || o?.code === 'ENOTFOUND') return 'model_error'
  return 'node_failed'
}
