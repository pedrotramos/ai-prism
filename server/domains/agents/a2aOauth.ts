// The per-user OAuth of an `oauth2-user` A2A agent (design-agents §6.6, D52, T11): authorization code with PKCE (S256), the user's tokens stored encrypted
// (user_oauth_tokens, AES-256-GCM, db/agentCatalog.ts), refreshed before they expire, and offered ONLY to the hosts the admin listed for the provider.
//
//   begin     the URL the user is sent to: PKCE challenge, the app's own callback as the only redirect URI, and a `state` that is SEALED (the verifier and
//             the user ride inside it, encrypted with the token key, so neither the provider nor a link reader sees them) and bound to a cookie nonce of
//             this browser
//   complete  the provider's return: the state must open, be fresh, name THIS user and THIS browser and not have been used (a row of the shared
//             Postgres ledger, consumed by one atomic statement, so single use holds on every replica); only then is the code exchanged (with the
//             verifier) and the tokens stored. A refused state never reaches the provider
//   checkReturn  the same validation without consuming: how a provider's error return proves it belongs to this user and this browser
//   accessFor the token for a call: refreshed when it is within a minute of expiry (one refresh shared by concurrent calls; a rotated refresh token
//             replaces the old). A refresh the provider refuses with invalid_grant disconnects the user (auth_required) by deleting EXACTLY the credential it
//             refreshed (compare-and-delete on its version): a newer one saved by another replica meanwhile is used, never deleted. A provider that is down
//             is `unavailable` and the connection stays
//
// Failures are codes (OAuthError / A2aError); no message here carries a token, a code, a verifier, a state, a secret or the provider's words. The client
// secret, when the provider needs one, is a Unity Catalog secret REFERENCE read like D112's (a2aSecrets.ts): never in the database, a body or a response.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { A2aError, a2aConfig, checkUrl, createGuardedFetch, isLoopbackHost, isStrictHostPattern, parsePattern, urlMatchesPattern } from './a2aGuard.ts'
import { decryptToken, encryptToken, tokenKeyFromEnv } from '../../db/agentCatalog.ts'
import type { OAuthConnection, OAuthTokens } from '../../db/agentCatalog.ts'
import { parseSecretRef, sharedSecretReader } from './a2aSecrets.ts'
import type { SecretReader } from './a2aSecrets.ts'
import type { Who } from '../../db/studioAgentsApi.ts'

type Cfg = ReturnType<typeof a2aConfig>

export interface OAuthProvider {
  id: string
  displayName: string
  authorizeUrl: string
  tokenUrl: string
  clientId: string
  scopes: string[]
  /** where the token may be sent: `host[:port][/path]`, a leading `*.` for subdomains (the guard's pattern grammar) */
  hostPatterns: string[]
  /** a Unity Catalog secret reference (catalog.schema.secret) of the OAuth client secret, or null for a public client */
  clientSecretRef: string | null
  clientAuth: 'post' | 'basic'
}

export type OAuthCode = 'unknown_provider' | 'not_configured' | 'invalid_state' | 'state_expired' | 'state_mismatch' | 'state_used' | 'exchange_failed'
export class OAuthError extends Error {
  declare code: OAuthCode
  constructor(code: OAuthCode) {
    super(code)
    this.name = 'OAuthError'
    this.code = code
  }
}

export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SCOPE_RE = /^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/ // RFC 6749 §3.3: printable ASCII without space, quote and backslash
const CLIENT_ID_RE = /^[\x21-\x7e]{1,256}$/
const STATE_TTL_MS = 10 * 60_000
const REFRESH_SKEW_MS = 60_000

const plain = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '')
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// ---- the provider an admin configures ------------------------------------------------------------------------------------------------------

/** A host pattern an admin may put on a token: well formed, and never so wide that it is "the internet" (`*`, `*.com`, `*.*.x.com`). */
function audiencePattern(p: unknown): boolean {
  if (!isStrictHostPattern(p) || !parsePattern(p)) return false
  const host = String(p).split('/')[0]!.replace(/:\d+$/, '').toLowerCase()
  const labels = (host.startsWith('*.') ? host.slice(2) : host).split('.')
  if (labels.length < 2) return false // `*`, `com`, `*.com`
  if (labels.some((l) => l === '*')) return false // a label that is only a wildcard
  return !(labels[labels.length - 1] as string).includes('*') // the public suffix label is never a wildcard
}

export function parseProviderInput(id: unknown, body: unknown, cfg: Cfg = a2aConfig()): { ok: true; provider: OAuthProvider } | { ok: false; code: string } {
  const fail = (code: string) => ({ ok: false as const, code })
  if (typeof id !== 'string' || !PROVIDER_ID_RE.test(id)) return fail('invalid_provider_id')
  if (!isObj(body)) return fail('invalid_body')
  // a secret VALUE is never accepted: it would sit in a database column and an audit trail. A reference is the only way in
  if (Object.keys(body).some((k) => /secret/i.test(k) && k !== 'clientSecretRef')) return fail('secret_value_refused')
  const displayName = plain(body.displayName, 80)
  if (!displayName) return fail('invalid_display_name')
  const url = (v: unknown): string | null => {
    if (typeof v !== 'string' || v.length > 2048) return null
    try {
      const u = checkUrl(v.trim(), cfg)
      return u.hash ? null : u.toString()
    } catch {
      return null
    }
  }
  const authorizeUrl = url(body.authorizeUrl)
  if (!authorizeUrl) return fail('invalid_authorize_url')
  const tokenUrl = url(body.tokenUrl)
  if (!tokenUrl) return fail('invalid_token_url')
  if (typeof body.clientId !== 'string' || !CLIENT_ID_RE.test(body.clientId)) return fail('invalid_client_id')
  if (!Array.isArray(body.scopes) || body.scopes.length > 32 || !body.scopes.every((s) => typeof s === 'string' && SCOPE_RE.test(s))) return fail('invalid_scopes')
  if (!Array.isArray(body.hostPatterns) || body.hostPatterns.length < 1 || body.hostPatterns.length > 10 || !body.hostPatterns.every(audiencePattern)) return fail('invalid_host_patterns')
  let clientSecretRef: string | null = null
  if (body.clientSecretRef !== undefined && body.clientSecretRef !== null && body.clientSecretRef !== '') {
    clientSecretRef = parseSecretRef(body.clientSecretRef)
    if (!clientSecretRef) return fail('invalid_secret_ref')
  }
  const clientAuth = body.clientAuth === undefined ? 'post' : body.clientAuth
  if (clientAuth !== 'post' && clientAuth !== 'basic') return fail('invalid_client_auth')
  return {
    ok: true,
    provider: {
      id, displayName, authorizeUrl, tokenUrl, clientId: body.clientId, scopes: [...new Set(body.scopes as string[])],
      hostPatterns: [...new Set((body.hostPatterns as string[]).map((p) => p.trim()))], clientSecretRef, clientAuth,
    },
  }
}

/** The audience of the provider's token: a request URL must be inside one of its host patterns, over https (cleartext only to loopback, which the guard
 *  itself refuses outside the offline tests). Everything else, the Databricks hosts and the IdP included, never sees it. */
export function providerAllowUrl(p: Pick<OAuthProvider, 'hostPatterns'>): (u: URL) => boolean {
  const patterns = p.hostPatterns.map((x) => parsePattern(x))
  return (u) => (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname))) && patterns.some((pat) => urlMatchesPattern(u, pat))
}

// ---- PKCE and the sealed state ------------------------------------------------------------------------------------------------------------

const b64url = (b: Buffer) => b.toString('base64url')

export function newPkce(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32)) // 43 characters of the unreserved alphabet
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) }
}

export interface StatePayload {
  email: string
  provider: string
  agent: string | null
  verifier: string
  nonce: string
  exp: number
}
const STATE_AAD = 'a2a-oauth-state'

/** The state parameter: the whole payload, encrypted (AES-256-GCM, the token key) and authenticated, so it cannot be read, forged or edited. */
export function sealState(p: Omit<StatePayload, 'exp'>, key: Buffer, now = Date.now(), ttlMs = STATE_TTL_MS): string {
  const body = JSON.stringify({ v: 1, e: p.email.toLowerCase(), p: p.provider, a: p.agent, c: p.verifier, n: p.nonce, x: now + ttlMs })
  return encryptToken(body, key, STATE_AAD).toString('base64url')
}

/** The payload of a state that is authentic, expired or not (the caller tells "expired" from "forged"); null for anything that does not open. */
export function readState(state: unknown, key: Buffer): StatePayload | null {
  if (typeof state !== 'string' || state.length < 8 || state.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(state)) return null
  try {
    const o = JSON.parse(decryptToken(Buffer.from(state, 'base64url'), key, STATE_AAD))
    if (o?.v !== 1 || typeof o.e !== 'string' || typeof o.p !== 'string' || typeof o.c !== 'string' || typeof o.n !== 'string' || !Number.isFinite(o.x) || !(o.a === null || typeof o.a === 'string')) return null
    return { email: o.e, provider: o.p, agent: o.a, verifier: o.c, nonce: o.n, exp: o.x }
  } catch {
    return null
  }
}
export function openState(state: unknown, key: Buffer, now = Date.now()): StatePayload | null {
  const p = readState(state, key)
  return p && p.exp >= now ? p : null
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/** The ledger key of a state: the digest of its nonce (the nonce itself is the cookie's value and never stored). */
export const stateLedgerId = (nonce: string): string => createHash('sha256').update(nonce).digest('hex')

// ---- the service ---------------------------------------------------------------------------------------------------------------------------

export interface OAuthStore {
  provider(who: Who, id: string): Promise<OAuthProvider | null>
  providers(who: Who): Promise<OAuthProvider[]>
  getToken(who: Who, id: string): Promise<OAuthTokens | null>
  saveToken(who: Who, id: string, t: { accessToken: string; refreshToken?: string | null; expiresAt?: number | null; scopes?: string[]; subject?: string }): Promise<void>
  /** `ifVersion` (OAuthTokens.version): delete only that version of the row, in one statement; omitted: whatever is there (Disconnect) */
  deleteToken(who: Who, id: string, opts?: { ifVersion?: string }): Promise<boolean>
  /** the shared single-use ledger of `state` (all replicas): true only for the first caller that records it */
  consumeState(who: Who, stateId: string, expiresAt: number): Promise<boolean>
  connections(who: Who): Promise<OAuthConnection[]>
}
export interface OAuthAccess {
  token: string
  allowUrl: (u: URL) => boolean
  secrets: string[]
}
export interface OAuthServiceDeps {
  store: OAuthStore
  secrets?: SecretReader
  cfg?: () => Cfg
  key?: () => Buffer
  now?: () => number
  /** the app's public origin; null when it has none (nothing can start) */
  redirectBase?: () => string | null
}
export interface OAuthService {
  redirectUri(providerId: string): string | null
  begin(who: Who, providerId: string, agentKey: string | null): Promise<{ url: string; nonce: string }>
  complete(who: Who, a: { code: unknown; state: unknown; nonce: unknown; provider?: string }): Promise<{ providerId: string; agentKey: string | null }>
  /** validates a return that carries no code (the provider's error) exactly like `complete` does, without consuming the state; throws an OAuthError */
  checkReturn(who: Who, a: { state: unknown; nonce: unknown; provider?: string }): void
  accessFor(who: Who, providerId: string): Promise<OAuthAccess>
  connected(who: Who, providerId: string): Promise<boolean>
  connections(who: Who): Promise<OAuthConnection[]>
  disconnect(who: Who, providerId: string): Promise<boolean>
}

/** The public origin the provider sends the user back to: A2A_OAUTH_REDIRECT_BASE, else the app's own URL; https unless the offline tests allow loopback. */
export function defaultRedirectBase(env: Record<string, string | undefined> = process.env): string | null {
  const raw = String(env.A2A_OAUTH_REDIRECT_BASE || env.DATABRICKS_APP_URL || '').trim()
  if (!raw) return null
  try {
    const u = checkUrl(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`, a2aConfig(env))
    return u.origin
  } catch {
    return null
  }
}

interface TokenReply {
  accessToken: string
  refreshToken: string | null
  expiresAt: number | null
  scopes: string[] | null
  subject: string | undefined
}
/** the provider said the grant is no longer valid (revoked, expired, already used): the one answer that disconnects a user */
class GrantRefused extends Error {}

export function createOAuthService(deps: OAuthServiceDeps): OAuthService {
  const { store } = deps
  const now = deps.now ?? Date.now
  const cfgOf = deps.cfg ?? (() => a2aConfig())
  const secretsOf = () => deps.secrets ?? sharedSecretReader()
  const baseOf = deps.redirectBase ?? (() => defaultRedirectBase())
  const keyOf = deps.key ?? (() => tokenKeyFromEnv())
  const inflight = new Map<string, Promise<OAuthTokens>>()

  const redirectUri = (id: string) => {
    const base = baseOf()
    return base ? `${base.replace(/\/+$/, '')}/api/a2a/oauth/${id}/callback` : null
  }
  const sealKey = (): Buffer => {
    try {
      return keyOf()
    } catch {
      throw new OAuthError('not_configured') // the key is an app secret: without it nothing can be sealed or stored
    }
  }

  /** One request to the provider's token endpoint, through the guard, as the provider's client. Failures are fixed codes. */
  async function tokenRequest(p: OAuthProvider, form: Record<string, string>): Promise<TokenReply> {
    const cfg = cfgOf()
    let secret: string | null = null
    if (p.clientSecretRef) secret = await secretsOf().read(p.clientSecretRef) // a UC failure is the reader's code and nothing else
    const params = new URLSearchParams(form)
    let authorization: string | null = null
    if (secret && p.clientAuth === 'basic') authorization = `Basic ${Buffer.from(`${encodeURIComponent(p.clientId)}:${encodeURIComponent(secret)}`).toString('base64')}`
    else {
      params.set('client_id', p.clientId)
      if (secret) params.set('client_secret', secret)
    }
    const url = checkUrl(p.tokenUrl, cfg)
    const fetcher = createGuardedFetch({ requireToken: false, authorization, allowUrl: (u) => u.origin === url.origin && u.pathname === url.pathname, cfg })
    const res = await fetcher(url, { method: 'POST', body: params, headers: { accept: 'application/json' }, timeoutMs: 15_000, maxBytes: 64 * 1024 })
    let json: unknown = null
    try {
      json = JSON.parse(await res.text())
    } catch {
      /* not JSON: judged below by the status */
    }
    const o = isObj(json) ? json : {}
    if (res.status === 400 && o.error === 'invalid_grant') throw new GrantRefused()
    if (res.status < 200 || res.status >= 300) throw new A2aError('unavailable', 'O provedor recusou a solicitação.')
    const access = o.access_token
    if (typeof access !== 'string' || !access || access.length > 8192 || (o.token_type !== undefined && !/^bearer$/i.test(String(o.token_type)))) throw new A2aError('unavailable', 'Resposta de token inválida.')
    const refresh = typeof o.refresh_token === 'string' && o.refresh_token && o.refresh_token.length <= 8192 ? o.refresh_token : null
    const ttl = typeof o.expires_in === 'number' && Number.isFinite(o.expires_in) && o.expires_in > 0 ? Math.min(o.expires_in, 365 * 86_400) : null
    const scopes = typeof o.scope === 'string' ? o.scope.split(/\s+/).filter((s) => SCOPE_RE.test(s)).slice(0, 64) : null
    return { accessToken: access, refreshToken: refresh, expiresAt: ttl === null ? null : now() + ttl * 1000, scopes, subject: subjectOf(o) }
  }

  /** The provider's subject, only to be hashed by the store: `sub` of the reply, else of the id_token payload (read, not verified: it is never trusted). */
  function subjectOf(o: Record<string, unknown>): string | undefined {
    if (typeof o.sub === 'string' && o.sub) return o.sub.slice(0, 512)
    if (typeof o.id_token === 'string') {
      try {
        const sub = JSON.parse(Buffer.from(o.id_token.split('.')[1] ?? '', 'base64url').toString('utf8'))?.sub
        if (typeof sub === 'string' && sub) return sub.slice(0, 512)
      } catch {
        /* no usable subject */
      }
    }
    return undefined
  }

  const reconnect = (reason: string) => new A2aError('auth_required', 'A conexão com o provedor precisa ser refeita.', { reason })

  /** the validity rule of every credential this service hands out: not expired, with the refresh skew as margin (no expiry: valid until refused) */
  const fresh = (x: OAuthTokens) => x.expiresAt === null || x.expiresAt - now() > REFRESH_SKEW_MS

  /**
   * Renews `t`. `retried` is true on the ONE extra attempt allowed after a compare-and-delete miss: it can never start another.
   * A credential is only ever returned if it is valid by `fresh` (or was just obtained from the provider); otherwise this throws.
   */
  async function refresh(who: Who, p: OAuthProvider, t: OAuthTokens, retried = false): Promise<OAuthTokens> {
    // The refresh is over for this credential: disconnect the user, but ONLY by deleting the version we refreshed (one compare-and-delete statement).
    // When it deletes nothing, someone saved a newer credential meanwhile (another replica's rotation, or a reconnect). That one is judged like any
    // other: valid, it is the answer; expired, it is refreshed ONCE with its own refresh token (under the same rules); otherwise the user reconnects.
    // An expired token is never returned, and there is no loop.
    const drop = async (): Promise<OAuthTokens> => {
      const gone = await store.deleteToken(who, p.id, { ifVersion: t.version }).catch(() => false)
      if (!gone) {
        const newer = await store.getToken(who, p.id).catch(() => null)
        if (newer && newer.version !== t.version) {
          if (fresh(newer)) return newer
          if (!retried) return refresh(who, p, newer, true)
        }
      }
      throw reconnect('oauth_expired')
    }
    if (!t.refreshToken) return drop()
    let r: TokenReply
    try {
      r = await tokenRequest(p, { grant_type: 'refresh_token', refresh_token: t.refreshToken })
    } catch (e) {
      if (e instanceof GrantRefused) {
        // another replica may have rotated the token a moment ago: use what it stored before calling the user disconnected (an optimisation; the
        // delete below is what is safe if it saves one between this read and the delete)
        const again = await store.getToken(who, p.id).catch(() => null)
        if (again && again.version !== t.version && fresh(again)) return again
        return drop()
      }
      if (e instanceof A2aError && (e.code === 'canceled' || e.code === 'timeout')) throw e
      throw new A2aError('unavailable', 'O provedor de autorização não respondeu.') // a hiccup (or a UC read that failed) never disconnects anyone
    }
    const next = { accessToken: r.accessToken, refreshToken: r.refreshToken ?? t.refreshToken, expiresAt: r.expiresAt, scopes: r.scopes ?? t.scopes }
    await store.saveToken(who, p.id, { ...next, refreshToken: r.refreshToken ?? null }) // a missing rotation keeps the stored refresh token
    return { ...next, version: '' } // the saved row has a new version; it is read again by the next call
  }

  /** The state of a return, if and only if it opens, is fresh and names THIS user, THIS browser (the cookie nonce) and this provider. Consumes nothing. */
  function openBound(who: Who, a: { state: unknown; nonce: unknown; provider?: string }): StatePayload {
    const key = sealKey()
    const st = readState(a.state, key)
    if (!st) throw new OAuthError('invalid_state')
    if (st.exp < now()) throw new OAuthError('state_expired')
    if (st.email !== who.email.toLowerCase() || typeof a.nonce !== 'string' || !a.nonce || !same(st.nonce, a.nonce) || (a.provider !== undefined && a.provider !== st.provider)) throw new OAuthError('state_mismatch')
    return st
  }

  return {
    redirectUri,

    async begin(who, providerId, agentKey) {
      const p = await store.provider(who, providerId)
      if (!p) throw new OAuthError('unknown_provider')
      const key = sealKey()
      const redirect = redirectUri(p.id)
      if (!redirect) throw new OAuthError('not_configured')
      const pkce = newPkce()
      const nonce = b64url(randomBytes(16))
      const state = sealState({ email: who.email, provider: p.id, agent: agentKey, verifier: pkce.verifier, nonce }, key, now())
      const u = new URL(p.authorizeUrl)
      u.searchParams.set('response_type', 'code')
      u.searchParams.set('client_id', p.clientId)
      u.searchParams.set('redirect_uri', redirect)
      if (p.scopes.length) u.searchParams.set('scope', p.scopes.join(' '))
      u.searchParams.set('state', state)
      u.searchParams.set('code_challenge', pkce.challenge)
      u.searchParams.set('code_challenge_method', 'S256')
      return { url: u.toString(), nonce }
    },

    checkReturn(who, a) {
      openBound(who, a)
    },

    async complete(who, a) {
      if (typeof a.code !== 'string' || !a.code || a.code.length > 4096) throw new OAuthError('invalid_state')
      const st = openBound(who, a)
      // single use, on every replica: one statement against the shared ledger. A refused attempt above neither burns the state nor reaches the provider
      let first: boolean
      try {
        first = await store.consumeState(who, stateLedgerId(st.nonce), st.exp)
      } catch {
        throw new OAuthError('exchange_failed') // no ledger, no exchange: fail closed
      }
      if (!first) throw new OAuthError('state_used')
      const p = await store.provider(who, st.provider)
      if (!p) throw new OAuthError('unknown_provider')
      const redirect = redirectUri(p.id)
      if (!redirect) throw new OAuthError('not_configured')
      let r: TokenReply
      try {
        r = await tokenRequest(p, { grant_type: 'authorization_code', code: a.code, redirect_uri: redirect, code_verifier: st.verifier })
      } catch {
        throw new OAuthError('exchange_failed')
      }
      try {
        await store.saveToken(who, p.id, { accessToken: r.accessToken, refreshToken: r.refreshToken, expiresAt: r.expiresAt, scopes: r.scopes ?? p.scopes, subject: r.subject })
      } catch {
        throw new OAuthError('exchange_failed')
      }
      return { providerId: p.id, agentKey: st.agent }
    },

    async accessFor(who, providerId): Promise<OAuthAccess> {
      const p = await store.provider(who, providerId)
      if (!p) throw reconnect('oauth_provider_missing')
      let t: OAuthTokens | null
      try {
        t = await store.getToken(who, providerId)
      } catch (e) {
        if (/decrypt/.test(String((e as Error)?.message))) throw reconnect('oauth_expired') // sealed with a key that is gone: connect again
        throw new A2aError('unavailable', 'Não foi possível ler a conexão.')
      }
      if (!t) throw reconnect('oauth_not_connected')
      if (!fresh(t)) {
        const k = `${who.email.toLowerCase()}|${providerId}`
        let run = inflight.get(k)
        if (!run) {
          run = refresh(who, p, t).finally(() => inflight.delete(k))
          inflight.set(k, run)
        }
        t = await run
      }
      return { token: t.accessToken, allowUrl: providerAllowUrl(p), secrets: [t.accessToken] }
    },

    async connected(who, providerId) {
      return (await store.connections(who)).some((c) => c.providerId === providerId)
    },
    connections: (who) => store.connections(who),
    disconnect: (who, providerId) => store.deleteToken(who, providerId),
  }
}
