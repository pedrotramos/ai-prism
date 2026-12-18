// Pure rules of the agent share dialog (agents-t8). The server is the authority (SCIM validation of every principal with the owner's token, the
// 200 cap, the one pending request); this file only spares a round trip for what the client can already tell and maps the server's stable
// codes to message keys. Every name that comes back from the server is shown as text.
//
// Identity of a member: shared/memberPrincipal.ts (trim + lower-case, every kind), the rule the server stores by. A group typed as "Data Team" is shown as
// typed until the save answers, then as the server stored it ("data team"): the row adopts the server's spelling, the role on screen is kept.
import { canonicalPrincipal, MAX_PRINCIPAL_LENGTH, memberIdentity } from '../../../../shared/memberPrincipal.ts'

export const MAX_MEMBERS = 200
export type MemberKind = 'user' | 'group'
export type MemberRole = 'editor' | 'user'
export interface MemberRow {
  kind: MemberKind
  principal: string
  role: MemberRole
}
export type PrincipalError = 'empty' | 'invalid_email' | 'too_long'
export type AddError = PrincipalError | 'duplicate' | 'owner' | 'too_many'

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function parsePrincipal(kind: MemberKind, raw: string): { ok: true; principal: string } | { ok: false; error: PrincipalError } {
  const v = raw.trim()
  if (!v) return { ok: false, error: 'empty' }
  const e = canonicalPrincipal(v)
  if (e.length > MAX_PRINCIPAL_LENGTH) return { ok: false, error: 'too_long' } // the server's rule: the length of the stored (lower-cased) form
  if (kind === 'user') {
    return EMAIL.test(e) ? { ok: true, principal: e } : { ok: false, error: 'invalid_email' }
  }
  return { ok: true, principal: v }
}

/** The identity of a row: its kind and canonical principal, the SAME rule the server stores members by (shared/memberPrincipal.ts), for users and groups. */
export const rowKey = memberIdentity

export function addMember(rows: MemberRow[], draft: { kind: MemberKind; raw: string; role?: MemberRole }, ownerEmail: string): { ok: true; rows: MemberRow[] } | { ok: false; error: AddError } {
  const p = parsePrincipal(draft.kind, draft.raw)
  if (!p.ok) return p
  if (draft.kind === 'user' && p.principal === canonicalPrincipal(ownerEmail)) return { ok: false, error: 'owner' }
  const row: MemberRow = { kind: draft.kind, principal: p.principal, role: draft.role ?? 'user' }
  if (rows.some((r) => rowKey(r) === rowKey(row))) return { ok: false, error: 'duplicate' }
  if (rows.length >= MAX_MEMBERS) return { ok: false, error: 'too_many' }
  return { ok: true, rows: [...rows, row] }
}

export function setRole(rows: MemberRow[], index: number, role: MemberRole): MemberRow[] {
  return rows.map((r, i) => (i === index ? { ...r, role } : r))
}

/** Row index → the problem the client can see already (the server's SCIM verdict comes with the save). */
export function rowIssues(rows: MemberRow[], ownerEmail: string): Map<number, 'invalid_email' | 'duplicate' | 'owner' | 'too_long' | 'empty'> {
  const out = new Map<number, 'invalid_email' | 'duplicate' | 'owner' | 'too_long' | 'empty'>()
  const seen = new Set<string>()
  const owner = canonicalPrincipal(ownerEmail)
  rows.forEach((r, i) => {
    const p = parsePrincipal(r.kind, r.principal)
    if (!p.ok) out.set(i, p.error)
    else if (r.kind === 'user' && p.principal === owner) out.set(i, 'owner')
    else if (seen.has(rowKey(r))) out.set(i, 'duplicate')
    seen.add(rowKey(r))
  })
  return out
}

/**
 * The rows on screen once a save has answered. The list the server stored is the snapshot of what was SENT; anything the person changed while the
 * request was in flight (a row added, removed or given another role) is newer and stays, in the order it is on screen. Rows are matched by their
 * identity (`rowKey`: kind and principal), NEVER by position: the store answers sorted by kind and principal, not in the order they were sent.
 * The only thing taken from the server is how it spells a principal it normalised, for a row that is still on screen and was part of the request.
 * Explicit about every other case: a row only on screen (added meanwhile, or dropped by the server) stays as it is; a row only in the stored list
 * (removed meanwhile, or unknown) is not added; an identity that is not unique on any side is never guessed.
 */
export function reconcileSaved(submitted: MemberRow[], current: MemberRow[], stored: MemberRow[]): MemberRow[] {
  const only = (rows: MemberRow[]) => {
    const seen = new Map<string, MemberRow | null>() // null: the identity appears more than once
    for (const r of rows) seen.set(rowKey(r), seen.has(rowKey(r)) ? null : r)
    return seen
  }
  const sent = only(submitted)
  const saved = only(stored)
  const now = only(current)
  return current.map((r) => {
    const k = rowKey(r)
    const s = saved.get(k)
    if (!s || !sent.get(k) || !now.get(k)) return r
    return s.principal === r.principal ? r : { ...r, principal: s.principal } // the role stays the one on screen
  })
}

/** Whether two member lists are the same people with the same roles, whatever the order (the server answers sorted by kind and principal). */
export function sameMembers(a: MemberRow[], b: MemberRow[]): boolean {
  if (a.length !== b.length) return false
  const roles = new Map(a.map((r) => [rowKey(r), r.role]))
  return roles.size === a.length && b.every((r) => roles.get(rowKey(r)) === r.role)
}

export type RowIssueCode = 'invalid_member' | 'owner' | 'scim_unavailable'
const ROW_CODES = new Set<string>(['owner', 'scim_unavailable'])
/** The per-row refusals of PUT /members (`errors: [{ index, kind, principal, code }]`) keyed by row identity, so they still find their row after the list changed. */
export function parseRowErrors(errors: unknown): Map<string, RowIssueCode> {
  const out = new Map<string, RowIssueCode>()
  if (!Array.isArray(errors)) return out
  for (const e of errors) {
    if (typeof e !== 'object' || e === null) continue
    const o = e as { kind?: unknown; principal?: unknown; code?: unknown }
    if ((o.kind !== 'user' && o.kind !== 'group') || typeof o.principal !== 'string') continue
    out.set(rowKey({ kind: o.kind, principal: o.principal }), typeof o.code === 'string' && ROW_CODES.has(o.code) ? (o.code as RowIssueCode) : 'invalid_member')
  }
  return out
}

const MEMBER_CODES = new Set(['invalid_member', 'invalid_members', 'invalid_role', 'scim_unavailable', 'too_many_members', 'not_found', 'agents_disabled'])
export const memberErrorKey = (code: string) => `agentStudio.share.err.${MEMBER_CODES.has(code) ? code : 'generic'}`

const BROAD_CODES = new Set(['pending_exists', 'version_not_found', 'not_pending', 'not_found', 'agents_disabled', 'invalid_scope', 'invalid_version', 'invalid_note'])
export const broadErrorKey = (code: string) => `agentStudio.share.broad.err.${BROAD_CODES.has(code) ? code : 'generic'}`

export interface BroadRequest {
  id: number
  version: number
  scope: 'workspace' | 'account' | string
  status: string
  note: string | null
  reason: string | null
  createdAt: number | string
  reviewedAt: number | string | null
}

/** A pending request is withdrawn and an approved one unshared (the same DELETE, D101); every other state is final. */
export function historyActions(r: Pick<BroadRequest, 'status'>): 'withdraw' | 'unshare' | null {
  return r.status === 'pending' ? 'withdraw' : r.status === 'approved' ? 'unshare' : null
}

export function canRequestBroad(history: Pick<BroadRequest, 'status'>[], publishedVersion: number | null): { ok: true } | { ok: false; why: 'not_published' | 'pending' } {
  if (!publishedVersion) return { ok: false, why: 'not_published' }
  if (history.some((r) => r.status === 'pending')) return { ok: false, why: 'pending' }
  return { ok: true }
}

export function statusTone(status: string): 'ok' | 'wait' | 'bad' | 'muted' {
  return status === 'approved' ? 'ok' : status === 'pending' ? 'wait' : status === 'rejected' || status === 'revoked' ? 'bad' : 'muted'
}
