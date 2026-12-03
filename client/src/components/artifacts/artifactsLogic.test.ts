// The Artifacts tab's pure logic (ui-polish-r3 SH3): the request URL, merging pages, what a card can do, where "Open" goes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { KINDS, SCOPES, canDelete, failureKey, listKey, listUrl, mergePages, openPlan, showsLoading } from './artifactsLogic.ts'
import type { ArtifactItem } from './artifactsLogic.ts'

const item = (over: Partial<ArtifactItem> = {}): ArtifactItem => ({
  kind: 'deck', id: '1', title: 'T', updatedAt: '2026-11-30T12:00:00.000Z', updatedBy: null, sessionId: '9', projectId: null, share: null, readOnly: false, owner: 'a@x.com', ...over,
})

test('the kinds and scopes the tab offers today (the shared scopes arrive with SH6/SH8)', () => {
  assert.deepEqual([...KINDS], ['deck', 'spreadsheet', 'document', 'image'])
  assert.deepEqual([...SCOPES], ['mine', 'projects', 'shared_with_me', 'shared_by_me'])
})

test('listUrl sends only what is set, encoded, scope always', () => {
  assert.equal(listUrl({ scope: 'mine' }), '/api/artifacts?scope=mine')
  assert.equal(listUrl({ scope: 'projects', kind: 'image', q: 'q3 & más', cursor: 'a-b_c', limit: 24 }), '/api/artifacts?scope=projects&kind=image&q=q3+%26+m%C3%A1s&cursor=a-b_c&limit=24')
  assert.equal(listUrl({ scope: 'mine', kind: null, q: '   ', cursor: null }), '/api/artifacts?scope=mine')
})

test('mergePages appends the next page, drops a row already shown, keeps the order', () => {
  const a = item({ id: '1' })
  const b = item({ id: '2' })
  const dupOfA = item({ id: '1', title: 'newer copy' })
  const imageSameId = item({ kind: 'image', id: '1' })
  assert.deepEqual(mergePages([a, b], [dupOfA, imageSameId]).map((i) => `${i.kind}:${i.id}:${i.title}`), ['deck:1:T', 'deck:2:T', 'image:1:T'])
  assert.deepEqual(mergePages([], [a]), [a])
})

test('delete is offered for what the caller can write (the server still decides: 403 not_owner)', () => {
  assert.equal(canDelete(item()), true)
  assert.equal(canDelete(item({ readOnly: true })), false)
})

test('Open: a deck, sheet or document opens in its studio inside its chat; an image opens its chat; no chat means nothing', () => {
  assert.deepEqual(openPlan(item({ kind: 'deck', id: '5', sessionId: '9' })), { sessionId: '9', studio: { kind: 'deck', id: '5' } })
  assert.deepEqual(openPlan(item({ kind: 'spreadsheet', id: '6' })), { sessionId: '9', studio: { kind: 'sheet', id: '6' } })
  assert.deepEqual(openPlan(item({ kind: 'document', id: '7' })), { sessionId: '9', studio: { kind: 'doc', id: '7' } })
  assert.deepEqual(openPlan(item({ kind: 'image', id: '8' })), { sessionId: '9', studio: null })
  assert.equal(openPlan(item({ sessionId: null })), null)
  // SH8: an artifact shared with me, snapshot or live, opens as the received share
  assert.deepEqual(openPlan(item({ sessionId: null, share: { token: 'tk', mode: 'live', myRole: 'edit' } })), { shareToken: 'tk' })
  assert.deepEqual(openPlan(item({ sessionId: null, share: { token: 'tk', mode: 'snapshot', myRole: 'view' } })), { shareToken: 'tk' })
})

test('SH8: a scope, kind or search change reads as loading in the SAME render (no frame of the previous list\'s empty state)', () => {
  const a = listKey('mine', null, '')
  const b = listKey('shared_with_me', null, '')
  assert.notEqual(a, b)
  assert.equal(listKey('mine', 'deck', 'q'), listKey('mine', 'deck', 'q'))
  // settled on `a`, the request state says "not loading", the scope is now `b`: still loading
  assert.equal(showsLoading({ loading: false, settledKey: a, key: b }), true)
  assert.equal(showsLoading({ loading: false, settledKey: b, key: b }), false)
  assert.equal(showsLoading({ loading: true, settledKey: b, key: b }), true)
  assert.equal(showsLoading({ loading: false, settledKey: null, key: a }), true)
})

test('failure copy: a code the server sends maps to a catalog key, anything else to the generic one', () => {
  assert.equal(failureKey({ status: 403, code: 'not_owner' }, 'delete'), 'artifacts.error.notOwner')
  assert.equal(failureKey({ status: 404, code: 'artifact_not_found' }, 'delete'), 'artifacts.error.gone')
  assert.equal(failureKey({ status: 0, code: 'network' }, 'list'), 'artifacts.error.network')
  assert.equal(failureKey({ status: 500, code: 'internal_error' }, 'list'), 'artifacts.error.list')
  assert.equal(failureKey({ status: 500, code: 'internal_error' }, 'delete'), 'artifacts.error.delete')
  assert.equal(failureKey(null, 'list'), 'artifacts.error.list')
})

import { SCOPES as SH6_SCOPES, canShare, deleteImpactUrl, shareBadge } from './artifactsLogic.ts'
import type { ArtifactItem as SH6Item } from './artifactsLogic.ts'
const sh6 = (over: Partial<SH6Item> = {}): SH6Item => ({ kind: 'deck', id: '5', title: 't', updatedAt: '2026-01-01T00:00:00Z', updatedBy: null, sessionId: '1', projectId: null, share: null, readOnly: false, owner: 'a@x.com', ...over })

test('the shared scopes are served (SH6)', () => {
  assert.deepEqual([...SH6_SCOPES], ['mine', 'projects', 'shared_with_me', 'shared_by_me'])
})
test('share is offered to the owner of a personal artifact only; the badge names mode and role', () => {
  assert.equal(canShare(sh6()), true)
  assert.equal(canShare(sh6({ readOnly: true })), false)
  assert.equal(canShare(sh6({ projectId: '3' })), false)
  assert.equal(shareBadge(sh6()), null)
  assert.deepEqual(shareBadge(sh6({ share: { token: 'x', mode: 'snapshot', myRole: 'view' } })), { modeKey: 'share.mode.snapshot', roleKey: 'share.role.view' })
})
test('the delete impact url counts the chat snapshots that hold the artifact', () => {
  assert.equal(deleteImpactUrl({ kind: 'deck', id: '5' }), '/api/artifacts/deck/5/chat-snapshots')
})
