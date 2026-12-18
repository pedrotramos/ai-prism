// The admin sharing list and revoke (ui-polish-r3 SH6, #10; the Observability Center, O2): every share of the workspace as METADATA, and a revoke.
//
// Row-level security cannot hide a column, so an admin SELECT policy on `shares` would hand admins every snapshot. The database gives the
// admin two SECURITY DEFINER functions instead (migration 0047, which replaces 0029's): aip_admin_list_shares_v2 (ids, mode, kind, creator,
// dates, the recipients with their grant, the version numbers, the last view: no title, no token, no snapshot) and aip_admin_revoke_share_v2
// (writes revoked_at, tells the owner, returns the row). Both read the admin flag the transaction carries (withTx { admin: true }, set only
// behind requireAdmin) and return nothing / false without it.
//
// The revoke is ONE transaction, all of it inside aip_admin_revoke_share_v2: the revoke, the audit row share.revoke { by: 'admin', reason }
// (target share:<id>, counts and kinds only) and the owner's notification. A caller cannot revoke without the audit row; any step failing
// rolls all of them back.
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import { actorHash, cleanDetails, encodeCursor } from '../audit.ts'
import type { AdminShareRow, AdminShareRecipient, ShareStatus } from '../../shared/observability.ts'

export type AdminShareItem = AdminShareRow

export const ADMIN_LIST = { default: 25, max: 100 }
export const ADMIN_SHARE_STATUSES = Object.freeze(['active', 'expired', 'revoked', 'all'])
const ID_RE = /^[0-9]{1,18}$/
export const isShareId = (v: unknown): v is string => typeof v === 'string' && ID_RE.test(v)

export interface ListSharesOpts {
  limit?: number
  cursor?: { at: string; id: string } | null
  status?: string
  owner?: string | null
}

/** One page of shares, newest first (`status` active by default); `cursor` is audit.ts's { at, id } (microsecond text). */
export async function listAdminShares(adminEmail: Ident, adminToken: Ident, { limit = ADMIN_LIST.default, cursor = null, status = 'active', owner = null }: ListSharesOpts = {}): Promise<{ items: AdminShareItem[]; nextCursor: string | null }> {
  const n = Math.min(Math.max(Math.trunc(limit) || ADMIN_LIST.default, 1), ADMIN_LIST.max)
  return withTx(
    adminEmail,
    adminToken,
    async (c: DbClient) => {
      const r = await c.query(
        `SELECT id, mode, kind, artifact_kind, artifact_id, created_by, status, recipients, recipients_total, version_nos, last_viewed_at, created_at, expires_at, revoked_at,
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_key
           FROM ai_prism.aip_admin_list_shares_v2($1::int, $2::timestamptz, $3::bigint, $4, $5)`,
        [n + 1, cursor?.at ?? null, cursor?.id ?? null, status, owner]
      )
      const page = r.rows.slice(0, n)
      const last = page[page.length - 1]
      const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString())
      return {
        items: page.map((x: Record<string, any>): AdminShareItem => ({
          id: String(x.id),
          mode: x.mode,
          kind: x.kind,
          artifactKind: x.artifact_kind ?? null,
          artifactId: x.artifact_id == null ? null : String(x.artifact_id),
          createdBy: x.created_by,
          createdAt: iso(x.created_at) as string,
          expiresAt: iso(x.expires_at),
          revokedAt: iso(x.revoked_at),
          status: x.status as ShareStatus,
          recipients: (Array.isArray(x.recipients) ? x.recipients : []) as AdminShareRecipient[],
          recipientsTotal: Number(x.recipients_total),
          versionNos: Array.isArray(x.version_nos) ? x.version_nos.map(Number) : null,
          lastViewedAt: iso(x.last_viewed_at),
          recipientsCount: Number(x.recipients_total),
        })),
        nextCursor: r.rows.length > n && last ? encodeCursor({ at: last.created_key, id: last.id }) : null,
      }
    },
    { admin: true }
  )
}

/**
 * Revokes one ACTIVE share, writes the audit row and notifies its owner, in one transaction (all inside the SQL function). `reason` is the cleaned text (1..500) or null for
 * the revoke route (O4 removed the transitional DELETE that passed none). False when there was nothing to revoke (unknown id, already revoked or expired): the route answers 404.
 */
export async function revokeShareAsAdmin(adminEmail: Ident, adminToken: Ident, id: string, reason: string | null = null): Promise<boolean> {
  return withTx(
    adminEmail,
    adminToken,
    async (c: DbClient) => {
      // the function writes the audit row itself (same transaction); the app supplies its keyed actor hash and the redacted details
      const details = cleanDetails(reason == null ? { by: 'admin' } : { by: 'admin', reason })
      const r = await c.query(`SELECT revoked FROM ai_prism.aip_admin_revoke_share_v2($1::bigint, $2, $3, $4::jsonb)`, [id, reason, actorHash(adminEmail), JSON.stringify(details)])
      return r.rows[0]?.revoked === true
    },
    { admin: true }
  )
}
