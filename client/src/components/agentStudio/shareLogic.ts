// Pure rules of the agent share dialog (agents-t8). The server is the authority (SCIM validation of every principal with the owner's token, the
// 200 cap, the one pending request); this file only spares a round trip for what the client can already tell and maps the server's stable
// codes to message keys. Every name that comes back from the server is shown as text.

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
  if (v.length > 256) return { ok: false, error: 'too_long' }
  if (kind === 'user') {
    const e = v.toLowerCase()
    return EMAIL.test(e) ? { ok: true, principal: e } : { ok: false, error: 'invalid_email' }
  }
  return { ok: true, principal: v }
}

const keyOf = (r: { kind: string; principal: string }) => `${r.kind}:${r.kind === 'user' ? r.principal.toLowerCase() : r.principal}`

export function addMember(rows: MemberRow[], draft: { kind: MemberKind; raw: string; role?: MemberRole }, ownerEmail: string): { ok: true; rows: MemberRow[] } | { ok: false; error: AddError } {
  const p = parsePrincipal(draft.kind, draft.raw)
  if (!p.ok) return p
  if (draft.kind === 'user' && p.principal === ownerEmail.trim().toLowerCase()) return { ok: false, error: 'owner' }
  const row: MemberRow = { kind: draft.kind, principal: p.principal, role: draft.role ?? 'user' }
  if (rows.some((r) => keyOf(r) === keyOf(row))) return { ok: false, error: 'duplicate' }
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
  const owner = ownerEmail.trim().toLowerCase()
  rows.forEach((r, i) => {
    const p = parsePrincipal(r.kind, r.principal)
    if (!p.ok) out.set(i, p.error)
    else if (r.kind === 'user' && p.principal === owner) out.set(i, 'owner')
    else if (seen.has(keyOf(r))) out.set(i, 'duplicate')
    seen.add(keyOf(r))
  })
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
