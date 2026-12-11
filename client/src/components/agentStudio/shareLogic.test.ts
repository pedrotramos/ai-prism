import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addMember, broadErrorKey, parseRowErrors, reconcileSaved, sameMembers, canRequestBroad, historyActions, memberErrorKey, parsePrincipal, rowIssues, setRole, statusTone, MAX_MEMBERS } from './shareLogic.ts'
import type { MemberRow } from './shareLogic.ts'
import { canonicalPrincipal } from '../../../../shared/memberPrincipal.ts'

const OWNER = 'owner@example.com'
const u = (principal: string, role: 'editor' | 'user' = 'user'): MemberRow => ({ kind: 'user', principal, role })

test('a user principal is trimmed and lower-cased; a malformed e-mail is refused', () => {
  assert.deepEqual(parsePrincipal('user', '  Ana@Example.COM '), { ok: true, principal: 'ana@example.com' })
  assert.deepEqual(parsePrincipal('user', 'ana'), { ok: false, error: 'invalid_email' })
  assert.deepEqual(parsePrincipal('user', '   '), { ok: false, error: 'empty' })
  assert.deepEqual(parsePrincipal('user', 'a b@example.com'), { ok: false, error: 'invalid_email' })
})

test('a group name keeps its spaces and case, is trimmed and capped at 256', () => {
  assert.deepEqual(parsePrincipal('group', '  Data Team '), { ok: true, principal: 'Data Team' })
  assert.deepEqual(parsePrincipal('group', 'x'.repeat(257)), { ok: false, error: 'too_long' })
  assert.deepEqual(parsePrincipal('group', ''), { ok: false, error: 'empty' })
})

test('parsePrincipal applies the shared canonical length cap to groups whose lowercase form expands', () => {
  const raw = '\u0130'.repeat(129)
  assert.equal(raw.length, 129)
  assert.equal(canonicalPrincipal(raw).length, 258)
  assert.deepEqual(parsePrincipal('group', raw), { ok: false, error: 'too_long' })
})

test('adding a member: duplicates, the owner and the 200 cap are refused with a reason; the default role is user', () => {
  const a = addMember([], { kind: 'user', raw: 'ana@example.com' }, OWNER)
  assert.deepEqual(a, { ok: true, rows: [u('ana@example.com')] })
  assert.deepEqual(addMember([u('ana@example.com')], { kind: 'user', raw: 'ANA@example.com' }, OWNER), { ok: false, error: 'duplicate' })
  assert.deepEqual(addMember([], { kind: 'user', raw: 'Owner@Example.com' }, OWNER), { ok: false, error: 'owner' })
  assert.deepEqual(addMember([], { kind: 'user', raw: 'nope' }, OWNER), { ok: false, error: 'invalid_email' })
  const full = Array.from({ length: MAX_MEMBERS }, (_, i) => u(`p${i}@example.com`))
  assert.deepEqual(addMember(full, { kind: 'user', raw: 'one-more@example.com' }, OWNER), { ok: false, error: 'too_many' })
  // the same text is a different principal as a user and as a group
  const g = addMember([{ kind: 'group', principal: 'team', role: 'user' }], { kind: 'user', raw: 'team@example.com' }, OWNER)
  assert.equal(g.ok, true)
})

test('setRole changes one row and leaves the others', () => {
  const rows = [u('a@example.com'), u('b@example.com')]
  const out = setRole(rows, 1, 'editor')
  assert.equal(out[1]!.role, 'editor')
  assert.equal(out[0]!.role, 'user')
  assert.equal(rows[1]!.role, 'user', 'the input is not mutated')
  assert.deepEqual(setRole(rows, 9, 'editor'), rows)
})

test('rowIssues marks the rows the client can already tell are wrong', () => {
  const rows: MemberRow[] = [u('ok@example.com'), u('bad'), u('ok@example.com'), u(OWNER)]
  assert.deepEqual([...rowIssues(rows, OWNER)].sort(), [[1, 'invalid_email'], [2, 'duplicate'], [3, 'owner']])
})

test('server codes of the members PUT map to a message key; an unknown code gets the generic one', () => {
  assert.equal(memberErrorKey('invalid_member'), 'agentStudio.share.err.invalid_member')
  assert.equal(memberErrorKey('scim_unavailable'), 'agentStudio.share.err.scim_unavailable')
  assert.equal(memberErrorKey('too_many_members'), 'agentStudio.share.err.too_many_members')
  assert.equal(memberErrorKey('not_found'), 'agentStudio.share.err.not_found')
  assert.equal(memberErrorKey('something_new'), 'agentStudio.share.err.generic')
  assert.equal(memberErrorKey(''), 'agentStudio.share.err.generic')
})

test('server codes of the broad-share routes map to a message key', () => {
  assert.equal(broadErrorKey('pending_exists'), 'agentStudio.share.broad.err.pending_exists')
  assert.equal(broadErrorKey('version_not_found'), 'agentStudio.share.broad.err.version_not_found')
  assert.equal(broadErrorKey('not_pending'), 'agentStudio.share.broad.err.not_pending')
  assert.equal(broadErrorKey('agents_disabled'), 'agentStudio.share.broad.err.agents_disabled')
  assert.equal(broadErrorKey('zzz'), 'agentStudio.share.broad.err.generic')
})

const req = (id: number, status: string, scope = 'workspace') => ({ id, version: 1, scope, status, note: null, reason: null, createdAt: id, reviewedAt: null })

test('a pending request is withdrawn, an approved one is unshared, a final one has no action', () => {
  assert.equal(historyActions(req(1, 'pending') as never), 'withdraw')
  assert.equal(historyActions(req(1, 'approved') as never), 'unshare')
  for (const s of ['rejected', 'withdrawn', 'revoked', 'superseded']) assert.equal(historyActions(req(1, s) as never), null, s)
})

test('a new broad request needs a published version and no pending request', () => {
  assert.deepEqual(canRequestBroad([], null), { ok: false, why: 'not_published' })
  assert.deepEqual(canRequestBroad([req(1, 'pending') as never], 2), { ok: false, why: 'pending' })
  assert.deepEqual(canRequestBroad([req(1, 'rejected') as never, req(2, 'approved') as never], 2), { ok: true })
  assert.deepEqual(canRequestBroad([], 2), { ok: true })
})

test('status tones are one of a fixed set, so no status lacks a colour', () => {
  assert.equal(statusTone('approved'), 'ok')
  assert.equal(statusTone('pending'), 'wait')
  for (const s of ['rejected', 'revoked']) assert.equal(statusTone(s), 'bad', s)
  for (const s of ['withdrawn', 'superseded', 'unknown']) assert.equal(statusTone(s), 'muted', s)
})

test('reconcileSaved keeps what was changed while the save was in flight, on top of what the server stored', () => {
  const ana = u('ana@example.com', 'editor')
  const submitted = [ana]
  const stored = [ana]
  // Bruno was added and Ana's role changed after the request left
  const current = [{ ...ana, role: 'user' as const }, u('bruno@example.com')]
  assert.deepEqual(reconcileSaved(submitted, current, stored), current)
  // nothing changed meanwhile: the result is the stored list
  assert.deepEqual(reconcileSaved(submitted, [ana], stored), stored)
  // a row removed meanwhile stays removed
  assert.deepEqual(reconcileSaved([ana, u('b@example.com')], [ana], [ana, u('b@example.com')]), [ana])
})

test('reconcileSaved takes the server spelling of a principal it normalised, for a row still on screen', () => {
  const submitted = [u('ana@example.com')]
  const stored = [u('Ana@Example.com')] // the workspace's own spelling
  const current = [u('ana@example.com', 'editor'), u('bruno@example.com')]
  assert.deepEqual(reconcileSaved(submitted, current, stored), [{ kind: 'user', principal: 'Ana@Example.com', role: 'editor' }, u('bruno@example.com')])
  // when the server dropped or merged rows (lengths differ) nothing is guessed: the rows on screen stay as they are
  assert.deepEqual(reconcileSaved([u('a@example.com'), u('a@example.com')], [u('a@example.com')], [u('a@example.com')]), [u('a@example.com')])
})

test('reconcileSaved keeps role edits attached to principals when the server returns its sorted member list', () => {
  const submitted = [u('z@example.com', 'editor'), u('a@example.com', 'user'), u('m@example.com', 'user')]
  const current = [u('z@example.com', 'editor'), u('a@example.com', 'editor'), u('m@example.com', 'user')]
  const stored = [u('a@example.com', 'user'), u('m@example.com', 'user'), u('z@example.com', 'editor')]
  assert.deepEqual(reconcileSaved(submitted, current, stored), current)
})

test('parseRowErrors turns the server errors into per-row codes keyed by kind and principal, ignoring anything else', () => {
  const m = parseRowErrors([
    { index: 1, kind: 'group', principal: 'Data Team', code: 'invalid_member' },
    { index: 0, kind: 'user', principal: 'Ana@Example.com', code: 'owner' },
    { index: 2, kind: 'user', principal: 'x@example.com', code: 'scim_unavailable' },
    { index: 3, kind: 'user', principal: 'y@example.com', code: 'something_new' },
    { index: 4, kind: 'user', code: 'invalid_member' },
    null,
    'x',
  ])
  assert.equal(m.get('group:data team'), 'invalid_member', 'a group key is canonical (lower-case) too, like the rows it is looked up by')
  assert.equal(m.get('user:ana@example.com'), 'owner', 'a user key is lower-case, like the rows')
  assert.equal(m.get('user:x@example.com'), 'scim_unavailable')
  assert.equal(m.get('user:y@example.com'), 'invalid_member', 'an unknown code reads as a refused member')
  assert.equal(m.size, 4)
  assert.equal(parseRowErrors(undefined).size, 0)
  assert.equal(parseRowErrors('x').size, 0)
})

// ---- reconcileSaved matches by identity (kind + principal), never by position (QA r2: the store answers ORDER BY kind, principal) ----
const g = (principal: string, role: MemberRole = 'user'): MemberRow => ({ kind: 'group', principal, role })
type MemberRole = MemberRow['role']
const byStore = (rows: MemberRow[]) => [...rows].sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0))

test('reconcileSaved: a response in the store order (kind, principal) never moves a role to another principal', () => {
  const submitted = [u('z@example.com', 'editor'), g('Ops', 'editor'), u('a@example.com'), g('Data'), u('m@example.com')]
  assert.notDeepEqual(byStore(submitted), submitted, 'the store really reorders this list')
  assert.deepEqual(reconcileSaved(submitted, submitted, byStore(submitted)), submitted)
})

test('reconcileSaved: several members of the same kind with edits made in flight keep their own roles, in the order on screen', () => {
  const submitted = [u('c@example.com', 'user'), u('b@example.com', 'user'), u('a@example.com', 'editor'), g('Team B', 'user'), g('Team A', 'editor')]
  // while the save was out: b became editor, a became user, Team A became user
  const current = [u('c@example.com', 'user'), u('b@example.com', 'editor'), u('a@example.com', 'user'), g('Team B', 'user'), g('Team A', 'user')]
  assert.deepEqual(reconcileSaved(submitted, current, byStore(submitted)), current)
})

test('reconcileSaved: a row added during the save stays, a row removed during the save stays removed, whatever order the server answers in', () => {
  const submitted = [u('z@example.com', 'editor'), u('a@example.com'), u('m@example.com')]
  const current = [u('z@example.com', 'editor'), u('new@example.com', 'editor'), u('m@example.com')] // a removed, new added
  const out = reconcileSaved(submitted, current, byStore(submitted))
  assert.deepEqual(out, current)
  assert.ok(!out.some((r) => r.principal === 'a@example.com'), 'removed during the save: not brought back by the stored list')
})

test('reconcileSaved: the server spelling is adopted by identity, even when the answer is reordered, and the role on screen is kept', () => {
  const submitted = [u('z@example.com', 'editor'), u('a@example.com', 'user')]
  const stored = [u('A@Example.com', 'user'), u('Z@Example.com', 'editor')] // the workspace's own spelling, sorted
  const current = [u('z@example.com', 'editor'), u('a@example.com', 'editor')] // a became editor in flight
  assert.deepEqual(reconcileSaved(submitted, current, stored), [{ kind: 'user', principal: 'Z@Example.com', role: 'editor' }, { kind: 'user', principal: 'A@Example.com', role: 'editor' }])
})

test('reconcileSaved: a row the server did not return is kept as it is on screen; a row only the server has is not added', () => {
  const submitted = [u('a@example.com'), u('b@example.com'), u('c@example.com')]
  const stored = [u('a@example.com'), u('c@example.com'), u('ghost@example.com')] // b dropped by the server, an unknown one present
  const current = [...submitted]
  assert.deepEqual(reconcileSaved(submitted, current, stored), current)
})

test('reconcileSaved: an ambiguous identity is never guessed (two submitted rows that normalise to one)', () => {
  const submitted = [u('Ana@example.com'), u('ana@example.com', 'editor')]
  const current = [u('Ana@example.com'), u('ana@example.com', 'editor')]
  assert.deepEqual(reconcileSaved(submitted, current, [u('ana@example.com', 'editor')]), current)
})

test('reconcileSaved: users and groups with the same text are different identities', () => {
  const submitted = [u('team'), g('team', 'editor')]
  const stored = [g('team', 'editor'), u('team')]
  const current = [u('team', 'editor'), g('team', 'editor')]
  assert.deepEqual(reconcileSaved(submitted, current, stored), current)
})

test('reconcileSaved: nothing in, nothing out', () => {
  assert.deepEqual(reconcileSaved([], [], []), [])
  assert.deepEqual(reconcileSaved([u('a@example.com')], [], [u('a@example.com')]), [])
})

test('sameMembers compares by identity and role, not by order (the server answers sorted)', () => {
  const rows = [u('z@example.com', 'editor'), g('Ops'), u('a@example.com')]
  assert.equal(sameMembers(rows, byStore(rows)), true)
  assert.equal(sameMembers(rows, rows.map((r) => (r.principal === 'a@example.com' ? { ...r, role: 'editor' as const } : r))), false, 'a role differs')
  assert.equal(sameMembers(rows, rows.slice(1)), false, 'a row is missing')
  assert.equal(sameMembers([], []), true)
  assert.equal(sameMembers([u('A@Example.com')], [u('a@example.com')]), true, 'an address is case-insensitive')
})

// ---- one identity rule for every kind: trim + lower-case, as the server stores it (QA r3) ----
test('sameMembers: a mixed-case group, a mixed-case user and stray whitespace are the same members as the server stored them', () => {
  const onScreen = [g('Data Team', 'editor'), u('Ana@Example.com'), g('  OPS  ')]
  const stored = [g('data team', 'editor'), g('ops'), u('ana@example.com')] // lower-cased, trimmed, sorted
  assert.equal(sameMembers(onScreen, stored), true)
  assert.equal(sameMembers(onScreen, [g('data team'), g('ops'), u('ana@example.com')]), false, 'a role still differs')
})

test('reconcileSaved: a group is matched by its canonical identity and shows the server (canonical) spelling; the role on screen is kept', () => {
  const submitted = [g('Data Team'), u('Ana@Example.com', 'editor')]
  const current = [g('Data Team', 'editor'), u('Ana@Example.com', 'editor')] // the group became editor in flight
  const stored = [g('data team'), u('ana@example.com', 'editor')]
  assert.deepEqual(reconcileSaved(submitted, current, stored), [g('data team', 'editor'), u('ana@example.com', 'editor')])
  // and what it returns is not dirty against what the server stored (same roles) once nothing changed meanwhile
  assert.equal(sameMembers(reconcileSaved(submitted, submitted, stored), stored), true)
})

test('reconcileSaved: whitespace and case differences never detach a row, for users and groups alike', () => {
  const submitted = [g(' Ops ', 'editor'), u(' Bruno@Example.COM ')]
  const stored = [g('ops', 'editor'), u('bruno@example.com')]
  assert.deepEqual(reconcileSaved(submitted, submitted, stored), [g('ops', 'editor'), u('bruno@example.com')])
})

test('reconcileSaved: two groups that differ only by case are ONE identity after normalisation, so nothing is guessed for them', () => {
  const submitted = [g('Data'), g('data', 'editor')]
  assert.deepEqual(reconcileSaved(submitted, submitted, [g('data', 'editor')]), submitted)
})
