// The token behind the Genie full-result export (item 34, D30): the caller's own token exchanged for one limited to read-only SQL.
//
// WHY. The export re-runs SQL that Genie produced. A text scanner cannot prove a SELECT has no side effects (`SELECT create_file(...)` writes
// files), so read-only is enforced by Databricks: the statement is sent with a token whose scope is exactly `sql:restricted-query` ("Allows read-only
// SQL queries", docs.databricks.com/aws/en/dev-tools/auth/scope-modifiers). Probe P1 (scripts/probe/genie-export-readonly.mjs) measured what that gives:
//   - POST /oidc/v1/token with the user's OAuth access token as the subject (`subject_token_type` JWT) returns a token whose scope is exactly
//     `sql:restricted-query`, for the same user, valid for about an hour;
//   - with it a SELECT and an EXTERNAL_LINKS + CSV statement run; every DML and DDL form fails in "read-only session mode"; volume reads and writes
//     fail with PERMISSION_DENIED;
//   - with it, GET statement, GET result chunk and POST cancel are refused (403): those use the caller's own token, which never executes SQL here.
//
// WHAT THIS MODULE GUARANTEES (invariants I2 and I3, each tested in server/domains/genie/genieReadOnlyToken.test.ts):
//   - it FAILS CLOSED: any HTTP error, timeout, redirect, malformed body, or a scope that is not EXACTLY `sql:restricted-query` is a refusal. There is no
//     fallback to the caller's own token for execution; the caller of this function sends no statement when it throws;
//   - the request goes to the workspace host given, nowhere else (redirects are an error, never followed), with the subject token in the body only;
//   - no token is ever logged or put in an error: a failure logs the HTTP status and the OAuth error code (a short lower-case word), nothing else.
//
// Unverified: whether an Apps ON-BEHALF-OF token (the `x-forwarded-access-token` of this app) is accepted as the subject. P1 ran with a user OAuth token
// and a token narrowed to the app's declared scopes, because the OBO leg needs a deployed build. If the workspace refuses it, every export answers 503
// `readonly_unavailable` and the UI offers "Abrir na Genie": unavailable, never unsafe.
import { logger } from '../../log.ts'

export const RESTRICTED_SCOPE = 'sql:restricted-query'

const GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange'
const SUBJECT_TYPES = ['urn:ietf:params:oauth:token-type:jwt', 'urn:ietf:params:oauth:token-type:access_token'] as const
const REQUESTED_TYPE = 'urn:ietf:params:oauth:token-type:access_token'
export const DEFAULT_EXCHANGE_TIMEOUT_MS = 15_000

export class ReadonlyTokenError extends Error {
  readonly code = 'readonly_unavailable' as const
  constructor(message = 'readonly_unavailable') {
    super(message)
    this.name = 'ReadonlyTokenError'
  }
}

export interface ExchangeOptions {
  /** the workspace host (https://…); the only place the token is sent */
  host: string
  /** the caller's own access token: the subject of the exchange */
  token: string
  timeoutMs?: number
  fetch?: typeof fetch
}

type Reason = 'bad_input' | 'network' | 'timeout' | 'redirect' | 'http' | 'bad_response' | 'scope'

function fail(reason: Reason, extra: { status?: number; oauthError?: string } = {}): never {
  // the logger writes a fixed set of fields (status is one), so the reason and the OAuth error code go in the message: short words, never a token
  const detail = [reason, extra.oauthError].filter(Boolean).join(': ')
  logger.warn(`genie_readonly_exchange_failed (${detail})`, extra.status != null ? { status: extra.status } : {})
  throw new ReadonlyTokenError()
}

/** The `scope` claim of a JWT-shaped token (read, never verified: the endpoint that issued it is the authority); null when there is none. */
function scopeClaim(accessToken: string): string | null {
  try {
    const claims = JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as { scope?: unknown }
    return typeof claims.scope === 'string' ? claims.scope : null
  } catch {
    return null
  }
}

/** Exactly the restricted scope: nothing wider, nothing extra, nothing narrower, case as issued. */
const isExactlyRestricted = (scope: string): boolean => scope.trim().split(/\s+/).join(' ') === RESTRICTED_SCOPE

async function attempt(url: string, token: string, subjectType: string, timeoutMs: number, doFetch: typeof fetch): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const signal = AbortSignal.timeout(timeoutMs)
  let res: Response
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: GRANT, subject_token: token, subject_token_type: subjectType, requested_token_type: REQUESTED_TYPE, scope: RESTRICTED_SCOPE }),
      redirect: 'error', // the subject token is never sent anywhere but the host we were given
      signal,
    })
  } catch (e) {
    const cause = String((e as { cause?: { message?: unknown } })?.cause?.message ?? (e as Error)?.message ?? '')
    return fail(signal.aborted ? 'timeout' : /redirect/i.test(cause) ? 'redirect' : 'network')
  }
  let json: Record<string, unknown> | null = null
  try {
    const parsed: unknown = JSON.parse(await res.text())
    json = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    json = null
  }
  return { status: res.status, json }
}

/**
 * Exchanges `token` for a token limited to `sql:restricted-query`. Resolves with that token, or rejects with a ReadonlyTokenError: the caller must then
 * send NO statement. The JWT subject type is tried first; on a 400 the access_token type is tried once; any other failure is final.
 */
export async function exchangeForRestrictedToken({ host, token, timeoutMs = DEFAULT_EXCHANGE_TIMEOUT_MS, fetch: doFetch = fetch }: ExchangeOptions): Promise<string> {
  if (typeof token !== 'string' || !token || typeof host !== 'string' || !/^https?:\/\/[^\s/]+/i.test(host)) return fail('bad_input')
  const url = `${host.replace(/\/+$/, '')}/oidc/v1/token`

  let outcome = await attempt(url, token, SUBJECT_TYPES[0], timeoutMs, doFetch)
  if (outcome.status === 400) outcome = await attempt(url, token, SUBJECT_TYPES[1], timeoutMs, doFetch)

  const { status, json } = outcome
  if (status < 200 || status >= 300) {
    const code = typeof json?.error === 'string' && /^[a-z_]{1,40}$/.test(json.error) ? json.error : undefined
    return fail('http', { status, oauthError: code })
  }
  const access = json?.access_token
  if (typeof access !== 'string' || !access) return fail('bad_response', { status })
  if (json?.token_type != null && !(typeof json.token_type === 'string' && /^bearer$/i.test(json.token_type))) return fail('bad_response', { status })
  // the scope the endpoint SAYS it issued; with no `scope` field the token's own claim decides; with neither there is nothing to trust
  const said = json?.scope
  const scope = typeof said === 'string' ? said : said == null ? scopeClaim(access) : null
  if (scope == null || !isExactlyRestricted(scope)) return fail('scope', { status })
  return access
}
