// The admin sharing card (ui-polish-r3 SH6, arch review of SH5 #10): the active shares of the workspace as METADATA, and a revoke.
//
// Row-level security cannot hide a column, so an admin SELECT policy on `shares` would hand admins every snapshot. The database gives the
// admin two SECURITY DEFINER functions instead (migration 0029): aip_admin_list_shares (ids, mode, kind, creator, dates, a recipient count:
// no title, no token, no snapshot) and aip_admin_revoke_share (writes revoked_at only). Both read the admin flag the transaction carries
// (withTx { admin: true }, set only behind requireAdmin) and return nothing / false without it.
//
// The revoke writes its audit row in the same transaction: share.revoke { by: 'admin' }, target share:<id>, counts and kinds only.
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { recordAdminAction, encodeCursor } from '../audit.ts'

export interface AdminShareItem {
  id: string
  mode: 'snapshot' | 'live'
  kind: 'chat' | 'artifact'
  artifactKind: string | null
  createdBy: string
  createdAt: string
  expiresAt: string | null
  recipients: number
}

export const ADMIN_LIST = { default: 50, max: 100 }
const ID_RE = /^[0-9]{1,18}$/
export const isShareId = (v: unknown): v is string => typeof v === 'string' && ID_RE.test(v)

/** One page of the active shares, newest first; `cursor` is audit.ts's { at, id } (microsecond text). */
export async function listAdminShares(
  adminEmail: Ident,
  adminToken: Ident,
  { limit = ADMIN_LIST.default, cursor = null }: { limit?: number; cursor?: { at: string; id: string } | null } = {}
): Promise<{ items: AdminShareItem[]; nextCursor: string | null }> {
  const n = Math.min(Math.max(Math.trunc(limit) || ADMIN_LIST.default, 1), ADMIN_LIST.max)
  return withTx(
    adminEmail,
    adminToken,
    async (c: DbClient) => {
      const r = await c.query(
        `SELECT id, mode, kind, artifact_kind, created_by, recipients,
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_key, created_at, expires_at
           FROM ai_prism.aip_admin_list_shares($1::int, $2::timestamptz, $3::bigint)`,
        [n + 1, cursor?.at ?? null, cursor?.id ?? null]
      )
      const page = r.rows.slice(0, n)
      const last = page[page.length - 1]
      return {
        items: page.map((x: Record<string, any>) => ({
          id: String(x.id),
          mode: x.mode,
          kind: x.kind,
          artifactKind: x.artifact_kind ?? null,
          createdBy: x.created_by,
          createdAt: new Date(x.created_at).toISOString(),
          expiresAt: x.expires_at == null ? null : new Date(x.expires_at).toISOString(),
          recipients: Number(x.recipients),
        })),
        nextCursor: r.rows.length > n && last ? encodeCursor({ at: last.created_key, id: last.id }) : null,
      }
    },
    { admin: true }
  )
}

/** Revokes one active share; false when there was nothing to revoke (unknown id, or already revoked): the route answers 404 for it. */
export async function revokeShareAsAdmin(adminEmail: Ident, adminToken: Ident, id: string): Promise<boolean> {
  return withTx(
    adminEmail,
    adminToken,
    async (c: DbClient) => {
      const r = await c.query(`SELECT ai_prism.aip_admin_revoke_share($1::bigint) AS ok`, [id])
      if (r.rows[0]?.ok !== true) return false
      await recordAdminAction(c, adminEmail, { action: 'share.revoke', target: `share:${id}`, details: { by: 'admin' } })
      return true
    },
    { admin: true }
  )
}
