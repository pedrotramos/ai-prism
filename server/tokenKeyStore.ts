// Where the key ring comes from (sched-g-t1 + sched-k-secret-scope, design-schedules-jobs.md §15.15.4, §15.20.5; r4: the DATABASE is the fence).
//
// A COMPOSITE provider. The rows of schedule_token_keys name every key's backend and address (aip_token_key_refs, migration 0057): Unity Catalog secrets, or a workspace
// secret scope the app SP created. The provider reads EACH recorded key from the backend its row names (decrypt, Grafana's provider split), and the highest LIVE key is the
// primary (encrypt). Where NEW keys go is the leader's business and the deploy's config (SCHEDULES_KEY_STORE): the app never switches on its own, never probes, and the old env
// ring AI_PRISM_TOKEN_KEYS is gone. Secret values never touch env, a file, the database or a log.
//
// A key that cannot be read costs ONLY itself: it is left out of the ring and named in `unreadable`, so a grant sealed with it is the transient key_unavailable (never "the key
// is wrong") and the card is warned `old_key_unreadable`. The ring fails only when the PRIMARY's key cannot be read. With a ring cached a failed refresh serves it DECRYPT-ONLY.
//
// WHICH key encrypts is decided by the database, not by any clock: a key is the primary only while its row exists with retired_at IS NULL (`live`). SAFETY does not rest on
// this choice or on how fresh the cache is: every seal is checked again, in the sealing transaction, against the key's row (server/db/scheduleGrants.ts sealUnderFence,
// aip_token_key_fence), and the leader closes that fence before it deletes anything. If the primary lives in a secret scope whose ACL is not exactly {app SP: MANAGE}
// (key_store_exposed), the ring decrypts and seals nothing new.
//
// Errors are TokenKeysError with a fixed code: key_unavailable (a store or the database unreachable, no ring cached, no key yet: transient, retried), uc_secrets_unavailable and
// key_store_unavailable (the app is not allowed, no scope, an unreadable value: the admin reason of D-7), key_store_misconfigured (the deploy's config: fails closed).
import { buildTokenKeyRing, TokenKeysError } from './tokenKeys.ts'
import type { TokenKeyRing } from './tokenKeys.ts'
import { createKeyStores, keyStoreConfig, keyStoreLocation, ucRef } from './keyStores.ts'
import type { KeyBackend, KeyStores } from './keyStores.ts'
import { UcSecretsError } from './domains/skills/ucSecrets.ts'
import { SecretScopesError } from './secretScopes.ts'
import { logger } from './log.ts'
import type { KeyRefRow } from './db/scheduleTokenKeys.ts'

// the names and the location of the UC keys live with the stores; re-exported because the rotation and the deploy parity tests read them from here
export { KEY_NAME_PREFIX, keySecretName, parseKeySecretName, keyNumber, keyStoreLocation } from './keyStores.ts'
export type { KeyRefRow } from './db/scheduleTokenKeys.ts'

/** The ring is held this long (the design's 10 minutes): an optimisation that spares store calls, not a safety bound. */
export const KEY_CACHE_TTL_MS = 10 * 60_000
/** After a failed refresh with a ring cached, how long before the next try. */
const STALE_RETRY_MS = 60_000
const B64_32_RE = /^[A-Za-z0-9+/]{43}=$/

export type KeyStoreWarning = 'key_store_exposed' | 'old_key_unreadable'

/** What the admin card shows about the key store (design §15.20.3): never a key, a value or an address of one. */
export interface KeyStoreStatus {
  backend: KeyBackend
  location: string
  /** why this backend (shown): `privilege_model_1_0` | `operator` | null */
  reason: string | null
  /** keys still read from a location other than the configured one (the drain after a backend switch) */
  draining: number
  warnings: KeyStoreWarning[]
  /** key ids the ring could not read */
  unreadable: string[]
  /** extra principals on the scope's ACL (key_store_exposed) */
  exposedPrincipals: string[]
}

export interface TokenKeyProvider {
  /**
   * The ring. `needId`: a key id a row names; when the cached ring lacks it (and it is not known to be unreadable) the ring is reloaded once, even inside the window.
   * `fresh`: reload now (a seal was fenced out: the key it used is no longer live).
   */
  ring(o?: { needId?: string; fresh?: boolean }): Promise<TokenKeyRing>
  /** Drops the cache: the next call reloads (the rotation leader calls it after it created or retired a key). */
  invalidate(): void
  /** The key store as the last successful load saw it. */
  status(): KeyStoreStatus
}

type KeyLog = { info: (msg: string) => void; warn: (msg: string) => void }
const defaultLog: KeyLog = { info: (m) => logger.info(m), warn: (m) => logger.warn(m) }

export interface KeyRingProviderOptions {
  stores: Partial<KeyStores>
  /** where NEW keys go (the deploy's config): only used here to tell what is draining and to name the card */
  configured: { backend: KeyBackend; location: string }
  /** `<catalog>.<schema>` that a UC row with no ref (from before 0057) is read from */
  ucLocation: string
  /** aip_token_key_refs */
  refs: () => Promise<KeyRefRow[]>
  now?: () => Date
  ttlMs?: number
  log?: KeyLog
  reason?: string | null
}

type Failure = 'unavailable' | 'forbidden' | 'not_found' | 'bad'

function failureOf(e: unknown): Failure {
  const code = (e as { code?: unknown } | null)?.code
  if (e instanceof UcSecretsError) return code === 'uc_unavailable' ? 'unavailable' : code === 'uc_forbidden' ? 'forbidden' : code === 'uc_not_found' ? 'not_found' : 'bad'
  if (e instanceof SecretScopesError) return code === 'scope_unavailable' ? 'unavailable' : code === 'scope_forbidden' ? 'forbidden' : code === 'scope_not_found' ? 'not_found' : 'bad'
  if (e instanceof TokenKeysError) return code === 'key_unavailable' ? 'unavailable' : 'bad'
  return 'unavailable'
}

function toTokenKeysError(e: unknown, backend: KeyBackend | null): TokenKeysError {
  if (e instanceof TokenKeysError) return e
  const f = failureOf(e)
  if (f === 'unavailable' || backend === null) return new TokenKeysError('key_unavailable', 'the token key ring cannot be read right now')
  return backend === 'uc'
    ? new TokenKeysError('uc_secrets_unavailable', 'Unity Catalog secrets are not available to the app')
    : new TokenKeysError('key_store_unavailable', 'the key store (secret scope) is not available to the app')
}

const byNumber = (a: { id: string }, b: { id: string }) => Number(a.id.slice(1)) - Number(b.id.slice(1))

export function createKeyRingProvider(o: KeyRingProviderOptions): TokenKeyProvider {
  const clock = o.now ?? (() => new Date())
  const ttl = o.ttlMs ?? KEY_CACHE_TTL_MS
  const log = o.log ?? defaultLog
  let cached: TokenKeyRing | null = null // the ring of the latest SUCCESSFUL read
  let current: TokenKeyRing | null = null // what callers get inside the window: `cached`, or its decrypt-only view after a failed refresh
  let validUntil = 0
  let inflight: Promise<TokenKeyRing> | null = null
  const gone = new Set<string>() // retired keys whose secret is gone (drained and deleted by the leader): read once, then left alone for the life of the process
  let status: KeyStoreStatus = { backend: o.configured.backend, location: o.configured.location, reason: o.reason ?? null, draining: 0, warnings: [], unreadable: [], exposedPrincipals: [] }

  function refOf(row: KeyRefRow): string | null {
    if (row.ref) return row.ref
    if (row.backend !== 'uc') return null
    try {
      return ucRef(o.ucLocation, row.id) // a row from before 0057: the name is derived from the location
    } catch {
      return null
    }
  }
  const sameLocation = (row: KeyRefRow, ref: string) => row.backend === o.configured.backend && o.stores[row.backend]?.locationOf(ref) === o.configured.location

  async function fetchRing(): Promise<{ ring: TokenKeyRing; status: KeyStoreStatus }> {
    const rows = [...(await o.refs())].sort(byNumber)
    const loaded: { id: string; key: Buffer; row: KeyRefRow; ref: string }[] = []
    const failed = new Map<string, { failure: Failure; row: KeyRefRow }>()
    for (const row of rows) {
      if (!row.live && gone.has(row.id)) continue
      const ref = refOf(row)
      const store = o.stores[row.backend]
      try {
        if (!ref || !store) throw new TokenKeysError('key_unavailable', 'no store for this key')
        const value = await store.read(ref)
        if (!B64_32_RE.test(value)) throw new TokenKeysError('uc_secrets_unavailable', 'a token key secret is not a 32-byte key')
        const key = Buffer.from(value, 'base64')
        if (key.length !== 32) throw new TokenKeysError('uc_secrets_unavailable', 'a token key secret is not a 32-byte key')
        loaded.push({ id: row.id, key, row, ref })
      } catch (e) {
        const failure = failureOf(e)
        if (failure === 'not_found' && !row.live) {
          gone.add(row.id) // a retired key whose secret the leader deleted after the drain: gone, expected
          continue
        }
        failed.set(row.id, { failure, row })
      }
    }
    const live = rows.filter((r) => r.live).sort((a, b) => byNumber(b, a))
    const primaryRow = live[0]
    const primaryFailure = primaryRow ? failed.get(primaryRow.id) : undefined
    if (primaryRow && primaryFailure) {
      // the PRIMARY cannot be read: transient when its store is unreachable, the admin reason (D-7) when the app is not allowed or the value is not a key
      throw primaryFailure.failure === 'unavailable'
        ? new TokenKeysError('key_unavailable', 'the token key ring cannot be read right now')
        : primaryFailure.row.backend === 'uc'
          ? new TokenKeysError('uc_secrets_unavailable', 'Unity Catalog secrets are not available to the app')
          : new TokenKeysError('key_store_unavailable', 'the key store (secret scope) is not available to the app')
    }
    if (loaded.length === 0) throw new TokenKeysError('key_unavailable', 'the token key ring is empty')

    // an exposed scope under the PRIMARY: the ring decrypts and seals nothing new. An unreadable ACL is a failed refresh, never "assume it is fine".
    let canEncrypt = !!primaryRow
    let exposedPrincipals: string[] = []
    const primary = primaryRow ? loaded.find((k) => k.id === primaryRow.id)! : null
    if (primary && primary.row.backend === 'secret_scope') {
      const store = o.stores.secret_scope
      const location = store?.locationOf(primary.ref)
      if (!store || !location) throw new TokenKeysError('key_unavailable', 'no store for this key')
      let health
      try {
        health = await store.inspect(location)
      } catch (e) {
        throw toTokenKeysError(e, 'secret_scope')
      }
      if (health.state !== 'ready') {
        canEncrypt = false
        exposedPrincipals = health.state === 'exposed' ? health.extra : []
      }
    }
    const unreadable = [...failed.keys()]
    const primaryId = (primary ?? loaded.reduce((a, b) => (byNumber(a, b) >= 0 ? a : b))).id
    const warnings: KeyStoreWarning[] = [...(primary && !canEncrypt ? (['key_store_exposed'] as const) : []), ...(unreadable.length ? (['old_key_unreadable'] as const) : [])]
    const draining = loaded.filter((k) => !sameLocation(k.row, k.ref)).length
    return {
      ring: buildTokenKeyRing(loaded.map((k) => ({ id: k.id, key: k.key })), primaryId, { canEncrypt, fenced: true, unreadable }),
      status: { backend: o.configured.backend, location: o.configured.location, reason: o.reason ?? null, draining, warnings, unreadable, exposedPrincipals }
    }
  }

  function load(): Promise<TokenKeyRing> {
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const next = await fetchRing()
        const ring = next.ring
        if (cached && cached.primaryId !== ring.primaryId) log.info(`token key ring: the primary key is now ${ring.primaryId}`)
        const unreadable = next.status.unreadable
        if (unreadable.length) log.warn(`token key ring: ${unreadable.length} key(s) cannot be read (old_key_unreadable)`)
        if (next.status.warnings.includes('key_store_exposed')) log.warn('token key ring: the secret scope can be read by others (key_store_exposed); nothing new is sealed')
        cached = next.ring
        current = next.ring
        status = next.status
        validUntil = clock().getTime() + ttl
        return next.ring
      } catch (e) {
        const err = toTokenKeysError(e, null)
        if (cached) {
          // the cached ring may hold a key that was retired since: it still DECRYPTS (rows sealed by it open), it never encrypts
          log.warn(`token key ring: refresh failed (${err.code}); serving the cached ring for decrypting only`)
          validUntil = clock().getTime() + STALE_RETRY_MS
          current = cached.decryptOnly()
          return current
        }
        log.warn(`token key ring: load failed (${err.code})`)
        throw err
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  return {
    async ring(opts) {
      const stale = !current || clock().getTime() >= validUntil || (opts?.needId && !current.get(opts.needId) && !current.unreadable.has(opts.needId))
      if (!opts?.fresh && !stale) return current!
      return load()
    },
    invalidate() {
      // the ring stays as the stale fallback; only its window ends
      validUntil = 0
    },
    status: () => ({ ...status, warnings: [...status.warnings], unreadable: [...status.unreadable], exposedPrincipals: [...status.exposedPrincipals] })
  }
}

export interface ProviderOptions {
  env?: Record<string, string | undefined>
  stores?: Partial<KeyStores>
  refs?: () => Promise<KeyRefRow[]>
  now?: () => Date
  log?: KeyLog
}

/** The process's provider, from the deploy's config (SCHEDULES_KEY_STORE and friends). A config the app cannot read fails CLOSED: the ring is never available. */
export function createTokenKeyProvider(o: ProviderOptions = {}): TokenKeyProvider {
  const env = o.env ?? process.env
  const cfg = keyStoreConfig(env)
  if (!cfg.ok) {
    const empty: KeyStoreStatus = { backend: 'uc', location: '', reason: null, draining: 0, warnings: [], unreadable: [], exposedPrincipals: [] }
    return {
      ring: async () => {
        throw new TokenKeysError('key_store_unavailable', 'the key store is not configured')
      },
      invalidate() {},
      status: () => ({ ...empty })
    }
  }
  const where = keyStoreLocation(env)
  return createKeyRingProvider({
    stores: o.stores ?? createKeyStores(env),
    configured: { backend: cfg.backend, location: cfg.location },
    ucLocation: `${where.catalog}.${where.schema}`,
    refs: o.refs ?? (async () => (await import('./db/scheduleTokenKeys.ts')).listKeyRefs()),
    now: o.now,
    log: o.log,
    reason: cfg.reason
  })
}
