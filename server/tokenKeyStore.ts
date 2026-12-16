// Where the token key ring comes from (sched-g-t1, design-schedules-jobs.md §15.15.4; r4: the DATABASE is the fence).
//
//   default                       UC secrets: `<catalog>.<schema>.schedules_token_key_k<N>`, listed and read through the app SP (server/ucSecrets.ts), held in memory
//                                 for 10 minutes. A key the rotation leader adds is picked up at the next refresh: no restart. The secret values never touch env, a
//                                 file, the database or a log.
//   SCHEDULES_KEY_STORE=secret_scope   the env ring AI_PRISM_TOKEN_KEYS (server/tokenKeys.ts). The operator's explicit choice for a metastore without UC secrets
//                                 (D-7 b): documented, disclosed on the admin card, never the default. Without the flag AI_PRISM_TOKEN_KEYS is IGNORED.
//
// WHICH key encrypts is decided by the database, not by any clock: schedule_token_keys holds one row per key the leader recorded, and a key is the primary only while
// its row exists with retired_at IS NULL (`live`). The highest such key encrypts; every key in UC decrypts. A UC secret with no live row (the leader has not recorded it
// yet, or it is retired) never encrypts. SAFETY does not rest on this choice or on how fresh the cache is: every seal is checked again, in the sealing transaction,
// against the key's row (server/db/scheduleGrants.ts sealUnderFence, aip_token_key_fence), and the leader closes that fence before it deletes anything. A stale
// replica's seal with a retired key fails there and is redone with the current key. So no create_time, cache TTL, first-seen time or refresh timing matters for safety.
//
// Errors are TokenKeysError with a fixed code: key_unavailable (UC or the database unreachable, no ring cached, no key yet: transient, retried) and
// uc_secrets_unavailable (no grant, no schema, an unreadable value: the admin reason of D-7). With a ring cached a failed refresh serves it DECRYPT-ONLY.
import { buildTokenKeyRing, TokenKeysError, tokenKeysFromEnv } from './tokenKeys.ts'
import type { TokenKeyRing } from './tokenKeys.ts'
import { createUcSecretsApi, UcSecretsError } from './ucSecrets.ts'
import type { UcSecretsApi } from './ucSecrets.ts'
import { logger } from './log.ts'

export const KEY_NAME_PREFIX = 'schedules_token_key_'
/** The ring is held this long (the design's 10 minutes): an optimisation that spares UC calls, not a safety bound. */
export const KEY_CACHE_TTL_MS = 10 * 60_000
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
  /**
   * The ring. `needId`: a key id a row names; when the cached ring lacks it the ring is reloaded once, even inside the window. `fresh`: reload now (a seal was
   * fenced out: the key it used is no longer live).
   */
  ring(o?: { needId?: string; fresh?: boolean }): Promise<TokenKeyRing>
  /** Drops the cache: the next call reloads (the rotation leader calls it after it created or retired a key). */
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
  /** The ids of the keys whose row in schedule_token_keys is live (exists, not retired). Without it every key in UC counts as live (unit tests of the loader only). */
  live?: () => Promise<ReadonlySet<string>>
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
  let inflight: Promise<TokenKeyRing> | null = null

  async function fetchRing(): Promise<TokenKeyRing> {
    const entries = (await o.api.list(o.catalog, o.schema)).flatMap((e) => {
      const id = parseKeySecretName(e.name)
      return id ? [{ id, name: e.name }] : []
    })
    const loaded: { id: string; key: Buffer }[] = []
    for (const e of entries) {
      let value: string
      try {
        value = await o.api.getValue(o.catalog, o.schema, e.name)
      } catch (err) {
        if (err instanceof UcSecretsError && err.code === 'uc_not_found') continue // deleted between the list and the read
        throw err
      }
      if (!B64_32_RE.test(value)) throw new TokenKeysError('uc_secrets_unavailable', 'a token key secret is not a 32-byte key')
      const key = Buffer.from(value, 'base64')
      if (key.length !== 32) throw new TokenKeysError('uc_secrets_unavailable', 'a token key secret is not a 32-byte key')
      loaded.push({ id: e.id, key })
    }
    if (loaded.length === 0) throw new TokenKeysError('key_unavailable', 'the token key ring is empty')
    const liveIds = o.live ? await o.live() : null
    const byNumber = [...loaded].sort((a, b) => keyNumber(b.id) - keyNumber(a.id))
    const primary = byNumber.find((k) => !liveIds || liveIds.has(k.id))
    // no key has a live row (the leader has not recorded k1 yet): the ring decrypts, it does not encrypt
    return buildTokenKeyRing(loaded, (primary ?? byNumber[0]!).id, { canEncrypt: !!primary, fenced: true })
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
    kind: 'uc',
    async ring(opts) {
      if (!opts?.fresh && current && clock().getTime() < validUntil && !(opts?.needId && !current.get(opts.needId))) return current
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
  live?: () => Promise<ReadonlySet<string>>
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
  return createUcTokenKeyProvider({
    api: o.api ?? createUcSecretsApi(),
    catalog: o.catalog ?? where.catalog,
    schema: o.schema ?? where.schema,
    now: o.now,
    log: o.log,
    live: o.live ?? (async () => (await import('./db/scheduleTokenKeys.ts')).liveKeyIds())
  })
}
