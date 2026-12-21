// Short-TTL cache of UC function resolutions (QA r1 #4). Resolving a client UC ref costs 2 warehouse statements; a session's repeat turns cost 0.
// Scope: workspace host + user identity + the exact catalog.schema.function, so one user's grants never answer for another and nothing crosses
// workspaces. Only positive resolutions are kept (a miss is re-asked: it is one statement and not worth a negative entry an attacker could fill).
// Bounded (MAX_ENTRIES, oldest out) and cleared when the org tool policy is changed on this instance; the TTL bounds every other replica.

export const UC_RESOLVE_TTL_MS = 5 * 60 * 1000
export const UC_RESOLVE_MAX_ENTRIES = 500

const entries = new Map<string, { at: number; value: unknown }>()

function scope(email: string) {
  return `${process.env.DATABRICKS_HOST || ''}\u0000${String(email).toLowerCase()}`
}
const keyOf = (email: string, c: string, s: string, n: string) => `${scope(email)}\u0000${c}\u0000${s}\u0000${n}`

export function ucResolveCacheGet(email: string, c: string, s: string, n: string, now = Date.now()): unknown | undefined {
  const k = keyOf(email, c, s, n)
  const hit = entries.get(k)
  if (!hit) return undefined
  if (now - hit.at > UC_RESOLVE_TTL_MS) {
    entries.delete(k)
    return undefined
  }
  return hit.value
}

export function ucResolveCachePut(email: string, c: string, s: string, n: string, value: unknown, now = Date.now()) {
  const k = keyOf(email, c, s, n)
  entries.delete(k)
  entries.set(k, { at: now, value })
  while (entries.size > UC_RESOLVE_MAX_ENTRIES) entries.delete(entries.keys().next().value as string)
}

export function clearUcResolveCache() {
  entries.clear()
}
export const ucResolveCacheSize = () => entries.size
