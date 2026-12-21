import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { recordAdminAction } from '../audit.ts'
import type { Row } from './_internal.ts'

// ---- admin-managed MCP catalog (see app_mcp_catalog) ------------------------
export async function listMcpCatalogRows(userEmail: Ident, userToken: Ident) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `SELECT service_name, display_name, description, hidden, credential_class, added_by, created_at, updated_at
         FROM app_mcp_catalog ORDER BY created_at ASC`
    )
    return r.rows.map((x: Row) => ({
      serviceName: x.service_name,
      displayName: x.display_name || '',
      description: x.description || '',
      hidden: !!x.hidden,
      credentialClass: x.credential_class || null,
      addedBy: x.added_by || '',
      createdAt: x.created_at,
      updatedAt: x.updated_at,
    }))
  })
}

export async function upsertMcpCatalogEntry(
  userEmail: Ident,
  userToken: Ident,
  serviceName: string,
  {
    displayName,
    description,
    hidden,
    credentialClass,
  }: { displayName?: string | null; description?: string | null; hidden?: unknown; credentialClass?: string | null },
  { admin = false }: { admin?: boolean } = {}
) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `INSERT INTO app_mcp_catalog (service_name, display_name, description, hidden, credential_class, added_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (service_name) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         description = EXCLUDED.description,
         hidden = EXCLUDED.hidden,
         credential_class = COALESCE(EXCLUDED.credential_class, app_mcp_catalog.credential_class),
         updated_at = NOW()`,
      [serviceName, displayName || null, description || null, !!hidden, credentialClass || null, userEmail]
    )
    await recordAdminAction(c, userEmail, {
      action: 'mcp_catalog.upsert',
      target: serviceName,
      details: { hidden: !!hidden, credentialClass: credentialClass || null },
    })
  }, { admin })
}

export async function deleteMcpCatalogEntry(userEmail: Ident, userToken: Ident, serviceName: string, { admin = false }: { admin?: boolean } = {}) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`DELETE FROM app_mcp_catalog WHERE service_name = $1`, [serviceName])
    if ((r.rowCount as number) > 0) await recordAdminAction(c, userEmail, { action: 'mcp_catalog.delete', target: serviceName })
  }, { admin })
}
