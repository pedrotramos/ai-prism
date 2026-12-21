import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { principalTarget, recordAdminAction } from '../audit.ts'
import type { Row } from './_internal.ts'

export async function listAppAdmins(userEmail: Ident, userToken: Ident): Promise<{ principal: string; kind: 'user' | 'group'; addedBy: string | null; createdAt: unknown }[]> {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`SELECT principal, kind, added_by, created_at FROM app_admins ORDER BY created_at ASC`)
    return r.rows.map((x: Row) => ({
      principal: x.principal,
      kind: x.kind === 'group' ? 'group' : 'user',
      addedBy: x.added_by,
      createdAt: x.created_at,
    }))
  })
}

export async function addAppAdmin(userEmail: Ident, userToken: Ident, principal: string, kind: string, { admin = false }: { admin?: boolean } = {}) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    await c.query(
      `INSERT INTO app_admins (principal, kind, added_by) VALUES ($1, $2, $3)
       ON CONFLICT (principal) DO UPDATE SET kind = EXCLUDED.kind`,
      [principal, kind, userEmail]
    )
    await recordAdminAction(c, userEmail, { action: 'admins.add', target: principalTarget(principal, kind), details: { kind } })
  }, { admin })
}

export async function removeAppAdmin(userEmail: Ident, userToken: Ident, principal: string, { admin = false }: { admin?: boolean } = {}) {
  await withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(`DELETE FROM app_admins WHERE principal = $1 RETURNING kind`, [principal])
    if (r.rows.length) {
      const kind = r.rows[0].kind === 'group' ? 'group' : 'user'
      await recordAdminAction(c, userEmail, { action: 'admins.remove', target: principalTarget(principal, kind), details: { kind } })
    }
  }, { admin })
}
