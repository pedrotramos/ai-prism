// The offline grant (sched-g-t2, design-schedules-jobs.md §15.4, §15.8): a user's OAuth refresh token, held encrypted in schedule_grants, so a scheduled turn can
// run as that user while the user is offline (D61: the user's own token, never the app service principal's).
//
//   begin     the authorize URL: PKCE S256, the app's callback, exactly OFFLINE ∪ BASE scopes, and a `state` that is SEALED (the verifier, the user, the browser's
//             nonce, the mode and the return route ride inside it, AES-256-GCM under the token key ring) so neither the platform nor a link reader sees them
//   complete  the platform's return. Everything is checked BEFORE the code reaches the token endpoint: the state opens and is fresh, the browser's cookie nonce
//             matches, the state's owner is the signed-in user (`x-forwarded-email`), and the state has not been used (one statement against the shared ledger
//             of migration 0052, so single use holds on every replica). After the exchange: SCIM `Me` is the user, active; the granted scopes contain the
//             allowlist and none of the forbidden set; a refresh token came back. Only then is the grant stored. A refusal stores nothing
//   mint      the only offline path to an access token. Mints of one owner are serialized across replicas by a lock that is not part of any retryable
//             transaction (db/pool.ts holdScheduleGrantLock: a transaction-level advisory lock on a connection of its own). Under it: read the envelope (one short
//             transaction), call the token endpoint ONCE (never inside a database callback, which the pool may re-run), persist the rotated refresh token in its
//             own short commit (a failed persist is retried, the persist only), and only then use the access token (SCIM `Me`, then the caller). The lock is
//             released last. A refresh token is never presented twice; two mints in one process share one call. An access token lives in memory for one
//             dispatch: never stored, never logged
//   state     the owner's GrantView (no secret); revoke deletes the row (there is no platform-side revoke)
//
// Every failure is a fixed code (GrantCode): no message, log event or result carries a token, a refresh token, a code, a verifier, a state, a key
// or the platform's own words. The module has no logging channel of its own: events go to the injected sink with fixed fields.
import { randomBytes, timingSafeEqual } from 'node:crypto'

import { newPkce, stateLedgerId, defaultRedirectBase } from '../agents/a2aOauth.ts'
import { consumeOAuthState, decryptToken, encryptToken } from '../../db/agentCatalog.ts'
import { readEnvelopePersisted } from '../../db/agentScheduler.ts'
import { claimRefresh, releaseRefresh } from '../../db/scheduleGrantMarker.ts'
import { logger, userHash } from '../../log.ts'
import { deleteGrant, fenceKey, getGrantMeta, hashOf, invalidateGrant, readGrantSecret, rotateRefreshToken, saveGrant } from '../../db/scheduleGrants.ts'
import type { DbClient } from '../../db/pool.ts'
import { sharedTokenKeyProvider } from './sharedKeyProvider.ts'
import type { TokenKeyRing } from '../../tokenKeys.ts'
import {
  ASSUME_REQUESTED_SCOPES_WHEN_NOT_ECHOED,
  AUTHORIZE_ENDPOINT_PATH,
  BASE_SCOPES,
  DEFAULT_ACCESS_TTL_SECONDS,
  EXPIRING_WINDOW_DAYS,
  IN_FLIGHT_WINDOW_SECONDS,
  FORBIDDEN_SCOPES,
  GRANT_CALLBACK_PATH,
  INVALID_CLIENT_ERROR,
  KEEP_ALIVE_AFTER_DAYS,
  REFRESH_TTL_DAYS,
  SCOPE_ALIASES,
  SESSION_LIFETIME_MINUTES,
  INVALID_GRANT_ERROR,
  OFFLINE_SCOPES,
  REVOKED_HINT,
  SCIM_ME_PATH,
  SCIM_TIMEOUT_MS,
  TOKEN_ENDPOINT_PATH,
  TOKEN_TIMEOUT_MS
} from '../../../shared/schedulesOauth.ts'
import type { GrantCode, GrantView } from '../../../shared/schedulesOauth.ts'

export type { GrantCode, GrantView }

export type BeginMode = 'popup' | 'redirect'
export type CompleteFailure = GrantCode | 'invalid_state' | 'state_used' | 'state_expired'
export type CompleteResult = { ok: true; mode: BeginMode; returnTo: string | null } | { ok: false; code: CompleteFailure }
export type MintResult = { ok: true; token: string; expiresAt: number } | { ok: false; code: GrantCode; transient: boolean }

export type KeepAliveResult = { ok: true; minted: boolean } | { ok: false; code: GrantCode; transient: boolean }

export interface OfflineGrant {
  begin(ownerEmail: string, mode: BeginMode, returnTo?: string): Promise<{ authorizeUrl: string; nonceCookie: string }>
  complete(i: { forwardedEmail: string; code: string; state: string; nonceCookie: string }): Promise<CompleteResult>
  mint(ownerEmail: string): Promise<MintResult>
  /** mints for a grant not refreshed for 7 days and discards the token (never returned); `minted: false` when it was not stale */
  keepAlive(ownerEmail: string): Promise<KeepAliveResult>
  /** admin counters of this process (the admin card sums them): `possibleReuse` = invalid_grant on a grant refreshed less than one refresh TTL ago;
   * `ambiguousRetry` = a token was presented again after a holder's in-flight marker went stale (its fate was unknown: not a reuse) */
  counters(): { possibleReuse: number; ambiguousRetry: number }
  state(ownerEmail: string): Promise<GrantView>
  /** deletes the row; there is no platform revoke (Z4) */
  revoke(ownerEmail: string): Promise<void>
}

export interface OfflineGrantConfig {
  /** the workspace origin, https (cleartext only to loopback, which the offline tests use) */
  host: string
  clientId: string
  /** the app's public origin: the redirect URI is `<redirectBase>/api/schedules/grant/callback` */
  redirectBase: string
}

/** What the sink receives: fixed fields only. */
export interface GrantEvent {
  event: 'begin' | 'complete' | 'mint' | 'storage_error'
  code?: string
  transient?: boolean
  sqlstate?: string
  /** a mint only (sched-obs): 'refreshed' = this call presented the refresh token; 'reused' = it joined a mint already in flight and presented nothing */
  mode?: 'refreshed' | 'reused'
  /** the owner as userHash() (12 hex chars of sha256), NEVER the e-mail */
  ownerHash?: string | null
  /** the grant's version before and after the refresh (a sequence value: a number, never a token) */
  versionBefore?: number
  versionAfter?: number
  elapsedMs?: number
}

/**
 * The production sink (sched-obs): ONE info line per successful mint (who by hash, the version before and after, refreshed or reused, how long), one warn per failed mint
 * with its fixed code. It is the log proof that a scheduled run used the USER's grant. Fixed fields only: no token, code, key or e-mail can reach it.
 */
export function logGrantEvent(e: GrantEvent): void {
  if (e.event !== 'mint') return
  const hash = e.ownerHash ?? undefined
  if (e.code === 'ok') {
    const v = e.versionBefore !== undefined && e.versionAfter !== undefined ? ` v${e.versionBefore}->v${e.versionAfter}` : ''
    logger.info(`schedule grant: mint ${e.mode ?? 'refreshed'}${v} in ${Math.round(e.elapsedMs ?? 0)} ms`, { user_hash: hash })
    return
  }
  // a DIAGNOSTIC is a counter the mint raises on its way (the in-flight marker was stale; a refusal came soon after a refresh): the mint goes on and may well succeed, and a
  // terminal failure emits its own event. Only that terminal event is a warn.
  if (e.code !== undefined && DIAGNOSTIC_MINT_CODES.has(e.code)) {
    logger.info(`schedule grant: mint diagnostic (code=${e.code})`, { user_hash: hash })
    return
  }
  logger.warn(`schedule grant: mint failed (code=${String(e.code)}${e.transient ? ', transient' : ''})`, { user_hash: hash })
}
const DIAGNOSTIC_MINT_CODES: ReadonlySet<string> = new Set(['ambiguous_retry', 'possible_reuse'])

/** The lock on one owner's mint: the release function, and (when the lock can be lost mid-flight) a signal that aborts when it is. */
export type OwnerLease = (() => Promise<void>) & { readonly signal?: AbortSignal }

export interface OfflineGrantDeps {
  /** one transaction as `owner` (app.user_email = owner): the scheduler's identity for the claimed dispatch, or the owner's own request */
  tx?: <T>(owner: string, fn: (c: DbClient) => Promise<T>) => Promise<T>
  /** The key ring (T1). A failure carrying `code: 'key_unavailable'` is transient and never the user's fault; any other failure is a configuration problem. */
  ring?: () => TokenKeyRing | Promise<TokenKeyRing>
  config?: () => OfflineGrantConfig | null
  fetch?: typeof fetch
  now?: () => number
  log?: (e: GrantEvent) => void
  capability?: () => GrantView['capability']
  tokenTimeoutMs?: number
  /** pause before each retry of the rotation's persist (ms); 0 retries at once */
  persistRetryDelayMs?: number
  /**
   * Serializes mints of one owner across processes with a lock that is NOT part of any retryable transaction (default: db/pool.ts holdScheduleGrantLock).
   * Resolves with the release function once the lock is held.
   */
  lock?: (owner: string) => Promise<OwnerLease>
  /**
   * The owner's callback lock (default: db/pool.ts holdScheduleGrantLock with `callback`): NOT waited for. Rejects with `code: 'lock_busy'` when another callback
   * of the same owner holds it; that callback is refused (`state_used`) and exchanges nothing. Held across the envelope read, the state consumption, the code
   * exchange and the save, so two callbacks of one owner never exchange codes at the same time on any replica.
   */
  callbackLock?: (owner: string) => Promise<OwnerLease>
  /**
   * A fresh ring, for a seal whose key the database fence refused (the leader retired it after this ring was read). Default (when `ring` is not injected):
   * the shared provider's `ring({ fresh: true })`. Without one a fenced seal is the transient key_unavailable.
   */
  reloadRing?: () => Promise<TokenKeyRing>
  scimTimeoutMs?: number
  /**
   * The admin's envelope as the DATABASE says it (server/db/agentScheduler.ts readEnvelopePersisted), asked immediately before a user credential (a refresh token or an
   * authorization code) is presented to the token endpoint. false, or a failed read, presents NOTHING and answers `admin_off`. Absent = no fence (unit tests only);
   * production passes it (`sharedOfflineGrant`).
   */
  envelopeGate?: () => Promise<boolean>
}

export class OfflineGrantError extends Error {
  readonly code: GrantCode | 'invalid_return' | 'invalid_request'
  constructor(code: GrantCode | 'invalid_return' | 'invalid_request') {
    super(code)
    this.name = 'OfflineGrantError'
    this.code = code
  }
}

const PERSIST_ATTEMPTS = 3
const STATE_AAD = 'schedule-grant-state:v1'
const STATE_TTL_MS = 10 * 60_000
const RETURN_RE = /^#\/[a-z0-9/_-]{0,64}$/
const CODE_MAX = 4096
const TOKEN_MAX = 8192 // an access or refresh token: well under the envelope's 16384-byte ceiling
const BODY_MAX = 64 * 1024
const MAX_TTL_SECONDS = 86_400
const GRANT_CODES: readonly string[] = ['not_authorized', 'grant_expired', 'grant_revoked', 'owner_inactive', 'app_access_revoked', 'grant_identity_mismatch', 'grant_scope_invalid', 'grant_undecryptable', 'oauth_not_configured', 'token_endpoint_unavailable', 'key_unavailable', 'admin_off', 'lease_lost']

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const lower = (s: unknown): string => (typeof s === 'string' ? s.trim().toLowerCase() : '')
const same = (a: string, b: string) => a.length === b.length && a.length > 0 && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const isLoopback = (h: string) => h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1'
const fail = (code: GrantCode, transient = false): { ok: false; code: GrantCode; transient: boolean } => ({ ok: false, code, transient })

/** An origin the grant may talk to: https, or http to loopback (the offline tests). Returns the origin without a trailing slash, or null. */
function originOf(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null
  try {
    const u = new URL(v.trim())
    if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return null
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback(u.hostname))) return null
    return u.origin
  } catch {
    return null
  }
}

/** The PUBLIC integration as the deploy configures it (OAUTH_CONNECTION_CLIENT_ID: a client id is not a secret; there is no client secret), or null when any piece is missing. */
export function configFromEnv(env: Record<string, string | undefined> = process.env): OfflineGrantConfig | null {
  const rawHost = String(env.DATABRICKS_HOST ?? '').trim()
  const host = originOf(/^[a-z]+:\/\//i.test(rawHost) ? rawHost : rawHost ? `https://${rawHost}` : '')
  const redirectBase = defaultRedirectBase(env)
  const clientId = String(env.OAUTH_CONNECTION_CLIENT_ID ?? '').trim()
  return host && redirectBase && clientId ? { host, clientId, redirectBase } : null
}

/** A scope the forbidden set covers: the scope itself or one under it (`jobs.jobs`, `files.files`). */
export function isForbiddenScope(scope: string): boolean {
  return FORBIDDEN_SCOPES.some((f) => scope === f || scope.startsWith(`${f}.`) || scope.startsWith(`${f}:`))
}

// ---- the platform ----------------------------------------------------------------------------------------------------------------------------------

type TokenReply = { accessToken: string; refreshToken: string | null; expiresInSeconds: number; scope: string | null; idTokenEmail: string | null }
type TokenOutcome = { kind: 'ok'; reply: TokenReply } | { kind: 'invalid_grant'; revoked: boolean } | { kind: 'invalid_client' } | { kind: 'unavailable' } | { kind: 'aborted' }

function idTokenEmail(idToken: unknown): string | null {
  if (typeof idToken !== 'string') return null
  try {
    const e = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8'))?.email // read, never trusted: it can only REFUSE a grant
    return typeof e === 'string' && e ? e.slice(0, 320) : null
  } catch {
    return null
  }
}

export function createOfflineGrant(deps: OfflineGrantDeps = {}): OfflineGrant {
  const now = deps.now ?? Date.now
  const ringOf = deps.ring ?? (() => sharedTokenKeyProvider().ring())
  const configOf = deps.config ?? (() => configFromEnv())
  const doFetch = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a))
  const tokenTimeout = deps.tokenTimeoutMs ?? TOKEN_TIMEOUT_MS
  const scimTimeout = deps.scimTimeoutMs ?? SCIM_TIMEOUT_MS
  const tx: NonNullable<OfflineGrantDeps['tx']> =
    deps.tx ??
    (async (owner, fn) => {
      const { withTx } = await import('../../db/pool.ts')
      return withTx(owner, null, fn)
    })
  const persistRetryDelay = deps.persistRetryDelayMs ?? 100
  const lock: NonNullable<OfflineGrantDeps['lock']> =
    deps.lock ??
    (async (owner) => {
      const { holdScheduleGrantLock } = await import('../../db/pool.ts')
      return holdScheduleGrantLock(owner)
    })
  const callbackLock: NonNullable<OfflineGrantDeps['callbackLock']> =
    deps.callbackLock ??
    (async (owner) => {
      const { holdScheduleGrantLock } = await import('../../db/pool.ts')
      return holdScheduleGrantLock(owner, { callback: true })
    })
  const emit = (e: GrantEvent) => {
    try {
      deps.log?.(e)
    } catch {
      /* a broken sink never breaks the grant */
    }
  }
  const inflight = new Map<string, Promise<MintResult>>()
  const traces = new Map<string, { before?: number; after?: number }>()
  /** owners whose authorization callback is between the lock and the end of the exchange, in this process (see `complete`) */
  const callbacksInFlight = new Set<string>()

  const config = (): OfflineGrantConfig | null => {
    let c: OfflineGrantConfig | null
    try {
      c = configOf()
    } catch {
      return null
    }
    if (!c || !c.clientId) return null
    const host = originOf(c.host)
    const redirectBase = originOf(c.redirectBase)
    return host && redirectBase ? { ...c, host, redirectBase } : null
  }
  const ring = async (): Promise<TokenKeyRing | 'key_unavailable' | null> => {
    try {
      return await ringOf()
    } catch (e) {
      return (e as { code?: unknown })?.code === 'key_unavailable' ? 'key_unavailable' : null
    }
  }
  /** the envelope, at the moment of the call: a failed read is OFF (fail closed) */
  const envelopeOn = async (): Promise<boolean> => {
    if (!deps.envelopeGate) return true
    try {
      return (await deps.envelopeGate()) === true
    } catch {
      return false
    }
  }
  let possibleReuse = 0
  let ambiguousRetry = 0
  const reloadOf: (() => Promise<TokenKeyRing>) | undefined = deps.reloadRing ?? (deps.ring ? undefined : () => sharedTokenKeyProvider().ring({ fresh: true }))

  async function post(cfg: OfflineGrantConfig, form: Record<string, string>, lease?: AbortSignal): Promise<TokenOutcome> {
    let res: Response
    let text: string
    try {
      res = await doFetch(`${cfg.host}${TOKEN_ENDPOINT_PATH}`, {
        method: 'POST',
        redirect: 'manual', // a redirect target never sees the request
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', },
        body: new URLSearchParams({ client_id: cfg.clientId, ...form }), // a public client: no Authorization header, no secret
        signal: lease ? AbortSignal.any([AbortSignal.timeout(tokenTimeout), lease]) : AbortSignal.timeout(tokenTimeout)
      })
      text = await res.text()
    } catch {
      return lease?.aborted ? { kind: 'aborted' } : { kind: 'unavailable' } // the lock was lost, or the platform is not answering (network, timeout)
    }
    let json: Record<string, unknown> = {}
    if (text.length <= BODY_MAX) {
      try {
        const j = JSON.parse(text)
        if (isObj(j)) json = j
      } catch {
        /* not JSON: judged by the status below */
      }
    }
    if (res.status === 400 || res.status === 401) {
      if (json.error === INVALID_GRANT_ERROR) return { kind: 'invalid_grant', revoked: REVOKED_HINT.test(String(json.error_description ?? '')) }
      if (json.error === INVALID_CLIENT_ERROR) return { kind: 'invalid_client' }
    }
    if (res.status !== 200) return { kind: 'unavailable' }
    const access = json.access_token
    if (typeof access !== 'string' || !access || access.length > TOKEN_MAX) return { kind: 'unavailable' }
    if (json.token_type !== undefined && !/^bearer$/i.test(String(json.token_type))) return { kind: 'unavailable' }
    const refresh = json.refresh_token
    const ttl = typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) && json.expires_in > 0 ? Math.min(json.expires_in, MAX_TTL_SECONDS) : DEFAULT_ACCESS_TTL_SECONDS
    return {
      kind: 'ok',
      reply: {
        accessToken: access,
        refreshToken: typeof refresh === 'string' && refresh && refresh.length <= TOKEN_MAX ? refresh : null,
        expiresInSeconds: ttl,
        scope: typeof json.scope === 'string' ? json.scope : null,
        idTokenEmail: idTokenEmail(json.id_token)
      }
    }
  }

  /** SCIM `Me` as the user, with the fresh access token: `ok` only for the owner, active. */
  async function identity(cfg: OfflineGrantConfig, accessToken: string, owner: string): Promise<{ ok: true; userName: string } | { ok: false; code: GrantCode; transient: boolean }> {
    let res: Response
    let json: unknown
    try {
      res = await doFetch(`${cfg.host}${SCIM_ME_PATH}`, { method: 'GET', redirect: 'manual', headers: { accept: 'application/json', authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(scimTimeout) })
      const text = await res.text()
      json = text.length <= BODY_MAX ? JSON.parse(text) : null
    } catch {
      return fail('token_endpoint_unavailable', true)
    }
    if (res.status === 401 || res.status === 403) return fail('owner_inactive') // a deactivated user's fresh token is refused
    if (res.status !== 200 || !isObj(json) || typeof json.userName !== 'string') return fail('token_endpoint_unavailable', true)
    if (json.active !== true) return fail('owner_inactive') // fail CLOSED: only an explicit `active: true` proves the owner is active (absent, null, a string... are not proof)
    if (lower(json.userName) !== owner) return fail('grant_identity_mismatch')
    return { ok: true, userName: owner }
  }

  // ---- the sealed state -------------------------------------------------------------------------------------------------------------------------

  type StatePayload = { email: string; nonce: string; verifier: string; mode: BeginMode; returnTo: string | null; exp: number; iat: number }
  const sealState = (r: TokenKeyRing, p: Omit<StatePayload, 'exp' | 'iat'>): string => {
    const at = now()
    const body = JSON.stringify({ v: 1, e: p.email, n: p.nonce, c: p.verifier, m: p.mode, r: p.returnTo, i: at, x: at + STATE_TTL_MS })
    return encryptToken(body, r.primary, STATE_AAD).toString('base64url')
  }
  /** The payload of a state that is authentic (any key of the ring), expired or not; null for anything else. */
  const readState = (r: TokenKeyRing, state: unknown): StatePayload | null => {
    if (typeof state !== 'string' || state.length < 8 || state.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(state)) return null
    const buf = Buffer.from(state, 'base64url')
    for (const id of r.ids()) {
      try {
        const o = JSON.parse(decryptToken(buf, r.get(id)!, STATE_AAD))
        if (o?.v !== 1 || typeof o.e !== 'string' || typeof o.n !== 'string' || typeof o.c !== 'string' || !Number.isFinite(o.x) || !Number.isFinite(o.i) || (o.m !== 'popup' && o.m !== 'redirect') || !(o.r === null || typeof o.r === 'string')) return null
        return { email: o.e, nonce: o.n, verifier: o.c, mode: o.m, returnTo: o.r, exp: o.x, iat: o.i }
      } catch {
        /* not this key */
      }
    }
    return null
  }

  const storageFailure = (e: unknown) => {
    const code = (e as { code?: unknown })?.code
    emit({ event: 'storage_error', ...(typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? { sqlstate: code } : {}) })
  }

  // ---- the service ------------------------------------------------------------------------------------------------------------------------------

  async function begin(ownerEmail: string, mode: BeginMode, returnTo?: string) {
    const owner = lower(ownerEmail)
    if (!owner || (mode !== 'popup' && mode !== 'redirect')) throw new OfflineGrantError('invalid_request')
    if (returnTo !== undefined && !(typeof returnTo === 'string' && RETURN_RE.test(returnTo))) throw new OfflineGrantError('invalid_return')
    const cfg = config()
    const r = await ring()
    if (r === 'key_unavailable') throw new OfflineGrantError('key_unavailable')
    if (!cfg || !r) throw new OfflineGrantError('oauth_not_configured')
    if (!r.canEncrypt) throw new OfflineGrantError('key_unavailable') // a stale key cache only decrypts: nothing new may be sealed under it
    const pkce = newPkce()
    const nonce = randomBytes(16).toString('base64url')
    const state = sealState(r, { email: owner, nonce, verifier: pkce.verifier, mode, returnTo: returnTo ?? null })
    const u = new URL(`${cfg.host}${AUTHORIZE_ENDPOINT_PATH}`)
    u.searchParams.set('client_id', cfg.clientId)
    u.searchParams.set('response_type', 'code')
    u.searchParams.set('redirect_uri', `${cfg.redirectBase}${GRANT_CALLBACK_PATH}`)
    u.searchParams.set('scope', [...OFFLINE_SCOPES, ...BASE_SCOPES].join(' '))
    u.searchParams.set('state', state)
    u.searchParams.set('code_challenge', pkce.challenge)
    u.searchParams.set('code_challenge_method', 'S256')
    emit({ event: 'begin' })
    return { authorizeUrl: u.toString(), nonceCookie: nonce }
  }

  async function complete(i: { forwardedEmail: string; code: string; state: string; nonceCookie: string }): Promise<CompleteResult> {
    const done = (code: CompleteFailure): CompleteResult => {
      emit({ event: 'complete', code })
      return { ok: false, code }
    }
    const cfg = config()
    const r = await ring()
    if (r === 'key_unavailable') return done('key_unavailable')
    if (!cfg || !r) return done('oauth_not_configured')
    if (!r.canEncrypt) return done('key_unavailable') // before the state is consumed and before the code reaches the platform: the user can simply try again
    if (typeof i?.code !== 'string' || !i.code || i.code.length > CODE_MAX) return done('invalid_state')
    const st = readState(r, i.state)
    if (!st) return done('invalid_state')
    if (st.exp < now()) return done('state_expired')
    if (typeof i.nonceCookie !== 'string' || !same(st.nonce, i.nonceCookie)) return done('invalid_state')
    const owner = st.email
    if (lower(i.forwardedEmail) !== owner) return done('grant_identity_mismatch')
    // One callback per owner at a time, on every replica: a second one is refused here (its state stays unspent) and exchanges nothing.
    // The in-process guard comes first and outlives the database lock: if that lock is lost (its connection dropped) while the exchange is still in flight, the next
    // callback of the owner on THIS replica is still refused until the exchange has answered.
    if (callbacksInFlight.has(owner)) return done('state_used')
    callbacksInFlight.add(owner)
    try {
      let release: OwnerLease
      try {
        release = await callbackLock(owner)
      } catch (e) {
        if ((e as { code?: unknown })?.code === 'lock_busy') return done('state_used')
        storageFailure(e)
        return done('token_endpoint_unavailable')
      }
      try {
        return await completeLocked(cfg, r, i, st, owner, done, release.signal)
      } finally {
        await release().catch(() => {})
      }
    } finally {
      callbacksInFlight.delete(owner)
    }
  }

  async function completeLocked(cfg: OfflineGrantConfig, r: TokenKeyRing, i: { code: string }, st: NonNullable<ReturnType<typeof readState>>, owner: string, done: (code: CompleteFailure) => CompleteResult, lease: AbortSignal | undefined): Promise<CompleteResult> {
    // the admin's switch, read from the database with the lock held: off, and no code is exchanged and the state is not consumed
    if (!(await envelopeOn())) return done('admin_off')
    // single use on every replica: one statement against the shared ledger. A refused attempt above neither burns the state nor reaches the platform
    let first: boolean
    try {
      first = await tx(owner, (c) => consumeOAuthState(c, stateLedgerId(st.nonce), st.exp))
    } catch (e) {
      storageFailure(e)
      return done('token_endpoint_unavailable') // no ledger, no exchange: fail closed
    }
    if (!first) return done('state_used')
    // a lost lock means another callback may be exchanging: nothing is presented, and nothing below is saved (the user starts again)
    if (lease?.aborted) return done('token_endpoint_unavailable')
    const out = await post(cfg, { grant_type: 'authorization_code', code: i.code, redirect_uri: `${cfg.redirectBase}${GRANT_CALLBACK_PATH}`, code_verifier: st.verifier })
    if (out.kind === 'invalid_grant') return done('invalid_state') // the code is spent or expired
    if (out.kind === 'invalid_client') return done('oauth_not_configured')
    if (out.kind !== 'ok') return done('token_endpoint_unavailable')
    const t = out.reply
    if (lease?.aborted) return done('token_endpoint_unavailable') // the lock was lost while the exchange was in flight: the tokens are dropped
    // the tokens below are in memory only, and are dropped on every path that does not end in saveGrant
    if (t.idTokenEmail !== null && lower(t.idTokenEmail) !== owner) return done('grant_identity_mismatch')
    const who = await identity(cfg, t.accessToken, owner)
    if (!who.ok) return done(who.code)
    const requested = [...OFFLINE_SCOPES, ...BASE_SCOPES]
    const granted = t.scope !== null ? t.scope.split(/\s+/).filter(Boolean) : ASSUME_REQUESTED_SCOPES_WHEN_NOT_ECHOED ? requested : []
    const scopes = [...new Set(granted)]
    // the allowlist is compared in the CANONICAL vocabulary (an echo in the other one is accepted); the forbidden set is checked on what was echoed, and what is stored is the echo
    const canonical = new Set(scopes.map((x) => SCOPE_ALIASES[x] ?? x))
    if (scopes.length > 32 || scopes.some(isForbiddenScope) || ![...OFFLINE_SCOPES, 'offline_access'].every((x) => canonical.has(x)) || !t.refreshToken) return done('grant_scope_invalid')
    if (lease?.aborted) return done('token_endpoint_unavailable') // and again once the identity check is back: the save is the last step
    try {
      // the seal takes the key fence INSIDE this write transaction (a retired key reloads the ring once, then key_unavailable)
      await tx(owner, (c) => saveGrant(c, owner, { refreshToken: t.refreshToken!, clientIdHash: hashOf(cfg.clientId), scopes, subject: who.userName, sessionExpiresAt: new Date(st.iat + SESSION_LIFETIME_MINUTES * 60_000) }, r, { reload: reloadOf }))
    } catch (e) {
      if ((e as { code?: unknown })?.code === 'key_unavailable') return done('key_unavailable')
      storageFailure(e)
      return done('token_endpoint_unavailable')
    }
    emit({ event: 'complete', code: 'ok' })
    return { ok: true, mode: st.mode, returnTo: st.returnTo }
  }

  /**
   * The mint, with the owner's lock held (see `lock`). The token endpoint is called exactly ONCE and never from inside a database callback: every `tx` below is
   * database work only, so a transaction the pool re-runs can never present a consumed single-use refresh token again. The order is the contract:
   * read the envelope, call the endpoint, persist the rotated refresh token in its own short commit (retrying the PERSIST only), and only then use the access token.
   */
  /** What `mintLocked` leaves for after the lock: the fenced access token, not yet checked against the platform's identity. */
  type Pending = { pending: true; accessToken: string; expiresInSeconds: number }
  /** what a mint learned about the row: the version it read and the one its persist wrote (for the log line) */
  type MintTrace = { before?: number; after?: number }
  async function mintLocked(owner: string, cfg: OfflineGrantConfig, r: TokenKeyRing, lease: AbortSignal | undefined, trace: MintTrace): Promise<MintResult | Pending> {
    const leaseLost = () => lease?.aborted === true
    let g: Awaited<ReturnType<typeof readGrantSecret>>
    try {
      g = await tx(owner, (c) => readGrantSecret(c, owner, r))
    } catch (e) {
      if ((e as { code?: unknown })?.code === 'key_unavailable') return fail('key_unavailable', true) // the key's STORE is failing right now (it is in the ring's `unreadable`): transient, nothing is touched
      if (/decrypt/.test(String((e as Error)?.message))) return fail('grant_undecryptable') // the key is gone or wrong: the row stays for the right key
      storageFailure(e)
      return fail('token_endpoint_unavailable', true)
    }
    if (!g) return fail('not_authorized')
    if (g.meta.state !== 'active') return fail(GRANT_CODES.includes(String(g.meta.code)) ? (g.meta.code as GrantCode) : 'grant_expired')
    const version = g.meta.version
    trace.before = version
    const clientHash = hashOf(cfg.clientId)
    /** compare-and-set on version: the winner records it once; a storage failure here leaves the row as it was (the next mint reads the same facts) */
    const invalidate = async (code: GrantCode): Promise<MintResult> => {
      let applied = false
      try {
        applied = await tx(owner, (c) => invalidateGrant(c, owner, version, code))
      } catch (e) {
        storageFailure(e)
        return fail(code)
      }
      if (applied) return fail(code)
      // The compare-and-set missed: the row is no longer the one we read. Another holder rotated it (or the user authorized again, or deleted it) while we
      // held a refresh token that is now spent or stale: that is not this grant's death. Say what the row says now, and let the next slot re-read it.
      try {
        const now2 = await tx(owner, (c) => getGrantMeta(c, owner))
        if (!now2) return fail('not_authorized')
        if (now2.state === 'invalid') return fail(GRANT_CODES.includes(String(now2.code)) ? (now2.code as GrantCode) : code)
      } catch (e) {
        storageFailure(e)
      }
      return fail('lease_lost', true)
    }
    // A grant of ANOTHER integration (another client id) is not this process's to destroy: a local process sharing the database with another client id must not
    // invalidate the deployment's grants (§15.19.3). It answers grant_revoked and writes NOTHING; the user's renew overwrites the row.
    if (g.meta.clientIdHash !== clientHash) return fail('grant_revoked')
    if (Date.parse(g.meta.sessionExpiresAt) <= now()) return invalidate('grant_expired') // the session ended (365 d from the authorization): no refresh token is presented
    // The key the write will seal under must be live BEFORE the refresh token is presented: a spent token with nowhere to save its successor costs the user the
    // grant. The fence is asked in a transaction of its own here (the write below asks again in ITS transaction, which is what holds the key until commit); a
    // retired key reloads the ring once, and if no live key results nothing was presented and nothing changed.
    let sealRing = r
    try {
      if (sealRing.fenced && !(await tx(owner, (c) => fenceKey(c, sealRing.primaryId)))) {
        if (!reloadOf) return fail('key_unavailable', true)
        sealRing = await reloadOf()
        if (!sealRing.canEncrypt || (sealRing.fenced && !(await tx(owner, (c) => fenceKey(c, sealRing.primaryId))))) return fail('key_unavailable', true)
      }
    } catch (e) {
      if ((e as { code?: unknown })?.code === 'key_unavailable') return fail('key_unavailable', true)
      storageFailure(e)
      return fail('token_endpoint_unavailable', true)
    }
    // The in-flight marker (§15.19.3), taken in the DATABASE before the token is presented: two holders (two replicas, a lock lost mid-call) never present the same
    // single-use token, because the platform revokes the whole family on reuse (live Q-k). A fresh marker or a moved version presents NOTHING; a stale one (its
    // holder never persisted) lets this holder present it once, counted as an ambiguous retry, not as a reuse. The persist (or an invalidation) clears it.
    let afterStaleMarker = false
    // the envelope, read from the database immediately before the marker and the call: OFF presents nothing and takes no marker (a refused mint leaves the row as it was)
    if (!(await envelopeOn())) return fail('admin_off')
    try {
      const claim = await tx(owner, (c) => claimRefresh(c, owner, version, IN_FLIGHT_WINDOW_SECONDS))
      if (!claim.claimed) return fail('lease_lost', true)
      if (claim.stale) {
        afterStaleMarker = true
        ambiguousRetry++
        emit({ event: 'mint', code: 'ambiguous_retry' })
      }
    } catch (e) {
      storageFailure(e)
      return fail('token_endpoint_unavailable', true)
    }
    if (leaseLost()) return fail('lease_lost', true) // checked immediately before the call: a lost lock means another holder may be refreshing this very token
    const out = await post(cfg, { grant_type: 'refresh_token', refresh_token: g.refreshToken! }, lease) // the one and only call; the lock's loss aborts it
    if (out.kind === 'aborted') return fail('lease_lost', true)
    if (out.kind === 'invalid_grant') {
      // refreshed less than one refresh TTL ago and still refused: it cannot be told apart from a crash before commit (the fence makes that rare), but it may be a
      // token used by someone else first. An admin counter, never a user-facing message
      if (!afterStaleMarker && Date.parse(g.meta.refreshedAt ?? g.meta.grantedAt) > now() - REFRESH_TTL_DAYS * 86_400_000) {
        possibleReuse++
        emit({ event: 'mint', code: 'possible_reuse' })
      }
      return invalidate(out.revoked ? 'grant_revoked' : 'grant_expired')
    }
    // the integration was deleted or disabled: the ADMIN's incident, not this user's. The grant is not touched (it works again the moment the integration is back),
    // and the caller records the slot as skipped(oauth_not_configured) without pausing anyone
    if (out.kind === 'invalid_client') {
      await tx(owner, (c) => releaseRefresh(c, owner, version)).catch((e) => storageFailure(e)) // the CLIENT was refused: the token was not spent
      return fail('oauth_not_configured')
    }
    if (out.kind !== 'ok') return fail('token_endpoint_unavailable', true)
    // The rotation, in its own commit and before the access token is used (a missing one keeps the stored token; a row sealed under an old key is re-sealed
    // under the primary one). A failed persist is retried, the PERSIST only: the token above is already spent.
    // The lease is checked here too, but a lost one does NOT skip the persist: the refresh token above is already spent, and saving its successor is fenced by
    // the compare-and-set on `version` (at most one holder's persist wins), so it can only help. What a lost lease forbids is USING the access token.
    // EVERY successful refresh is fenced: the persist below is a compare-and-set on `version` whether or not the platform rotated the token (without a
    // rotation the stored refresh token is re-sealed as it is: same value, new nonce, `version` + 1, `refreshed_at` = now). So of two holders that both got
    // through (a lost lock, an overlap) exactly one wins the compare-and-set and the other is `lease_lost`; the cost is one short write per mint.
    // A lost lease does NOT skip the persist: a spent refresh token's successor can only be saved this way, and the compare-and-set makes it safe.
    // What a lost lease forbids is USING the access token.
    const rotated = out.reply.refreshToken !== null
    const next = out.reply.refreshToken ?? g.refreshToken!
    let saved: number | null | undefined
    let keyGone = false // the persist failed because no live key could seal (the key store is down or the key was retired), not because the database is down
    for (let attempt = 1; attempt <= PERSIST_ATTEMPTS && saved === undefined; attempt++) {
      try {
        saved = await tx(owner, (c) => rotateRefreshToken(c, owner, clientHash, version, next, sealRing, { reload: reloadOf }))
      } catch (e) {
        if ((e as { code?: unknown })?.code === 'key_unavailable') keyGone = true
        storageFailure(e)
        if (attempt < PERSIST_ATTEMPTS && persistRetryDelay > 0) await new Promise((res) => setTimeout(res, persistRetryDelay * attempt))
      }
    }
    if (saved === undefined) {
      if (!rotated) return fail(keyGone ? 'key_unavailable' : 'token_endpoint_unavailable', true) // nothing was spent: the stored token still works, and this holder is unfenced, so it hands nothing out
      // definitively failed: the platform has consumed the stored refresh token and we cannot keep the new one. The grant is over; say so if the database lets us
      emit({ event: 'storage_error', code: 'rotation_lost' })
      return invalidate('grant_expired')
    }
    if (typeof saved === 'number') trace.after = saved
    if (saved === null) return fail('lease_lost', true) // fenced out: another holder's rotation (or the user) changed the row first. This access token is not used
    if (leaseLost()) return fail('lease_lost', true) // the lease was lost through the compare-and-set: the access token is not used
    return { pending: true, accessToken: out.reply.accessToken, expiresInSeconds: out.reply.expiresInSeconds }
  }

  async function mintOnce(owner: string, trace: MintTrace): Promise<MintResult> {
    const started = performance.now()
    const finish = (res: MintResult): MintResult => {
      const who = { ownerHash: userHash(owner), elapsedMs: Math.round(performance.now() - started) }
      emit(
        res.ok
          ? { event: 'mint', code: 'ok', mode: 'refreshed', ...who, ...(trace.before !== undefined ? { versionBefore: trace.before } : {}), ...(trace.after !== undefined ? { versionAfter: trace.after } : {}) }
          : { event: 'mint', code: res.code, transient: res.transient, ...who }
      )
      return res
    }
    const cfg = config()
    const r = await ring()
    if (r === 'key_unavailable') return finish(fail('key_unavailable', true))
    if (!cfg || !r) return finish(fail('oauth_not_configured'))
    // Every mint ends in a fenced write that seals the refresh token under the PRIMARY key. A decrypt-only ring (a stale key cache) cannot, so the refresh token
    // is not presented at all: a spent token with nowhere to save its successor would cost the user the grant. Transient, nothing changes.
    if (!r.canEncrypt) return finish(fail('key_unavailable', true))
    let release: OwnerLease
    try {
      release = await lock(owner)
    } catch (e) {
      storageFailure(e)
      return finish(fail('token_endpoint_unavailable', true))
    }
    let released = false
    const letGo = async () => {
      if (released) return
      released = true
      await release().catch(() => {})
    }
    try {
      const locked = await mintLocked(owner, cfg, r, release.signal, trace)
      if (!('pending' in locked)) return finish(locked)
      // The access token was fenced by the compare-and-set. The lock is released BEFORE it is used, and the lease is looked at again once the release has
      // completed: a lease that was lost through the release (or the connection that ended it) hands no token out. SCIM `Me` is the first use.
      await letGo()
      if (release.signal?.aborted) return finish(fail('lease_lost', true))
      const who = await identity(cfg, locked.accessToken, owner)
      if (!who.ok) return finish(who)
      if (release.signal?.aborted) return finish(fail('lease_lost', true))
      return finish({ ok: true, token: locked.accessToken, expiresAt: now() + locked.expiresInSeconds * 1000 })
    } finally {
      await letGo() // every other path: the lock goes last
    }
  }

  function mint(ownerEmail: string): Promise<MintResult> {
    const owner = lower(ownerEmail)
    if (!owner) return Promise.resolve(fail('not_authorized'))
    const joined = inflight.get(owner)
    if (joined) {
      // a second caller of the same owner shares the mint in flight: it presents nothing, and its own line says so (sched-obs)
      const started = performance.now()
      const trace = traces.get(owner)
      return joined.then((res) => {
        if (res.ok) emit({ event: 'mint', code: 'ok', mode: 'reused', ownerHash: userHash(owner), elapsedMs: Math.round(performance.now() - started), ...(trace?.before !== undefined ? { versionBefore: trace.before } : {}), ...(trace?.after !== undefined ? { versionAfter: trace.after } : {}) })
        return res
      })
    }
    const trace: MintTrace = {}
    traces.set(owner, trace)
    const run = mintOnce(owner, trace).finally(() => {
      inflight.delete(owner)
      traces.delete(owner)
    })
    inflight.set(owner, run)
    return run
  }

  /**
   * The keep-alive (§15.15.4): a grant not refreshed for KEEP_ALIVE_AFTER_DAYS is minted once, so its sliding refresh TTL never lapses. It is the same `mint`
   * (the lock, the fence, SCIM `active`, the owner check) and the access token is discarded: it never leaves this function. The ENGINE decides whom to ask
   * (owners with an enabled schedule); a grant that is not stale is left alone, so asking early costs one read.
   */
  async function keepAlive(ownerEmail: string): Promise<KeepAliveResult> {
    const owner = lower(ownerEmail)
    if (!owner) return fail('not_authorized')
    let meta: Awaited<ReturnType<typeof getGrantMeta>>
    try {
      meta = await tx(owner, (c) => getGrantMeta(c, owner))
    } catch (e) {
      storageFailure(e)
      return fail('token_endpoint_unavailable', true)
    }
    if (!meta) return fail('not_authorized')
    if (meta.state === 'invalid') return fail(GRANT_CODES.includes(String(meta.code)) ? (meta.code as GrantCode) : 'grant_expired')
    if (Date.parse(meta.refreshedAt ?? meta.grantedAt) > now() - KEEP_ALIVE_AFTER_DAYS * 86_400_000) return { ok: true, minted: false }
    const res = await mint(owner)
    return res.ok ? { ok: true, minted: true } : res
  }

  const counters = () => ({ possibleReuse, ambiguousRetry })

  async function state(ownerEmail: string): Promise<GrantView> {
    const owner = lower(ownerEmail)
    const capability: GrantView['capability'] = config() ? (deps.capability?.() ?? 'ok') : 'not_configured'
    const meta = owner ? await tx(owner, (c) => getGrantMeta(c, owner)) : null
    if (!meta) return { state: 'none', capability }
    if (meta.state === 'invalid') return { state: 'invalid', code: (GRANT_CODES.includes(String(meta.code)) ? meta.code : 'grant_expired') as GrantCode, capability }
    const soon = Date.parse(meta.sessionExpiresAt) - now() <= EXPIRING_WINDOW_DAYS * 86_400_000 // `expiring` is still active: schedules run until the date
    return { state: soon ? 'expiring' : 'active', sessionExpiresAt: meta.sessionExpiresAt, ...(meta.refreshedAt ? { lastRefreshedAt: new Date(meta.refreshedAt).toISOString() } : {}), capability }
  }

  async function revoke(ownerEmail: string): Promise<void> {
    const owner = lower(ownerEmail)
    if (!owner) return
    await tx(owner, (c) => deleteGrant(c, owner))
  }

  return { begin, complete, mint, keepAlive, counters, state, revoke }
}

let shared: OfflineGrant | null = null
/** The process's offline grant (production wiring: withTx as the owner, the key ring and the integration from the environment). */
export function sharedOfflineGrant(): OfflineGrant {
  return (shared ??= createOfflineGrant({ envelopeGate: readEnvelopePersisted, log: logGrantEvent }))
}
