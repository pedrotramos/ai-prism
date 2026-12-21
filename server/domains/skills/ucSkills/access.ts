// canUse: may THIS caller read a released UC skill right now? (SK2)
//
// The spike measured that the user's token reaches UC skills only through the Files API under /Skills (volumes: /Volumes). So the
// check is a read of SKILL.md with the CALLER's own token: 200 is access; 401/403/404 is no access; anything else (429, 5xx, a network
// error, a missing token) is "unknown". Callers fail closed on everything that is not 'ok': a skill the caller cannot be shown to be
// able to read never reaches the prompt, the router or the "/" menu. The app service principal's token is never used here.
//
// Cached per (user, release): at most 5 minutes for a definite answer (a UC revoke takes effect within it), a few seconds for
// "unknown" (a flaky Files API is retried soon, not on every turn). Concurrent checks of one key share one request. Bounded.
import { workspaceHost } from '../../../authz.ts'
import { readSkillMdStatus } from './source.ts'

export type Access = 'ok' | 'denied' | 'unknown'
export interface AccessTarget {
  id: number
  source: string
  skillName: string
}
export interface AccessChecker {
  check(email: string, token: string | null | undefined, target: AccessTarget): Promise<Access>
  canUse(email: string, token: string | null | undefined, target: AccessTarget): Promise<boolean>
  clear(): void
  size(): number
}
export interface AccessDeps {
  host: string
  fetchImpl?: typeof fetch
  now?: () => number
  ttlMs?: number
  unknownTtlMs?: number
  maxEntries?: number
}

export const ACCESS_TTL_MS = 5 * 60 * 1000
export const ACCESS_UNKNOWN_TTL_MS = 15 * 1000
const MAX_ENTRIES = 5000

const accessOf = (status: number): Access => (status === 200 ? 'ok' : status === 401 || status === 403 || status === 404 ? 'denied' : 'unknown')

export function createAccessChecker(deps: AccessDeps): AccessChecker {
  const now = deps.now || Date.now
  const ttl = Math.min(deps.ttlMs ?? ACCESS_TTL_MS, ACCESS_TTL_MS)
  const unknownTtl = deps.unknownTtlMs ?? ACCESS_UNKNOWN_TTL_MS
  const max = deps.maxEntries ?? MAX_ENTRIES
  const cache = new Map<string, { access: Access; until: number }>()
  const inflight = new Map<string, Promise<Access>>()

  const check: AccessChecker['check'] = async (email, token, target) => {
    if (!token) return 'unknown'
    const key = `${email}\n${target.id}`
    const hit = cache.get(key)
    if (hit && hit.until > now()) return hit.access
    const running = inflight.get(key)
    if (running) return running
    const p = (async () => {
      const access = accessOf(await readSkillMdStatus(target.source, { name: target.skillName }, token, { host: deps.host, fetchImpl: deps.fetchImpl }))
      cache.delete(key)
      cache.set(key, { access, until: now() + (access === 'unknown' ? unknownTtl : ttl) })
      while (cache.size > max) cache.delete(cache.keys().next().value as string)
      return access
    })().finally(() => inflight.delete(key))
    inflight.set(key, p)
    return p
  }
  return { check, canUse: async (e, t, tg) => (await check(e, t, tg)) === 'ok', clear: () => cache.clear(), size: () => cache.size }
}

let shared: AccessChecker | null = null
let override: AccessChecker | null = null
/** The app's checker (host read when first used). */
export function ucAccess(): AccessChecker {
  return override || (shared ||= createAccessChecker({ host: workspaceHost() }))
}
/** Tests swap the checker; null restores the real one. */
export function setUcAccessChecker(c: AccessChecker | null): void {
  override = c
}
