// The rank rules of shares (ui-polish-r3 SH5, design §2 "Who is who" and "What each role can do"): pure decisions, no database.
//
//   node --test server/shareAccess.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { canGrant, newShareToken, requireRank, roleRank, normalizeRoleFor, OWNER_RANK, isShareToken, SHARE_ROLES } from './shareAccess.ts'

test('roles rank view 1, edit 2, manage 3; the owner is the implicit 4; anything else is 0', () => {
  assert.deepEqual(SHARE_ROLES, ['view', 'edit', 'manage'])
  assert.deepEqual(['view', 'edit', 'manage', 'owner', '', 'admin', null, undefined, 3].map(roleRank), [1, 2, 3, 0, 0, 0, 0, 0, 0])
  assert.equal(OWNER_RANK, 4)
})

test('requireRank: 404 for no access at all (existence never leaks), 403 for a rank too low, 200 otherwise', () => {
  assert.equal(requireRank(0, 1), 404)
  assert.equal(requireRank(0, 4), 404)
  assert.equal(requireRank(1, 1), 200)
  assert.equal(requireRank(1, 2), 403)
  assert.equal(requireRank(3, 3), 200)
  assert.equal(requireRank(3, 4), 403)
  assert.equal(requireRank(4, 4), 200)
})

test('canGrant: snapshot recipients are view only and only the owner grants; live manage grants up to manage; nobody else grants', () => {
  // D87: a snapshot has no edit or manage role, and only its owner adds recipients
  assert.equal(canGrant('snapshot', OWNER_RANK, 'view'), true)
  assert.equal(canGrant('snapshot', OWNER_RANK, 'edit'), false)
  assert.equal(canGrant('snapshot', OWNER_RANK, 'manage'), false)
  for (const rank of [1, 2, 3]) assert.equal(canGrant('snapshot', rank, 'view'), false, `rank ${rank}`)
  // live: owner anything, manage up to manage, edit and view nothing
  for (const role of SHARE_ROLES) assert.equal(canGrant('live', OWNER_RANK, role), true, role)
  for (const role of SHARE_ROLES) assert.equal(canGrant('live', 3, role), true, `manage → ${role}`)
  for (const rank of [0, 1, 2]) assert.equal(canGrant('live', rank, 'view'), false, `rank ${rank}`)
  assert.equal(canGrant('live', OWNER_RANK, 'owner'), false)
  assert.equal(canGrant('live', 3, 'superuser'), false)
})

test('an image has no edit route: edit normalizes to view; other kinds keep the role', () => {
  assert.equal(normalizeRoleFor({ kind: 'artifact', artifactKind: 'image' }, 'edit'), 'view')
  assert.equal(normalizeRoleFor({ kind: 'artifact', artifactKind: 'image' }, 'manage'), 'manage')
  assert.equal(normalizeRoleFor({ kind: 'artifact', artifactKind: 'deck' }, 'edit'), 'edit')
  assert.equal(normalizeRoleFor({ kind: 'chat' }, 'edit'), 'edit')
})

test('the token is 128 random bits as 22 base64url characters, and a malformed one is recognized without a query', () => {
  const seen = new Set<string>()
  for (let i = 0; i < 200; i++) {
    const t = newShareToken()
    assert.match(t, /^[A-Za-z0-9_-]{22}$/)
    assert.ok(isShareToken(t))
    seen.add(t)
  }
  assert.equal(seen.size, 200)
  for (const bad of ['', 'short', 'x'.repeat(21), 'x'.repeat(23), `${'x'.repeat(21)}=`, `${'x'.repeat(21)}/`, `${'x'.repeat(21)} `, null, undefined, 42]) assert.equal(isShareToken(bad), false, String(bad))
})
