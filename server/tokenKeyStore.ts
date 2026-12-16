// Where the token key ring comes from (sched-g-t1, design-schedules-jobs.md §15.15.4).
//
//   default                       UC secrets: `<catalog>.<schema>.schedules_token_key_k<N>`, listed and read through the app SP (server/ucSecrets.ts), held in memory
//                                 for 10 minutes. A key the rotation leader adds is picked up at the next refresh: no restart. The secret values never touch env, a
//                                 file, the database or a log.
//   SCHEDULES_KEY_STORE=secret_scope   the env ring AI_PRISM_TOKEN_KEYS (server/tokenKeys.ts). The operator's explicit choice for a metastore without UC secrets
//                                 (D-7 b): documented, disclosed on the admin card, never the default. Without the flag AI_PRISM_TOKEN_KEYS is IGNORED.
//
// The primary (the key that encrypts) is the highest key every replica has had time to load: a key younger than ADOPT_DELAY_MS is in the ring (it
// decrypts) but does not encrypt yet, so a replica whose cache is a little stale never meets a row sealed by a key it has not loaded. If it ever does
// (the clock of a list entry is missing), `ring({ needId })` reloads once.
//
// Errors are TokenKeysError with a fixed code: key_unavailable (UC unreachable or the schema holds no key yet, with no ring cached: transient, retried) and
// uc_secrets_unavailable (no grant, no schema, an unreadable value: the admin reason of D-7). With a ring cached a failed refresh keeps serving it.
import { buildTokenKeyRing, TokenKeysError, tokenKeysFromEnv } from './tokenKeys.ts'
import type { TokenKeyRing } from './tokenKeys.ts'
import { createUcSecretsApi, UcSecretsError } from './ucSecrets.ts'
import type { UcSecretsApi } from './ucSecrets.ts'
import { logger } from './log.ts'

export const KEY_NAME_PREFIX = 'schedules_token_key_'
/** The ring is held this long (the design's 10 minutes). */
export const KEY_CACHE_TTL_MS = 10 * 60_000
/** A new key decrypts at once and encrypts only after this: longer than the cache, so every replica has loaded it. */
export const ADOPT_DELAY_MS = 15 * 60_000
/** A create_time further in the future than this is clock skew or garbage, not a date: the key is aged from when this process first saw it. */
export const CLOCK_SKEW_MS = 60_000
/** After a failed refresh with a ring cached, how long before the next try. */
const STALE_RETRY_MS = 60_000
/** The only value of SCHEDULES_KEY_STORE that selects the env ring. */
export const ENV_KEY_STORE = 'secret_scope'

const ID_RE = /^k(0|[1-9][0-9]{0,2})$/
const B64_32_RE = /^[A-Za-z0-9+/]{43}=$/

export function keySecretName(id: string): string {
  if (!ID_RE.test(id)) throw new Error('a key id is k<N>')
  return `${KEY_NAME_PREFIX}${id}`
}

/** The key id of a UC secret name, or null when it is not one of ours. */
export function parseKeySecretName(name: string): string | null {
  if (typeof name !== 'string' || !name.startsWith(KEY_NAME_PREFIX)) return null
  const id = name.slice(KEY_NAME_PREFIX.length)
  return ID_RE.test(id) ? id : null
}

export const keyNumber = (id: string): number => Number(id.slice(1))

export interface TokenKeyProvider {
  readonly kind: 'uc' | 'env'
  /** The ring. `needId`: a key id a row names; when the cached ring lacks it the ring is reloaded once, even inside the window. */
  ring(o?: { needId?: string }): Promise<TokenKeyRing>
  /** Drops the cache: the next call reloads (the rotation leader calls it after it created or deleted a key). */
  invalidate(): void
}

type KeyLog = { info: (msg: string) => void; warn: (msg: string) => void }
const defaultLog: KeyLog = { info: (m) => logger.info(m), warn: (m) => logger.warn(m) }

export interface UcProviderOptions {
  api: UcSecretsApi
  catalog: string
  schema: string
  now?: () => Date
  ttlMs?: number
  log?: KeyLog
}

function toTokenKeysError(e: unknown): TokenKeysError {
  if (e instanceof TokenKeysError) return e
  if (e instanceof UcSecretsError) {
    return e.code === 'uc_unavailable'
      ? new TokenKeysError('key_unavailable', 'the token key ring cannot be read right now')
      : new TokenKeysError('uc_secrets_unavailable', 'Unity Catalog secrets are not available to the app')
  }
  return new TokenKeysError('key_unavailable', 'the token key ring cannot be read right now')
}

export function createUcTokenKeyProvider(o: UcProviderOptions): TokenKeyProvider {
  const clock = o.now ?? (() => new Date())
  const ttl = o.ttlMs ?? KEY_CACHE_TTL_MS
  const log = o.log ?? defaultLog
  let cached: TokenKeyRing | null = null // the ring of the latest SUCCESSFUL read
  let current: TokenKeyRing | null = null // what callers get inside the window: `cached`, or its decrypt-only view after a failed refresh
  let validUntil = 0
  // when THIS process first listed a key, for a key whose list entry carries no usable create_time (T0 Q-n): the adoption delay then counts from here
  const firstSeen = new Map<string, number>()
  let inflight: Promise<TokenKeyRing> | null = null

  async function fetchRing(): Promise<TokenKeyRing> {
    const entries = (await o.api.list(o.catalog, o.schema)).flatMap((e) => {
      const id = parseKeySecretName(e.name)
      return id ? [{ id, name: e.name, createdAt: e.createdAt }] : []
    })
    const loaded: { id: string; key: Buffer; createdAt: Date | null }[] = []
    for (const e of entries) {
      let value: string
      try {
        value = await o.api.getValue(o.catalog, o.schema, e.name)
      } catch (err) {
        if (err instanceof UcSecretsError && err.code === 'uc_not_found') continue // retired between the list and the read
        throw err
      }
      if (!B64_32_RE.test(value)) throw new TokenKeysError('uc_secrets_unavailable', 'a token key secret is not a 32-byte key')
      const key = Buffer.from(value, 'base64')
      if (key.length !== 32) throw new TokenKeysError('uc_secrets_unavailable', 'a token key secret is not a 32-byte key')
      loaded.push({ id: e.id, key, createdAt: e.createdAt })
    }
    if (loaded.length === 0) throw new TokenKeysError('key_unavailable', 'the token key ring is empty')
    const t = clock().getTime()
    for (const id of [...firstSeen.keys()]) if (!loaded.some((k) => k.id === id)) firstSeen.delete(id)
    for (const k of loaded) if (!firstSeen.has(k.id)) firstSeen.set(k.id, t)
    const byNumber = [...loaded].sort((a, b) => keyNumber(b.id) - keyNumber(a.id))
    // adoptable = old enough by the secret's own clock when it has a TRUSTWORTHY one, else by when this process first saw it. A create_time that is missing, not
    // finite or in the future beyond a small skew (r3) is not trustworthy: trusting it would keep an older key primary forever while the leader (which ages the
    // successor by its own clock) retires that key, and this replica would then seal a new grant with a key that no longer exists.
    const since = (k: { id: string; createdAt: Date | null }) => {
      const at = k.createdAt?.getTime()
      return at !== undefined && Number.isFinite(at) && at <= t + CLOCK_SKEW_MS ? at : firstSeen.get(k.id)!
    }
    const adopted = byNumber.filter((k) => t - since(k) >= ADOPT_DELAY_MS)
    // nothing adoptable (the bootstrap, or a boot that sees only untimed keys): the highest. A key that is too new is recoverable (a replica that does not know
    // it reloads on needId); a key about to be retired is not.
    const primary = adopted[0] ?? byNumber[0]!
    return buildTokenKeyRing(loaded.map((k) => ({ id: k.id, key: k.key })), primary.id)
  }

  function load(): Promise<TokenKeyRing> {
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const ring = await fetchRing()
        if (cached && cached.primaryId !== ring.primaryId) log.info(`token key ring: the primary key is now ${ring.primaryId}`)
        cached = ring
        current = ring
        validUntil = clock().getTime() + ttl
        return ring
      } catch (e) {
        const err = toTokenKeysError(e)
        if (cached) {
          // r2/2: the cached ring may hold a key the leader has retired since: it still DECRYPTS (rows sealed by it open), it never encrypts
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
    kind: 'uc',
    async ring(opts) {
      if (current && clock().getTime() < validUntil && !(opts?.needId && !current.get(opts.needId))) return current
      return load()
    },
    invalidate() {
      // the ring stays as the stale fallback; only its window ends
      validUntil = 0
    }
  }
}

/** The catalog and schema of the key secrets: the app's own (TOOLS_CATALOG / TOOLS_SCHEMA), unless SCHEDULES_KEY_CATALOG / SCHEDULES_KEY_SCHEMA say otherwise. */
export function keyStoreLocation(env: Record<string, string | undefined> = process.env): { catalog: string; schema: string } {
  const pick = (...v: (string | undefined)[]) => v.map((x) => String(x ?? '').trim()).find(Boolean)
  return { catalog: pick(env.SCHEDULES_KEY_CATALOG, env.TOOLS_CATALOG) ?? 'ai_prism', schema: pick(env.SCHEDULES_KEY_SCHEMA, env.TOOLS_SCHEMA) ?? 'default' }
}

export interface ProviderOptions {
  env?: Record<string, string | undefined>
  api?: UcSecretsApi
  catalog?: string
  schema?: string
  now?: () => Date
  log?: KeyLog
}

/** UC secrets, unless SCHEDULES_KEY_STORE is exactly `secret_scope` (then the env ring). */
export function createTokenKeyProvider(o: ProviderOptions = {}): TokenKeyProvider {
  const env = o.env ?? process.env
  if (env.SCHEDULES_KEY_STORE === ENV_KEY_STORE) {
    let ring: TokenKeyRing | null = null
    return {
      kind: 'env',
      async ring() {
        ring ??= tokenKeysFromEnv(env)
        return ring
      },
      invalidate() {}
    }
  }
  const where = keyStoreLocation(env)
  return createUcTokenKeyProvider({ api: o.api ?? createUcSecretsApi(), catalog: o.catalog ?? where.catalog, schema: o.schema ?? where.schema, now: o.now, log: o.log })
}
