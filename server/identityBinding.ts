// Identity binding: the e-mail in x-forwarded-email must belong to the token in
// x-forwarded-access-token.
//
// Why: every query is scoped by the e-mail header (WHERE user_email) and the
// Lakebase pool authenticates as the app's service principal, not as the user.
// The Apps proxy sets both headers, but nothing checked that they agree. A
// request that reaches the process without going through the proxy (or a proxy
// that ever passed a client header through) could pair `x-forwarded-email:
// <anyone, the owner included>` with any token string and read that person's
// chats. Resolving the token's owner through the workspace (SCIM /Me, the same
// call authz.js uses for groups) closes that: a forged header with a garbage
// or someone else's token gets 401.
//
// Availability first, but not for writes (S-01, D19 = B). In ENFORCE mode only, when
// the workspace can't answer (timeout, 5xx, a 403 for a missing scope, no
// DATABRICKS_HOST): a plain read goes through with a rate-limited warning, while
// a mutation, every admin route (any method) and the OAuth start/callback GETs
// fail closed with 503 identity_unverified (Retry-After). The rule lives in
// identityPolicy.ts; requireAdmin keeps a second check, and an implicit OPTIONS
// is checked before routing (bindIdentityPreflight). warn mode is observe-only
// and allows as before. A definite answer ("this token is invalid" or "belongs
// to someone else") blocks as before; verified requests are unaffected.
//
// IDENTITY_BINDING=enforce|warn|off. Default: enforce inside the Apps runtime,
// off in local dev (LOCAL_DEV_MODE has no real token to check).
import { createHash } from 'node:crypto'
import { APPS_RUNTIME_MARKERS, identityKey, requestIdentity } from './requestIdentity.ts'
import { fetchScimMe, workspaceHost } from './authz.ts'
import { logger } from './log.ts'
import { failsClosedWhileUnverified, pathOf } from './identityPolicy.ts'

type Env = Record<string, string | undefined>
type Resolved = { ok: true; identities: string[] } | { ok: false; invalid?: boolean }
type LookupResult = { kind: 'resolved'; identities: string[] } | { kind: 'invalid' } | { kind: 'unverified'; error: string }

const MODES = new Set(['enforce', 'warn', 'off'])
export const RESOLVED_TTL_MS = 5 * 60 * 1000
// "couldn't verify" is cached briefly so an outage costs one lookup per token
// per 30 s instead of one per request, and recovers on its own
export const UNVERIFIED_TTL_MS = 30 * 1000
/** Seconds a client should wait before retrying after identity_unverified: the unverified cache TTL. */
const UNVERIFIED_RETRY_AFTER_S = Math.ceil(UNVERIFIED_TTL_MS / 1000)
export const MAX_ENTRIES = 5000
export const WARN_EVERY_MS = 60 * 1000
const RESOLVE_TIMEOUT_MS = 3000

export function identityBindingMode(env: Env = process.env): string {
  const v = String(env.IDENTITY_BINDING ?? '').trim().toLowerCase()
  if (MODES.has(v)) return v
  // unset or a typo: the safe default for where we are running
  return APPS_RUNTIME_MARKERS.some((name) => String(env[name] ?? '').trim()) ? 'enforce' : 'off'
}

/**
 * Default resolver: SCIM /Me with the token itself.
 * → { ok: true, identities: [...] } | { ok: false, invalid: true }; throws when
 * the answer is not definite (the caller treats that as "can't verify").
 * Classification from live workspace responses: 401 for a garbage or forged
 * token, 403 "Invalid access token" for a well-formed unknown one.
 */
export function scimMeResolver({ fetchImpl = fetch, host = workspaceHost, timeoutMs = RESOLVE_TIMEOUT_MS }: { fetchImpl?: typeof fetch; host?: () => string; timeoutMs?: number } = {}) {
  return async function resolve(token?: string | null): Promise<Resolved> {
    const base = host()
    if (!base) throw new Error('DATABRICKS_HOST not set')
    const res = await fetchScimMe(token, {
      attributes: 'userName,emails',
      fetchImpl,
      base,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.ok) {
      // only userName and emails[].value prove ownership of the forwarded e-mail;
      // applicationId (service principals) is deliberately not accepted
      const d = (await res.json()) as { userName?: unknown; emails?: { value?: unknown }[] } // SCIM body, read defensively below
      const identities = [d.userName, ...(d.emails || []).map((e) => e?.value)]
        .filter((v): v is string => typeof v === 'string' && !!v.trim())
      // a 200 is a definite answer: no userName/emails (e.g. a service principal)
      // means the token owns no user identity → mismatch, not "can't verify"
      return { ok: true, identities }
    }
    if (res.status === 401) return { ok: false, invalid: true }
    if (res.status === 403) {
      const text = await res.text().catch(() => '')
      if (/invalid access token/i.test(text)) return { ok: false, invalid: true }
    }
    throw new Error(`SCIM /Me HTTP ${res.status}`)
  }
}

/** The 503 sent while the identity could not be verified. Same {error, code} shape as admin_required; the client maps the key to its own copy. Carries no token or request text. */
export function sendIdentityUnverified(res: { status(code: number): { json(body: unknown): unknown }; setHeader?(name: string, value: string): unknown }): unknown {
  res.setHeader?.('Retry-After', String(UNVERIFIED_RETRY_AFTER_S))
  return res.status(503).json({ error: 'identity_unverified', code: 'identity_unverified' })
}

function tokenHash(token: unknown): string {
  return createHash('sha256').update(String(token)).digest('hex')
}

export function createIdentityBinding({
  resolve = scimMeResolver() as (token?: string | null) => Promise<Resolved | null | undefined>,
  mode = () => identityBindingMode(),
  now = Date.now,
  log = (msg: string) => logger.warn(msg),
  maxEntries = MAX_ENTRIES,
}: {
  resolve?: (token?: string | null) => Promise<Resolved | null | undefined>
  mode?: () => string
  now?: () => number
  log?: (msg: string) => unknown
  maxEntries?: number
} = {}) {
  // sha256(token) -> { exp, value: Promise<{ kind, identities? }> }; Map order = LRU order
  const cache = new Map<string, { exp: number; value: Promise<LookupResult> }>()
  const lastWarn = new Map<string, number>()

  function warn(kind: string, msg: string) {
    const t = now()
    if (t - (lastWarn.get(kind) ?? -Infinity) < WARN_EVERY_MS) return
    lastWarn.set(kind, t)
    log(`identity-binding: ${msg}`)
  }

  function lookup(token?: string | null): Promise<LookupResult> {
    const key = tokenHash(token)
    const hit = cache.get(key)
    if (hit && hit.exp > now()) {
      cache.delete(key) // refresh recency
      cache.set(key, hit)
      return hit.value
    }
    if (hit) cache.delete(key)
    const entry: { exp: number; value: Promise<LookupResult> } = {
      exp: now() + RESOLVED_TTL_MS,
      value: null as unknown as Promise<LookupResult>, // assigned right below, before anything reads it
    }
    entry.value = Promise.resolve()
      .then(() => resolve(token))
      .then(
        (r): LookupResult =>
          r?.ok
            ? { kind: 'resolved', identities: r.identities.map(identityKey) }
            : ({ kind: r?.invalid ? 'invalid' : 'unverified', error: 'resolver returned no answer' } as LookupResult), // an 'invalid' result carries a spare `error`, as before
        (e): LookupResult => ({ kind: 'unverified', error: (e as { message?: string } | null)?.message || String(e) })
      )
      .then((result) => {
        if (result.kind === 'unverified') entry.exp = Math.min(entry.exp, now() + UNVERIFIED_TTL_MS)
        return result
      })
    cache.set(key, entry)
    while (cache.size > maxEntries) cache.delete(cache.keys().next().value as string) // size > 0 here
    return entry.value
  }

  async function middleware(req: { token?: string | null; email?: unknown; method?: string; originalUrl?: string; url?: string; identityUnverified?: boolean }, res: { status(code: number): { json(body: unknown): unknown }; setHeader?(name: string, value: string): unknown }, next: (err?: unknown) => unknown) {
    const m = mode()
    if (m === 'off') return next()
    const result = await lookup(req.token)
    if (result.kind === 'unverified') {
      // S-01 applies in enforce only: warn is observe-only and keeps allowing everything it allowed before
      if (m === 'enforce' && failsClosedWhileUnverified(req.method, req.originalUrl ?? req.url)) {
        // a stream already open is not torn down: only a new request is refused (a turn starts with a POST)
        warn('unverified:refuse', `could not verify the forwarded token, refusing a request with 503 identity_unverified (${result.error})`)
        return sendIdentityUnverified(res)
      }
      // a read is allowed; requireAdmin still refuses it if the route turns out to be an admin route, and /api/models skips its admin cleanup
      if (m === 'enforce') req.identityUnverified = true
      warn('unverified', `could not verify the forwarded token, allowing a read-only request (${result.error})`)
      return next()
    }
    const claimed = identityKey(req.email)
    // satisfied when the header e-mail equals /Me userName OR any emails[].value
    // (both sides via identityKey: case-insensitive); only "none matches" rejects
    if (result.kind === 'resolved' && result.identities.includes(claimed)) return next()
    const code = result.kind === 'invalid' ? 'invalid_token' : 'identity_mismatch'
    if (m === 'warn') {
      warn(code, `${code}: ${code === 'invalid_token' ? 'invalid forwarded token' : 'x-forwarded-email does not match the token owner (userName or emails[])'} (IDENTITY_BINDING=warn, allowed)`)
      return next()
    }
    warn(`reject:${code}`, `rejected a request: ${code}`)
    return res.status(401).json(
      code === 'invalid_token'
        ? { error: 'Token de acesso inválido.', code }
        : { error: 'A identidade do cabeçalho não confere com o token de acesso.', code }
    )
  }

  return { middleware, lookup }
}

// the app-wide instance used by auth() in server/index.js
const appBinding = createIdentityBinding()
/**
 * Pre-routing guard (S-01): Express answers an implicit OPTIONS without running any route middleware, so auth() never sees it.
 * For an OPTIONS on an admin path it runs the same identity check here, before routing. Everything else passes untouched.
 */
export function bindIdentityPreflight(req: { method?: string; originalUrl?: string; url?: string; headers?: Record<string, unknown> }, res: Parameters<typeof appBinding.middleware>[1], next: (err?: unknown) => unknown): void {
  const url = req.originalUrl ?? req.url
  if (String(req.method).toUpperCase() !== 'OPTIONS' || !failsClosedWhileUnverified('OPTIONS', pathOf(url))) return void next()
  const { email, token } = requestIdentity(req as never) as { email?: string; token?: string }
  if (!email || !token) return void next()
  appBinding.middleware({ email, token, method: 'OPTIONS', originalUrl: String(url) }, res, next).catch(next)
}

export function bindIdentity(req: object, res: Parameters<typeof appBinding.middleware>[1], next: (err?: unknown) => unknown): void {
  // the middleware reads only token and email
  appBinding.middleware(req as Parameters<typeof appBinding.middleware>[0], res, next).catch(next)
}
