// Org tool policy read, FAILING CLOSED (security C-03). The policy table only holds explicit admin decisions and an absent key means "enabled", so a
// failed read that degraded to `{}` re-enabled every group an administrator had switched off. Here a rejected or timed-out read gives either
//   1. the last-known-good policy, when one was read in the last POLICY_LKG_TTL_MS (5 min, the same org-wide table for every user), or
//   2. a policy with every admin-disableable group OFF (python, image, web, Genie, vector search, UC, MCP, memory, agents, schedules),
// and says so: one warning per read, and `degraded: true` so the turn tells the user that some tools are temporarily unavailable.

import { getToolPolicy } from './db/toolPolicy.ts'
import { logger } from './log.ts'

export const POLICY_READ_TIMEOUT_MS = 4000
export const POLICY_LKG_TTL_MS = 5 * 60 * 1000

// every key the app reads from the policy: the tool groups (server/domains/chat/tools.ts TOOL_GROUP_KEYS, kept equal by a test), the agent sources and schedules
export const FAIL_CLOSED_KEYS = [
  'python', 'genie-one', 'image-gen', 'web-search', 'genie', 'vector-search', 'uc', 'mcp-external', 'memory', 'agents',
  'agents.studio', 'agents.a2a', 'agents.unity', 'schedules',
] as const

export type PolicyMap = Record<string, boolean>
export interface PolicyRead { policy: PolicyMap; degraded: boolean; source: 'db' | 'last-known-good' | 'fail-closed' }
export interface PolicyDeps {
  get?: (email: string, token: string) => Promise<PolicyMap>
  now?: () => number
  timeoutMs?: number
  ttlMs?: number
  warn?: (msg: string, meta: Record<string, unknown>) => void
}

export function failClosedPolicy(): PolicyMap {
  return Object.fromEntries(FAIL_CLOSED_KEYS.map((k) => [k, false]))
}

// Last-known-good slots, keyed by workspace host (the policy table is org-wide; a slot never answers for another workspace). `seq` is a monotonic
// number taken when a read STARTS: a slower, older read finishing last cannot replace a newer one.
const lkgBy = new Map<string, { policy: PolicyMap; at: number; seq: number }>()
let seqCounter = 0
const lkgScope = () => process.env.DATABRICKS_HOST || ''
export function resetToolPolicyCache() {
  lkgBy.clear()
}

/** The localized notice shown when the policy could not be read and the groups were withheld (chat turns and Studio agent flows). */
export const TOOL_POLICY_NOTICE = {
  pt: 'ℹ️ Algumas ferramentas estão temporariamente indisponíveis; respondi sem elas.',
  en: 'ℹ️ Some tools are temporarily unavailable; I answered without them.',
  es: 'ℹ️ Algunas herramientas no están disponibles temporalmente; respondí sin ellas.',
} as const

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const t = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error('tool policy read timed out')), ms)
  })
  return Promise.race([p, t]).finally(() => clearTimeout(timer))
}

/** Reads the org tool policy once. Never throws; never degrades to "everything enabled". */
export async function readToolPolicy(email: string, token: string, deps: PolicyDeps = {}): Promise<PolicyRead> {
  const get = deps.get ?? ((e: string, t: string) => getToolPolicy(e, t) as Promise<PolicyMap>)
  const now = deps.now ?? Date.now
  const ttl = deps.ttlMs ?? POLICY_LKG_TTL_MS
  const warn = deps.warn ?? ((m: string, meta: Record<string, unknown>) => logger.warn(m, meta))
  const seq = ++seqCounter
  const scope = lkgScope()
  try {
    const policy = await withTimeout(Promise.resolve().then(() => get(email, token)), deps.timeoutMs ?? POLICY_READ_TIMEOUT_MS)
    const cur = lkgBy.get(scope)
    if (!cur || seq > cur.seq) lkgBy.set(scope, { policy: { ...policy }, at: now(), seq })
    return { policy, degraded: false, source: 'db' }
  } catch (e) {
    const lkg = lkgBy.get(scope)
    const fresh = lkg && now() - lkg.at <= ttl ? lkg : null
    warn(fresh ? 'tool policy read failed, using the last known policy' : 'tool policy read failed, tool groups fail closed', { err: e, ageMs: lkg ? now() - lkg.at : null })
    return fresh ? { policy: { ...fresh.policy }, degraded: false, source: 'last-known-good' } : { policy: failClosedPolicy(), degraded: true, source: 'fail-closed' }
  }
}
