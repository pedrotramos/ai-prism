// SH1 (D84): app_settings['sharing'], the admin policy of sharing. Keys exactly as in the design (§2, "Admin policy");
// later PRs only add values. A missing or hand-edited row reads as the defaults, never as "everything on".
//
//   node --test server/domains/artifacts/sharingPolicy.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { SHARING_DEFAULTS, SHARING_KEY, normalizeSharing, validateSharingPatch, mergeSharing } from './sharingPolicy.ts'

test('the key and the defaults match the design', () => {
  assert.equal(SHARING_KEY, 'sharing')
  assert.deepEqual(SHARING_DEFAULTS, {
    projects: 'on',
    snapshot: 'on',
    live: 'off',
    chats: 'on',
    artifacts: 'on',
    maxRole: 'manage',
    allowCopy: true,
    toolPayloads: 'never',
    sharedToolPayloads: 'author_only',
    recipients: 'users_and_groups',
    maxExpiryDays: 90,
    allowNeverExpire: true,
  })
})

test('normalizeSharing: absent, wrong type or invalid values read as the defaults', () => {
  assert.deepEqual(normalizeSharing(undefined), SHARING_DEFAULTS)
  assert.deepEqual(normalizeSharing('on'), SHARING_DEFAULTS)
  assert.deepEqual(normalizeSharing([]), SHARING_DEFAULTS)
  const n = normalizeSharing({ projects: 'maybe', sharedToolPayloads: 'everyone', maxExpiryDays: 9999, maxRole: 'root', allowCopy: 'no', extra: 1 })
  assert.deepEqual(n, SHARING_DEFAULTS)
})

test('normalizeSharing keeps the valid keys and ignores unknown ones', () => {
  const n = normalizeSharing({ projects: 'off', sharedToolPayloads: 'all', maxExpiryDays: 30, evil: true })
  assert.equal(n.projects, 'off')
  assert.equal(n.sharedToolPayloads, 'all')
  assert.equal(n.maxExpiryDays, 30)
  assert.equal(n.snapshot, 'on')
  assert.ok(!('evil' in n))
})

test('validateSharingPatch: partial objects, strict values, no unknown keys', () => {
  assert.deepEqual(validateSharingPatch({ projects: 'off' }), { patch: { projects: 'off' } })
  assert.deepEqual(validateSharingPatch({ sharedToolPayloads: 'all', maxExpiryDays: 365 }), { patch: { sharedToolPayloads: 'all', maxExpiryDays: 365 } })
  for (const bad of [null, [], 'x', {}, { projects: 'maybe' }, { maxExpiryDays: 0 }, { maxExpiryDays: 366 }, { maxExpiryDays: 1.5 }, { nope: 'on' }, { maxRole: 'owner' }, { allowCopy: 'false' }, { allowCopy: 0 }, { allowCopy: null }]) {
    assert.ok('error' in validateSharingPatch(bad), JSON.stringify(bad))
  }
})

test('mergeSharing applies a patch over the stored value', () => {
  assert.equal(mergeSharing({ projects: 'off' }, { sharedToolPayloads: 'all' }).projects, 'off')
  assert.equal(mergeSharing(undefined, { projects: 'off' }).snapshot, 'on')
})

test('allowCopy: a boolean, default true; a missing or non-boolean stored value reads as true; false is kept', () => {
  assert.equal(normalizeSharing({}).allowCopy, true)
  assert.equal(normalizeSharing({ allowCopy: 'false' }).allowCopy, true)
  assert.equal(normalizeSharing({ allowCopy: false }).allowCopy, false)
  assert.deepEqual(validateSharingPatch({ allowCopy: false }), { patch: { allowCopy: false } })
  assert.equal(mergeSharing({ allowCopy: false }, { projects: 'off' }).allowCopy, false)
})

test('allowNeverExpire (w1-share): a boolean, default true; a non-boolean stored value reads as true; false is kept; the patch validates it', () => {
  assert.equal(normalizeSharing({}).allowNeverExpire, true)
  assert.equal(normalizeSharing({ allowNeverExpire: 'no' }).allowNeverExpire, true)
  assert.equal(normalizeSharing({ allowNeverExpire: false }).allowNeverExpire, false)
  assert.deepEqual(validateSharingPatch({ allowNeverExpire: false }), { patch: { allowNeverExpire: false } })
  for (const bad of ['false', 0, null]) assert.ok('error' in validateSharingPatch({ allowNeverExpire: bad }), String(bad))
})
