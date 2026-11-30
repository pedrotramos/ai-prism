// The Lakebase project UID that system.billing.usage reports in
// usage_metadata.project_id for Autoscaling compute and storage. Billing carries
// the UID, not the project name, so it is resolved here:
//   1. AI_PRISM_LAKEBASE_PROJECT_ID (written at deploy; always wins), else
//   2. GET /api/2.0/postgres/projects/<name> -> uid, with the app's own service
//      principal token, where <name> comes from the PG_ENDPOINT path the
//      `lakebase` app resource injects (projects/<name>/branches/...).
// A hit is cached for the process; a miss is retried after a short pause, and
// never throws (the Costs page then keeps the "untagged Lakebase excluded" note).
import { appServiceToken } from './db/pool.ts'
import { logger } from './log.ts'

type Env = Record<string, string | undefined>
const RETRY_AFTER_MS = 5 * 60_000
const UID_RE = /^[0-9a-zA-Z][0-9a-zA-Z_.:-]{0,127}$/

let cache: { key: string; value: string | null; at: number } | null = null

export function resetLakebaseProjectCache(): void {
  cache = null
}

/** projects/<name> out of a PG_ENDPOINT-style path, or null. */
export function projectPathOf(endpoint: string | undefined): string | null {
  const m = /^projects\/([^/]+)(?:\/|$)/.exec((endpoint || '').trim())
  return m ? `projects/${m[1]}` : null
}

export async function resolveLakebaseProjectId(
  env: Env = process.env,
  deps: { fetchFn?: typeof fetch; token?: () => Promise<string | null>; now?: () => number } = {}
): Promise<string | null> {
  const explicit = (env.AI_PRISM_LAKEBASE_PROJECT_ID || '').trim()
  if (explicit) return UID_RE.test(explicit) ? explicit : null
  const path = projectPathOf(env.PG_ENDPOINT)
  if (!path) return null
  const now = (deps.now || Date.now)()
  if (cache && cache.key === path && (cache.value !== null || now - cache.at < RETRY_AFTER_MS)) return cache.value
  let value: string | null = null
  try {
    const token = await (deps.token || appServiceToken)()
    if (token) {
      let host = env.DATABRICKS_HOST || ''
      if (host && !host.startsWith('http')) host = `https://${host}`
      const res = await (deps.fetchFn || fetch)(`${host}/api/2.0/postgres/${path}`, { headers: { Authorization: `Bearer ${token}` } })
      if (res.ok) {
        const d = (await res.json()) as { uid?: unknown; status?: { uid?: unknown } } | null
        const uid = d?.uid ?? d?.status?.uid
        if (typeof uid === 'string' && UID_RE.test(uid)) value = uid
      } else logger.warn(`costs: lakebase project lookup: HTTP ${res.status}`)
    }
  } catch (e) {
    logger.warn(`costs: lakebase project lookup failed: ${(e as Error)?.message || e}`)
  }
  cache = { key: path, value, at: now }
  return value
}

/** env with AI_PRISM_LAKEBASE_PROJECT_ID filled by the resolver (never mutates `env`). */
export async function withLakebaseProject(env: Env, resolve: (env: Env) => Promise<string | null> = resolveLakebaseProjectId): Promise<Env> {
  const uid = await resolve(env)
  return uid ? { ...env, AI_PRISM_LAKEBASE_PROJECT_ID: uid } : env
}
