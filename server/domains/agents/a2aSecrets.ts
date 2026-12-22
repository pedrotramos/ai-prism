// The app credential of an A2A agent, as a Unity Catalog secret reference (agents-t10, D112).
//
// The catalog stores only `catalog.schema.secret`. At call time the app's OWN service principal reads it:
//   GET {workspace}/api/2.1/unity-catalog/secrets/{catalog.schema.secret}?include_value=true      → the value is `effective_value`
//   docs: https://docs.databricks.com/aws/en/security/secrets/unity-catalog-secrets
// Access is governed in Unity Catalog: the admin grants READ SECRET (plus USE CATALOG and USE SCHEMA) to the app's service principal. A user's token is
// never used here, and the read goes through the same egress guard as every other A2A request.
//
// Cache (best practice for a credential): in memory only, per reference, short TTL (A2A_SECRET_TTL_MS, default 5 min, bounded 10 s to 15 min), one read
// shared by concurrent misses (single-flight), bounded in size. A value is never written to the database, a log line, an SSE event or an error: errors are
// a fixed code. When UC fails after an entry expired the old value is NOT served (fail closed) and the entry is gone. A caller that learns the value was
// refused (the remote answered 401/403) invalidates the entry and reads once more, so a rotation takes effect without a restart.
import { A2aError, a2aConfig, createGuardedFetch } from './a2aGuard.ts'

type Cfg = ReturnType<typeof a2aConfig>

export const SECRET_TTL_DEFAULT_MS = 300_000
export const SECRET_TTL_MIN_MS = 10_000
export const SECRET_TTL_MAX_MS = 900_000
const MAX_ENTRIES = 64
const PART = '[A-Za-z0-9_][A-Za-z0-9_-]{0,254}'
const REF_RE = new RegExp(`^${PART}\\.${PART}\\.${PART}$`)

/** Codes of a failed read: fixed, loggable, and the only thing a caller sees. */
export type SecretCode = 'invalid_secret_ref' | 'needs_secret' | 'secret_forbidden' | 'secret_not_found' | 'secret_unavailable'
export class SecretError extends Error {
  declare code: SecretCode
  constructor(code: SecretCode) {
    super(code)
    this.name = 'SecretError'
    this.code = code
  }
}

/** `catalog.schema.secret` (three identifier parts: no wildcard, path or query), or null. */
export function parseSecretRef(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return s.length <= 768 && REF_RE.test(s) ? s : null
}

export function secretTtlMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number.parseInt(String(env.A2A_SECRET_TTL_MS ?? ''), 10)
  if (!Number.isFinite(n)) return SECRET_TTL_DEFAULT_MS
  return Math.min(SECRET_TTL_MAX_MS, Math.max(SECRET_TTL_MIN_MS, n))
}

export interface SecretReader {
  read(ref: string): Promise<string>
  /** a fresh read that returns nothing: can the app read it right now? */
  check(ref: string): Promise<void>
  invalidate(ref: string): void
  size(): number
}
export interface SecretReaderDeps {
  /** the workspace base URL, or null when there is none */
  host: () => string | null
  /** the APP's service principal token, never a user's */
  token: () => Promise<string | null>
  cfg?: Cfg
  ttlMs?: number
  now?: () => number
  maxEntries?: number
}

export function createSecretReader(deps: SecretReaderDeps): SecretReader {
  const now = deps.now ?? Date.now
  const cache = new Map<string, { value: string; expires: number }>()
  const inflight = new Map<string, Promise<string>>()
  const ttl = () => deps.ttlMs ?? secretTtlMs()

  async function fetchValue(ref: string): Promise<string> {
    const base = deps.host()
    const token = await deps.token().catch(() => null)
    if (!base || !token) throw new SecretError('secret_unavailable')
    let url: URL
    try {
      url = new URL(`${base.replace(/\/+$/, '')}/api/2.1/unity-catalog/secrets/${ref}`)
      url.searchParams.set('include_value', 'true')
    } catch {
      throw new SecretError('secret_unavailable')
    }
    const cfg = deps.cfg ?? a2aConfig()
    const f = createGuardedFetch({ token, allowUrl: (u) => u.host.toLowerCase() === url.host.toLowerCase(), cfg })
    let res: Response
    try {
      res = await f(url, { headers: { accept: 'application/json' }, timeoutMs: 10_000, maxBytes: 64 * 1024 })
    } catch (e) {
      if (e instanceof A2aError) throw new SecretError('secret_unavailable')
      throw new SecretError('secret_unavailable')
    }
    if (res.status === 404) throw new SecretError('secret_not_found')
    if (res.status === 403) throw new SecretError('secret_forbidden')
    if (!res.ok) throw new SecretError('secret_unavailable') // 401 is the SP's own token: not the admin's to fix here
    let body: unknown
    try {
      body = await res.json()
    } catch {
      throw new SecretError('secret_unavailable')
    }
    const v = (body as { effective_value?: unknown } | null)?.effective_value
    if (typeof v !== 'string' || v === '') throw new SecretError('needs_secret')
    return v
  }

  const refOf = (ref: string) => {
    const r = parseSecretRef(ref)
    if (!r) throw new SecretError('invalid_secret_ref')
    return r
  }

  return {
    async read(input) {
      const ref = refOf(input)
      const hit = cache.get(ref)
      if (hit) {
        if (now() < hit.expires) return hit.value
        cache.delete(ref) // expired: never extended, not even when the next read fails
      }
      const pending = inflight.get(ref)
      if (pending) return pending
      const p = (async () => {
        try {
          const value = await fetchValue(ref)
          cache.delete(ref)
          cache.set(ref, { value, expires: now() + ttl() })
          while (cache.size > (deps.maxEntries ?? MAX_ENTRIES)) cache.delete(cache.keys().next().value as string)
          return value
        } finally {
          inflight.delete(ref)
        }
      })()
      inflight.set(ref, p)
      return p
    },
    async check(input) {
      await fetchValue(refOf(input))
    },
    invalidate(ref) {
      cache.delete(ref)
    },
    size: () => cache.size,
  }
}

let shared: SecretReader | null = null
/** The process reader: the workspace host of the app and its own service principal token. Shared so an admin's check and a call see one cache. */
export function sharedSecretReader(): SecretReader {
  shared ??= createSecretReader({
    host: () => {
      const h = String(process.env.DATABRICKS_HOST ?? '').trim()
      return h ? (/^https?:\/\//i.test(h) ? h : `https://${h}`) : null
    },
    token: async () => (await import('../../db/pool.ts')).appServiceToken(),
  })
  return shared
}
