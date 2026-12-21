import { clearUcResolveCache } from '../ucResolveCache.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { recordAdminAction } from '../audit.ts'

// ---- org-wide tool policy (which built-in tool groups are available) --------
// Returns a { [toolKey]: boolean } map of EXPLICIT admin decisions. A key absent
// from the map means "default" (enabled) — callers treat missing as true. Any DB
// error degrades to {} (everything enabled), never blocking the app.
export async function getToolPolicy(userEmail: Ident, userToken: Ident) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`SELECT tool_key, enabled FROM app_tool_policy`)
    const map: Record<string, boolean> = {}
    for (const x of r.rows) map[x.tool_key] = !!x.enabled
    return map
  })
}

export async function setToolPolicy(userEmail: Ident, userToken: Ident, toolKey: string, enabled: unknown, { admin = false }: { admin?: boolean } = {}) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `INSERT INTO app_tool_policy (tool_key, enabled, updated_by, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (tool_key) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [toolKey, !!enabled, userEmail]
    )
    await recordAdminAction(c, userEmail, { action: 'tool_policy.set', target: toolKey, details: { enabled: !!enabled } })
  }, { admin })
  // a policy change drops the UC resolutions of this instance (other replicas: the cache TTL)
  clearUcResolveCache()
}
