// The Lakebase project and branch UIDs that system.billing.usage reports in
// usage_metadata.project_id / branch_id for Autoscaling compute and storage.
// Billing carries UIDs, not names, and preview and live installs share ONE
// project (each on its own branch), so BOTH are needed to attribute a row to
// this installation. They are resolved here:
//   1. AI_PRISM_LAKEBASE_PROJECT_ID / AI_PRISM_LAKEBASE_BRANCH_ID (written at
//      deploy; always win), else
//   2. GET /api/2.0/postgres/projects/<p> and .../branches/<b> -> uid, with the
//      app's own service principal token, where <p>/<b> come from the
//      PG_ENDPOINT path the `lakebase` app resource injects
//      (projects/<p>/branches/<b>/endpoints/<e>).
// A hit is cached for the process; a miss is retried after a short pause, and
// never throws. A missing id is never guessed: the Costs query then leaves
// Lakebase out (fail closed) and the page keeps its caveat.
import { appServiceToken } from './db/pool.ts'
import { logger } from './log.ts'

type Env = Record<string, string | undefined>
export interface LakebaseIds {
  project: string | null
  branch: string | null
}
const RETRY_AFTER_MS = 5 * 60_000
const UID_RE = /^[0-9a-zA-Z][0-9a-zA-Z_.:-]{0,127}$/

const cache = new Map<string, { value: string | null; at: number }>()

export function resetLakebaseProjectCache(): void {
  cache.clear()
}

/** projects/<name> out of a PG_ENDPOINT-style path, or null. */
export function projectPathOf(endpoint: string | undefined): string | null {
  const m = /^projects\/([^/]+)(?:\/|$)/.exec((endpoint || '').trim())
  return m ? `projects/${m[1]}` : null
}

/** projects/<name>/branches/<branch> out of a PG_ENDPOINT-style path, or null. */
export function branchPathOf(endpoint: string | undefined): string | null {
  const m = /^projects\/([^/]+)\/branches\/([^/]+)(?:\/|$)/.exec((endpoint || '').trim())
  return m ? `projects/${m[1]}/branches/${m[2]}` : null
}

type Deps = { fetchFn?: typeof fetch; token?: () => Promise<string | null>; now?: () => number }

async function uidOf(path: string, env: Env, deps: Deps): Promise<string | null> {
  const now = (deps.now || Date.now)()
  const hit = cache.get(path)
  if (hit && (hit.value !== null || now - hit.at < RETRY_AFTER_MS)) return hit.value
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
      } else logger.warn(`costs: lakebase lookup: HTTP ${res.status}`)
    }
  } catch (e) {
    logger.warn(`costs: lakebase lookup failed: ${(e as Error)?.message || e}`)
  }
  cache.set(path, { value, at: now })
  return value
}

const explicit = (v: string | undefined) => {
  const s = (v || '').trim()
  return s ? (UID_RE.test(s) ? s : null) : undefined // undefined: not set, go resolve
}

export async function resolveLakebaseIds(env: Env = process.env, deps: Deps = {}): Promise<LakebaseIds> {
  let project = explicit(env.AI_PRISM_LAKEBASE_PROJECT_ID)
  let branch = explicit(env.AI_PRISM_LAKEBASE_BRANCH_ID)
  if (project === undefined) {
    const p = projectPathOf(env.PG_ENDPOINT)
    project = p ? await uidOf(p, env, deps) : null
  }
  if (branch === undefined) {
    const b = branchPathOf(env.PG_ENDPOINT)
    branch = b ? await uidOf(b, env, deps) : null
  }
  return { project, branch }
}

/** env with the two AI_PRISM_LAKEBASE_*_ID vars filled by the resolver (never mutates `env`). */
export async function withLakebaseProject(env: Env, resolve: (env: Env) => Promise<LakebaseIds> = resolveLakebaseIds): Promise<Env> {
  const ids = await resolve(env)
  if (!ids.project && !ids.branch) return env
  return {
    ...env,
    ...(ids.project ? { AI_PRISM_LAKEBASE_PROJECT_ID: ids.project } : {}),
    ...(ids.branch ? { AI_PRISM_LAKEBASE_BRANCH_ID: ids.branch } : {}),
  }
}
