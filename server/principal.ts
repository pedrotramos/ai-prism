// Principal validation for project members (and, in the next PRs, share recipients). ui-polish-r3, D84.
//
// Principals used to be free text: an e-mail was checked for syntax, a group name was accepted as typed, so a typo granted nothing
// today but would silently grant access to a future user or group with that name. Now the principal is resolved through SCIM with
// the CALLER's own token (never the app's): `Users?filter=userName eq "<e>"` / `Groups?filter=displayName eq "<g>"`.
//
//   validatePrincipal(kind, principal, token) → the normalized principal | 'invalid' | 'unverified'
//     normalized   SCIM answered 200 and lists exactly this principal
//     'invalid'    syntactically invalid, or SCIM answered 200 and does not list it (the route answers 400 invalid_recipient)
//     'unverified' the caller's token may not filter SCIM here (401/403/404), or there is no workspace host / no token (local dev):
//                  the design's fallback: accepted, shown as "não verificado"
//     throws ScimUnavailableError   a SCIM outage (5xx, timeout, network, a body that is not SCIM): FAIL CLOSED, the route answers 503
//
// Whether a non-admin may filter SCIM in every workspace configuration is still to be verified live (design: judgment); 'unverified'
// is what keeps this from regressing the no-SCIM case to a hard failure.
import { normalizePrincipal } from './access.ts'
import { workspaceHost } from './authz.ts'

export class ScimUnavailableError extends Error {
  constructor(why: string) {
    super(`SCIM unavailable: ${why}`)
    this.name = 'ScimUnavailableError'
  }
}

export interface ValidatePrincipalDeps {
  fetchImpl?: typeof fetch
  host?: () => string
  timeoutMs?: number
}

const SCIM_TIMEOUT_MS = 3000
// a character that could end the quoted filter value or start an escape: never sent (the principal is refused instead of escaped)
const FILTER_BREAKERS = /["\\]/

export async function validatePrincipal(
  kind: unknown,
  principal: unknown,
  token: string | null | undefined,
  { fetchImpl = fetch, host = workspaceHost, timeoutMs = SCIM_TIMEOUT_MS }: ValidatePrincipalDeps = {}
): Promise<string | 'invalid' | 'unverified'> {
  const p = normalizePrincipal(kind, principal)
  if (!p || FILTER_BREAKERS.test(p)) return 'invalid'
  const base = host()
  if (!base || !token) return 'unverified'

  const isUser = kind === 'user'
  const url = `${base}/api/2.0/preview/scim/v2/${isUser ? 'Users' : 'Groups'}?filter=${encodeURIComponent(`${isUser ? 'userName' : 'displayName'} eq "${p}"`)}&count=2`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error(`SCIM timed out after ${timeoutMs} ms`)), timeoutMs)
  try {
    let res: Response
    try {
      res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` }, signal: ctrl.signal })
    } catch (e) {
      throw new ScimUnavailableError((e as { message?: string } | null)?.message || 'network error')
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) return 'unverified'
    if (res.status !== 200) throw new ScimUnavailableError(`HTTP ${res.status}`)
    let body: unknown
    try {
      body = await res.json()
    } catch {
      throw new ScimUnavailableError('the answer is not JSON')
    }
    const list = (body as { Resources?: unknown } | null)?.Resources
    if (list !== undefined && !Array.isArray(list)) throw new ScimUnavailableError('malformed Resources')
    const field = isUser ? 'userName' : 'displayName'
    const found = (list || []).some((r) => {
      const v = (r as Record<string, unknown> | null)?.[field]
      return typeof v === 'string' && v.trim().toLowerCase() === p
    })
    return found ? p : 'invalid'
  } finally {
    clearTimeout(timer)
  }
}
