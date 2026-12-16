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
  let cached: TokenKeyRing | null = null
  let validUntil = 0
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
    const byNumber = [...loaded].sort((a, b) => keyNumber(b.id) - keyNumber(a.id))
    const adopted = byNumber.filter((k) => !k.createdAt || t - k.createdAt.getTime() >= ADOPT_DELAY_MS)
    // nothing old enough (the bootstrap): the oldest key, the only one every replica can be assumed to share
    const primary = adopted[0] ?? byNumber[byNumber.length - 1]!
    return buildTokenKeyRing(loaded.map((k) => ({ id: k.id, key: k.key })), primary.id)
  }

  function load(): Promise<TokenKeyRing> {
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const ring = await fetchRing()
        if (cached && cached.primaryId !== ring.primaryId) log.info(`token key ring: the primary key is now ${ring.primaryId}`)
        cached = ring
        validUntil = clock().getTime() + ttl
        return ring
      } catch (e) {
        const err = toTokenKeysError(e)
        if (cached) {
          log.warn(`token key ring: refresh failed (${err.code}); serving the cached ring`)
          validUntil = clock().getTime() + STALE_RETRY_MS
          return cached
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
      if (cached && clock().getTime() < validUntil && !(opts?.needId && !cached.get(opts.needId))) return cached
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
