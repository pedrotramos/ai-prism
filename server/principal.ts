// Principal validation for project members (and, in the next PRs, share recipients). ui-polish-r3, D84.
//
// Principals used to be free text: an e-mail was checked for syntax, a group name was accepted as typed, so a typo granted nothing
// today but would silently grant access to a future user or group with that name. Now the principal is resolved through SCIM with
// the CALLER's own token (never the app's): `Users?filter=userName eq "<e>"` / `Groups?filter=displayName eq "<g>"`.
//
//   validatePrincipal(kind, principal, token) → the normalized principal | 'invalid' | 'unverified'
//     normalized   SCIM answered 200 and lists exactly this principal
//     'invalid'    syntactically invalid, or SCIM answered 200 and does not list it (the route answers 400 invalid_recipient)
//     'unverified' NEITHER the caller's token NOR the app's service principal may filter SCIM here, or there is no workspace host / no
//                  token (local dev): the design's fallback: accepted, shown as "não verificado"
//     throws ScimUnavailableError   a SCIM outage (5xx, timeout, network, a body that is not SCIM): FAIL CLOSED, the route answers 503
//
// The OBO token of an app usually carries only the app's scopes plus iam.current-user:read, so SCIM Users/Groups answer 401/403 to
// it. Then the SAME exact-match lookup is retried with the app's service principal (existence only: it proves that a user or group
// exists, grants nothing, and shows no more than the workspace's own share dialogs). `unverified` remains only when neither identity
// may filter. The filter value is sent as typed (trimmed) and compared case-insensitively, because whether SCIM `eq` ignores case
// for every attribute is the server's decision; the stored principal is lowercase.
import { normalizePrincipal } from './access.ts'
import { workspaceHost } from './authz.ts'
import { appServiceToken } from './db/pool.ts'
import { logger } from './log.ts'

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
  /** The app's service-principal token for the retry (tests); default: appServiceToken() (null without SP credentials). */
  servicePrincipalToken?: string | null | (() => Promise<string | null>)
  log?: { info(msg: string): unknown; warn(msg: string): unknown }
}

const SCIM_TIMEOUT_MS = 3000
// a character that could end the quoted filter value or start an escape: never sent (the principal is refused instead of escaped)
const FILTER_BREAKERS = /["\\]/

type Lookup = 'found' | 'none' | 'denied'

let warnedUnverified = false

export async function validatePrincipal(
  kind: unknown,
  principal: unknown,
  token: string | null | undefined,
  { fetchImpl = fetch, host = workspaceHost, timeoutMs = SCIM_TIMEOUT_MS, servicePrincipalToken, log = logger }: ValidatePrincipalDeps = {}
): Promise<string | 'invalid' | 'unverified'> {
  const p = normalizePrincipal(kind, principal)
  const typed = typeof principal === 'string' ? principal.trim() : ''
  if (!p || FILTER_BREAKERS.test(typed)) return 'invalid'
  const base = host()
  if (!base || !token) return 'unverified'

  const isUser = kind === 'user'
  const field = isUser ? 'userName' : 'displayName'
  const url = `${base}/api/2.0/preview/scim/v2/${isUser ? 'Users' : 'Groups'}?filter=${encodeURIComponent(`${field} eq "${typed}"`)}&count=2`

  async function lookup(bearer: string): Promise<Lookup> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new Error(`SCIM timed out after ${timeoutMs} ms`)), timeoutMs)
    try {
      let res: Response
      try {
        res = await fetchImpl(url, { headers: { authorization: `Bearer ${bearer}` }, signal: ctrl.signal })
      } catch (e) {
        throw new ScimUnavailableError((e as { message?: string } | null)?.message || 'network error')
      }
      if (res.status === 401 || res.status === 403 || res.status === 404) return 'denied'
      if (res.status !== 200) throw new ScimUnavailableError(`HTTP ${res.status}`)
      let body: unknown
      try {
        body = await res.json()
      } catch {
        throw new ScimUnavailableError('the answer is not JSON')
      }
      const list = (body as { Resources?: unknown } | null)?.Resources
      if (list !== undefined && !Array.isArray(list)) throw new ScimUnavailableError('malformed Resources')
      const found = (list || []).some((r) => {
        const v = (r as Record<string, unknown> | null)?.[field]
        return typeof v === 'string' && v.trim().toLowerCase() === p
      })
      return found ? 'found' : 'none'
    } finally {
      clearTimeout(timer)
    }
  }

  let via: 'user' | 'app' = 'user'
  let r = await lookup(token)
  if (r === 'denied') {
    const sp = typeof servicePrincipalToken === 'function' ? await servicePrincipalToken() : servicePrincipalToken !== undefined ? servicePrincipalToken : await appServiceToken()
    if (sp) {
      via = 'app'
      r = await lookup(sp)
    }
  }
  if (r === 'denied') {
    if (!warnedUnverified) {
      warnedUnverified = true
      log.warn('principal_check: member verification unavailable (neither the user token nor the app may filter SCIM); principals are accepted as unverified')
    }
    return 'unverified'
  }
  log.info(`principal_check via=${via} kind=${isUser ? 'user' : 'group'} result=${r}`)
  return r === 'found' ? p : 'invalid'
}
