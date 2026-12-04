// versioning-v4: the pure rules of the studio's version UI (lock state, /state poll back-off, which buttons are on, which toast shows).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UNLOCKED, reduceLock, isLocked, pollDelay, shouldPoll, canSaveVersion, canRestore, writeToast, sourceIconKey, refusalNotice, afterUnlock, inertAttr } from './versionsLogic.ts'

test('artifact_phase locks with the phase and idle unlocks; artifact_version unlocks at once (the lease ended with the commit)', () => {
  let s = reduceLock(UNLOCKED, { type: 'phase', phase: 'generating' })
  assert.equal(s.phase, 'generating')
  assert.ok(isLocked(s))
  s = reduceLock(s, { type: 'phase', phase: 'reviewing' })
  assert.equal(s.phase, 'reviewing')
  assert.ok(isLocked(reduceLock(s, { type: 'phase', phase: 'reviewing' })))
  assert.ok(!isLocked(reduceLock(s, { type: 'version', versionNo: 5 })))
  assert.ok(!isLocked(reduceLock(s, { type: 'phase', phase: 'idle' })))
})

test('a 409 busy locks (with the named phase, or a generic busy) and /state idle unlocks', () => {
  const a = reduceLock(UNLOCKED, { type: 'busy', phase: 'reviewing', retryAfterMs: 4000 })
  assert.equal(a.phase, 'reviewing')
  assert.equal(a.via, 'busy')
  const b = reduceLock(UNLOCKED, { type: 'busy' })
  assert.equal(b.phase, 'busy')
  assert.ok(isLocked(b))
  assert.ok(!isLocked(reduceLock(b, { type: 'state', state: { phase: 'idle' } })))
  assert.equal(reduceLock(b, { type: 'state', state: { phase: 'generating' } }).phase, 'generating')
})

test('artifact_phase with another artifact is the caller\'s business; an unknown phase never locks', () => {
  assert.ok(!isLocked(reduceLock(UNLOCKED, { type: 'phase', phase: 'bogus' as never })))
})

test('the /state poll starts at 2 s, backs off to 10 s and never exceeds it', () => {
  const d = [0, 1, 2, 3, 4, 5, 20].map(pollDelay)
  assert.equal(d[0], 2000)
  for (let i = 1; i < d.length; i++) assert.ok(d[i]! >= d[i - 1]!)
  assert.equal(d[d.length - 1], 10000)
  assert.ok(d.every((x) => x >= 2000 && x <= 10000))
})

test('the poll runs only while locked through a busy answer or a state read, and pauses while the tab is hidden', () => {
  const busy = reduceLock(UNLOCKED, { type: 'busy' })
  assert.ok(shouldPoll(busy, false))
  assert.ok(!shouldPoll(busy, true))
  assert.ok(!shouldPoll(UNLOCKED, false))
  // an SSE lock ends with the stream's own event: the poll is only its fallback, still bounded by the same rules
  assert.ok(shouldPoll(reduceLock(UNLOCKED, { type: 'phase', phase: 'generating' }), false))
})

test('Save version is on only while the head has a draft, unlocked, not while viewing an old version, and only for an editor', () => {
  const base = { draft: true, locked: false, viewing: false, canEdit: true }
  assert.ok(canSaveVersion(base))
  assert.ok(!canSaveVersion({ ...base, draft: false }))
  assert.ok(!canSaveVersion({ ...base, locked: true }))
  assert.ok(!canSaveVersion({ ...base, viewing: true }))
  assert.ok(!canSaveVersion({ ...base, canEdit: false }))
})

test('Restore is hidden on the version that equals a clean head, and off under the lock or for a viewer', () => {
  const base = { viewedNo: 3, headNo: 6, draft: false, locked: false, canEdit: true }
  assert.equal(canRestore(base), true)
  assert.equal(canRestore({ ...base, viewedNo: 6 }), false) // the head, clean
  assert.equal(canRestore({ ...base, viewedNo: 6, draft: true }), true) // a dirty head differs from its last version
  assert.equal(canRestore({ ...base, locked: true }), false)
  assert.equal(canRestore({ ...base, canEdit: false }), false)
})

test('toasts: created:false shows none; a save names the new version; a restore names both', () => {
  assert.equal(writeToast('save', { versionNo: 4, revision: 9, created: false }), null)
  assert.deepEqual(writeToast('save', { versionNo: 5, revision: 10, created: true }), { key: 'versions.saved', vars: { n: 5 } })
  assert.deepEqual(writeToast('restore', { versionNo: 7, revision: 11, created: true }, 3), { key: 'versions.restored', vars: { from: 3, n: 7 } })
})

test('each version source has an icon key, an unknown one falls back', () => {
  for (const s of ['chat_create', 'chat_edit', 'studio_save', 'studio_ai', 'draft_seal', 'restore', 'legacy', 'backfill', 'fork']) assert.equal(typeof sourceIconKey(s as never), 'string')
  assert.equal(sourceIconKey('nope' as never), 'studio')
})

test('a refused chat edit becomes one live notice per artifact, with the busy phase only for busy', () => {
  const n = refusalNotice({ artifactKind: 'deck', artifactId: 4, reason: 'busy', phase: 'reviewing', retryAfterMs: 5000 })
  assert.equal(n.key, 'versions.refused.busy')
  assert.deepEqual(n.vars, { phaseKey: 'versions.phase.reviewing' })
  assert.equal(refusalNotice({ artifactKind: 'deck', artifactId: 4, reason: 'read_only' }).key, 'versions.refused.read_only')
  assert.equal(refusalNotice({ artifactKind: 'deck', artifactId: 4, reason: 'gone' }).key, 'versions.refused.gone')
  assert.equal(refusalNotice({ artifactKind: 'deck', artifactId: 4, reason: 'other_chat' }).key, 'versions.refused.other_chat')
  assert.equal(refusalNotice({ artifactKind: 'deck', artifactId: 4, reason: 'weird' as never }).key, 'versions.refused.busy')
})

// QA round 1, B1: what the studio does when the lease ends. Typed-but-unsaved edits are never wiped by a reload.
test('after the lease ends: a failed save is sent again, unsaved edits are kept (their save meets the conflict dialog), a moved head reloads, else nothing', () => {
  assert.equal(afterUnlock({ pendingSave: true, unsavedEdits: false, moved: true }), 'retry')
  assert.equal(afterUnlock({ pendingSave: true, unsavedEdits: true, moved: true }), 'retry')
  assert.equal(afterUnlock({ pendingSave: false, unsavedEdits: true, moved: true }), 'keep')
  assert.equal(afterUnlock({ pendingSave: false, unsavedEdits: false, moved: true }), 'reload')
  assert.equal(afterUnlock({ pendingSave: false, unsavedEdits: false, moved: false }), 'none')
})

test('inertAttr is the HTML inert attribute while locked and nothing otherwise', () => {
  assert.deepEqual(inertAttr(true), { inert: '' })
  assert.deepEqual(inertAttr(false), {})
})
