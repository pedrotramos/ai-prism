// L4: isForbiddenScope had two byte-identical copies (shared/schedulesOauth.ts and offlineGrant.ts). It gates which scopes an offline (refresh-token) grant
// may ever hold, so the one that is left is pinned for every input class the copies handled: exact entry, dotted child, colon child, near-miss, case, empty.
import test from 'node:test'
import assert from 'node:assert/strict'
import { FORBIDDEN_SCOPES, isForbiddenScope } from '../../../shared/schedulesOauth.ts'

test('every FORBIDDEN_SCOPES entry is forbidden, and so is anything below it (".x" and ":x")', () => {
  assert.ok(FORBIDDEN_SCOPES.length > 0)
  for (const f of FORBIDDEN_SCOPES) {
    assert.equal(isForbiddenScope(f), true, f)
    assert.equal(isForbiddenScope(`${f}.child`), true, `${f}.child`)
    assert.equal(isForbiddenScope(`${f}:read`), true, `${f}:read`)
  }
})
test('a scope that merely starts with a forbidden name is allowed (no bare prefix match)', () => {
  for (const f of FORBIDDEN_SCOPES) assert.equal(isForbiddenScope(`${f}x`), false, `${f}x`)
  for (const s of ['sql', 'genie', 'model-serving', 'jobsearch', '']) assert.equal(isForbiddenScope(s), false, s)
})
test('matching is case-sensitive, as both copies were', () => {
  assert.equal(isForbiddenScope('JOBS'), false)
  assert.equal(isForbiddenScope('All-Apis'), false)
})
test('offlineGrant no longer defines or exports its own copy', async () => {
  const mod = await import('./offlineGrant.ts')
  assert.equal('isForbiddenScope' in mod, false)
})
