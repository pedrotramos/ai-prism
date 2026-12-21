// Who may do what on a share (ui-polish-r3 SH5, design §2 "Who is who" and "What each role can do").
//
// Ranks: view 1, edit 2, manage 3, owner 4 (the implicit owner: whoever created the share, never a recipient row). A person with several
// valid grants on one share gets the highest (the database computes it: ai_prism.aip_share_rank). The decisions here are pure; the database
// repeats every one of them in its policies (migration 0027), so a route that forgets to ask still cannot write.
//
//   requireRank(rank, min)   200 allowed, 403 a rank too low (the share is known to the caller), 404 no access at all: a share's
//                            existence never leaks to someone who has none (the server/access.ts `decide` shape)
//   canGrant(mode, actorRank, role)   may an actor of that rank add (or give) `role` on a share of that mode?
//   shareRank(email, token, target)   the caller's rank on a share, read through withTx (so row-level security applies)
import { randomBytes } from 'node:crypto'
import { withTx } from '../../db/pool.ts'
import type { DbClient, Ident } from '../../db/pool.ts'

export const SHARE_ROLES = Object.freeze(['view', 'edit', 'manage'] as const)
export type ShareRole = (typeof SHARE_ROLES)[number]
export type ShareMode = 'snapshot' | 'live'
export const OWNER_RANK = 4
const RANK: Record<string, number> = { view: 1, edit: 2, manage: 3 }

/** 1 view, 2 edit, 3 manage, 0 for anything else ('owner' is not a role a row can hold). */
export function roleRank(role?: unknown): number {
  return (typeof role === 'string' && Object.hasOwn(RANK, role) && RANK[role]) || 0
}

/** 200 when `rank` reaches `min`, 403 when the caller has some access but not enough, 404 when she has none. */
export function requireRank(rank: number, min: number): 200 | 403 | 404 {
  if (!rank) return 404
  return rank >= min ? 200 : 403
}

/**
 * May an actor of `actorRank` add `role` to a share of `mode`? Snapshot: only the owner, and only 'view' (D87: a snapshot is always view
 * only). Live: the owner any role, a manager up to manager (never above her own level), nobody else.
 */
export function canGrant(mode: ShareMode, actorRank: number, role: unknown): boolean {
  const wanted = roleRank(role)
  if (!wanted) return false
  if (mode === 'snapshot') return actorRank >= OWNER_RANK && wanted === 1
  if (actorRank >= OWNER_RANK) return true
  return actorRank >= 3 && wanted <= 3
}

/** An image has no edit route (design §2 "What edit means for each artifact"): `edit` reads as `view`. Everything else keeps the role. */
export function normalizeRoleFor(source: { kind: string; artifactKind?: string | null }, role: ShareRole): ShareRole {
  return source.kind === 'artifact' && source.artifactKind === 'image' && role === 'edit' ? 'view' : role
}

// ---- the token: 128 random bits, base64url (22 characters) ----------------------------------------------------------
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/
export const newShareToken = (): string => randomBytes(16).toString('base64url')
/** A string that could be a token. A malformed one is a 404 without a query. */
export const isShareToken = (v: unknown): v is string => typeof v === 'string' && TOKEN_RE.test(v)

// ---- the rank of the caller on a share -----------------------------------------------------------------------------
export interface ShareTarget {
  token: string
}

/** The caller's rank on the share named by `target.token`: 4 for its owner, 1-3 for a recipient of a VALID share, 0 for everybody else. */
export async function shareRank(userEmail: Ident, userToken: Ident, target: ShareTarget, c?: DbClient): Promise<number> {
  if (!isShareToken(target?.token)) return 0
  const run = async (client: DbClient) => {
    const r = await client.query(
      `SELECT CASE WHEN s.created_by = lower($2::text) THEN 4 ELSE coalesce(ai_prism.aip_share_rank(s.id), 0) END AS rank
         FROM shares s WHERE s.token = $1`,
      [target.token, userEmail]
    )
    return Number(r.rows[0]?.rank || 0)
  }
  return c ? run(c) : withTx(userEmail, userToken, run)
}

// ---- the access of an artifact share (versioning-v5, design-versioning.md §4.5) -----------------------------------------------------------------------------
import { SHARE_VERSIONS_MAX } from '../../../shared/artifactVersions.ts'
import type { ShareAccess } from '../../../shared/artifactVersions.ts'

export const SHARE_ACCESSES: readonly ShareAccess[] = Object.freeze(['edit', 'manage', 'all_versions', 'versions'])

/** What an access means as a share: edit, manage and all_versions are LIVE (a recipient follows the artifact, future versions included); versions is a snapshot, view only. */
export function accessGrant(access: ShareAccess): { mode: ShareMode; role: ShareRole } {
  switch (access) {
    case 'edit': return { mode: 'live', role: 'edit' }
    case 'manage': return { mode: 'live', role: 'manage' }
    case 'all_versions': return { mode: 'live', role: 'view' }
    case 'versions': return { mode: 'snapshot', role: 'view' }
  }
}

export type ParsedAccess = { ok: true; access: ShareAccess | null; versionNos: number[] | null } | { ok: false; error: 'invalid_access' | 'share_versions_invalid' }

/**
 * `access` and `versionNos` of a create body. No `access` is the legacy shape (null). `versionNos` go with `versions` and only with it: 1 to 20 distinct positive
 * integers (returned ascending). The database decides whether they are sealed versions of the artifact.
 */
export function parseShareAccess(b: Record<string, unknown>): ParsedAccess {
  const { access, versionNos } = b
  if (access === undefined) return versionNos === undefined ? { ok: true, access: null, versionNos: null } : { ok: false, error: 'share_versions_invalid' }
  if (typeof access !== 'string' || !(SHARE_ACCESSES as readonly string[]).includes(access)) return { ok: false, error: 'invalid_access' }
  if (access !== 'versions') return versionNos === undefined ? { ok: true, access: access as ShareAccess, versionNos: null } : { ok: false, error: 'share_versions_invalid' }
  if (!Array.isArray(versionNos) || versionNos.length < 1 || versionNos.length > SHARE_VERSIONS_MAX) return { ok: false, error: 'share_versions_invalid' }
  if (!versionNos.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 999_999_999) || new Set(versionNos).size !== versionNos.length) return { ok: false, error: 'share_versions_invalid' }
  return { ok: true, access, versionNos: [...(versionNos as number[])].sort((x, y) => x - y) }
}

/** The name of a share's grant: the JS twin of ai_prism.aip_share_access (migration 0036; a test holds the two together). null = not a grant. */
export function shareAccessOf(s: { kind: string; mode: string; snapshotVersion?: number | null; role: string | null }): string | null {
  // exactly aip_share_access: a missing role is NOT defaulted, except for an artifact snapshot (always view: the role guard of 0027), as in the SQL
  const role = s.role
  if (s.kind === 'chat' && s.mode === 'snapshot' && role === 'view') return 'chat_snapshot'
  if (s.kind === 'chat' && s.mode === 'live' && role != null && (SHARE_ROLES as readonly string[]).includes(role)) return `chat_live_${role}`
  if (s.kind === 'artifact' && s.mode === 'live') return role === 'view' ? 'all_versions' : role === 'edit' || role === 'manage' ? role : null
  if (s.kind === 'artifact' && s.mode === 'snapshot' && (role ?? 'view') === 'view') return s.snapshotVersion === 2 ? 'versions' : 'legacy_snapshot'
  return null
}
