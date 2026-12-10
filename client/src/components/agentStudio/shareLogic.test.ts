import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addMember, broadErrorKey, parseRowErrors, reconcileSaved, canRequestBroad, historyActions, memberErrorKey, parsePrincipal, rowIssues, setRole, statusTone, MAX_MEMBERS } from './shareLogic.ts'
import type { MemberRow } from './shareLogic.ts'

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
  assert.equal(m.get('group:Data Team'), 'invalid_member')
  assert.equal(m.get('user:ana@example.com'), 'owner', 'a user key is lower-case, like the rows')
  assert.equal(m.get('user:x@example.com'), 'scim_unavailable')
  assert.equal(m.get('user:y@example.com'), 'invalid_member', 'an unknown code reads as a refused member')
  assert.equal(m.size, 4)
  assert.equal(parseRowErrors(undefined).size, 0)
  assert.equal(parseRowErrors('x').size, 0)
})
