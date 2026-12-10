// The client side of the per-user OAuth of an `oauth2-user` A2A agent (agents-t11). Pure: no DOM, no fetch.
//   authCardFor   when a tool call becomes the "Autorizar" card (an A2A call that ended auth_required for a provider)
//   reasonKey     the words for why it is needed
//   startPath     the URL the Authorize button opens (the server redirects to the provider)
//   parseOauthReturn  how the page reads the app's own return from the provider (`/?a2a_oauth=…`): a provider id and a code from a fixed set, nothing else
export const OAUTH_CHANNEL = 'aip-a2a-oauth'
export const OAUTH_RETURN_PARAMS = ['a2a_oauth', 'provider', 'code'] as const

const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const AGENT_KEY_RE = /^a2a:[1-9][0-9]{0,14}$/
const REASONS = ['oauth_not_connected', 'oauth_expired', 'oauth_rejected', 'oauth_provider_missing'] as const
export type OauthReason = (typeof REASONS)[number]
const RETURN_CODES = new Set(['unknown_provider', 'not_configured', 'invalid_state', 'state_expired', 'state_mismatch', 'state_used', 'exchange_failed', 'denied'])

export interface AuthCard {
  key: string
  provider: string
  reason: OauthReason
}
interface CallLike {
  meta?: unknown
}

/** The card of a tool call, or null: only an A2A agent call whose state is auth_required AND that names a well-formed provider. */
export function authCardFor(tc: CallLike | null | undefined): AuthCard | null {
  const m = tc?.meta
  if (typeof m !== 'object' || m === null) return null
  const o = m as Record<string, unknown>
  if (o.source !== 'a2a' || o.state !== 'auth_required') return null
  if (typeof o.provider !== 'string' || !PROVIDER_RE.test(o.provider)) return null
  if (typeof o.key !== 'string' || !AGENT_KEY_RE.test(o.key)) return null
  const reason = REASONS.find((r) => r === o.reason) ?? 'oauth_not_connected'
  return { key: o.key, provider: o.provider, reason }
}

export const reasonKey = (reason: unknown): string => `agents.a2aOauth.reason.${REASONS.find((r) => r === reason) ?? 'oauth_not_connected'}`

export function startPath(provider: string, agentKey?: string | null): string | null {
  if (!PROVIDER_RE.test(provider)) return null
  const base = `/api/a2a/oauth/${provider}/start`
  return agentKey && AGENT_KEY_RE.test(agentKey) ? `${base}?agent=${encodeURIComponent(agentKey)}` : base
}

export interface OauthReturn {
  status: 'ok' | 'error'
  provider: string
  code: string | null
}

/** The return the server redirects to after the provider: `?a2a_oauth=ok|error&provider=<id>[&code=<fixed code>]`. Anything else is not ours. */
export function parseOauthReturn(search: string): OauthReturn | null {
  const q = new URLSearchParams(search)
  const status = q.get('a2a_oauth')
  const provider = q.get('provider') ?? ''
  if ((status !== 'ok' && status !== 'error') || !(PROVIDER_RE.test(provider) || provider === 'unknown')) return null
  const code = q.get('code')
  return { status, provider, code: status === 'ok' || code === null ? null : RETURN_CODES.has(code) ? code : 'unknown' }
}
