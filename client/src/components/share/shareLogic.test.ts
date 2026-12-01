// The pure logic of the sharing UI (ui-polish-r3 SH6): request bodies, the link, the acknowledgment, error copy, what a row may do.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ackKeys, authorCount, createBody, DEFAULT_EXPIRY, EXPIRY_PRESETS, liveState, needsAck, parseRecipientInput, previewUrl, retryAfterSeconds, rowActions, shareErrorKey, showsRoster, shareLink, SHARE_ERROR_CODES,
} from './shareLogic.ts'

const chat = { kind: 'chat', sessionId: '42' } as const
const deck = { kind: 'artifact', artifact: { kind: 'deck', id: '7' } } as const

test('expiry presets are 7, 30 and 90 days and 30 is the default', () => {
  assert.deepEqual([...EXPIRY_PRESETS], [7, 30, 90])
  assert.equal(DEFAULT_EXPIRY, 30)
})

test('the preview url names the source and the mode', () => {
  assert.equal(previewUrl(chat), '/api/shares/preview?mode=snapshot&sessionId=42')
  assert.equal(previewUrl(deck), '/api/shares/preview?mode=snapshot&artifactKind=deck&artifactId=7')
})

test('the link is built from the page, never from the server url', () => {
  assert.equal(shareLink({ origin: 'https://app.example.com', pathname: '/' }, 'abcDEF_-123'), 'https://app.example.com/#/s/abcDEF_-123')
})

test('a recipient typed as an address is a user, anything else a group; blanks are refused', () => {
  assert.deepEqual(parseRecipientInput('  Ana.Lima@Example.com '), { kind: 'user', principal: 'ana.lima@example.com' })
  assert.deepEqual(parseRecipientInput('Data Team'), { kind: 'group', principal: 'data team' })
  assert.equal(parseRecipientInput('   '), null)
})

test('the acknowledgment sends the server keys, and only OBO data requires it', () => {
  const p = { dataSources: [{ kind: 'genie', label: 'Sales', obo: true, count: 2, key: 'genie:Sales' }, { kind: 'file', label: 'a.pdf', obo: false, count: 1, key: 'file:a.pdf' }], requiresAcknowledgment: true, authorCount: 1 }
  assert.deepEqual(ackKeys(p), ['genie:Sales', 'file:a.pdf'])
  assert.equal(needsAck(p), true)
  assert.equal(needsAck({ ...p, requiresAcknowledgment: false }), false)
})

test('the author count only counts past one', () => {
  assert.equal(authorCount({ authorCount: 3 }), 3)
  assert.equal(authorCount({}), 1)
  assert.equal(authorCount({ authorCount: 0 }), 1)
})

test('create body: snapshot, no role on recipients, the acknowledged keys', () => {
  const body = createBody({ source: chat, recipients: [{ kind: 'user', principal: 'a@x.com' }], days: 30, ack: ['genie:Sales'] })
  assert.deepEqual(body, { mode: 'snapshot', kind: 'chat', sessionId: '42', recipients: [{ kind: 'user', principal: 'a@x.com' }], expiresInDays: 30, acknowledgedSources: ['genie:Sales'] })
  const art = createBody({ source: deck, recipients: [{ kind: 'group', principal: 'g' }], days: 7, ack: [] })
  assert.deepEqual(art.artifact, { kind: 'deck', id: '7' })
  assert.equal(art.kind, 'artifact')
  assert.ok(!('role' in (art.recipients as object[])[0]!))
})

test('live is always disabled: "soon", or the project tooltip for a project chat or a 409', () => {
  assert.deepEqual(liveState({ inProject: false, projectConflict: false }), { disabled: true, reason: 'soon' })
  assert.deepEqual(liveState({ inProject: true, projectConflict: false }), { disabled: true, reason: 'project' })
  assert.deepEqual(liveState({ inProject: false, projectConflict: true }), { disabled: true, reason: 'project' })
})

test('every code the share routes ship has its own catalog key; an unknown one falls back by status', () => {
  for (const c of ['ephemeral_chat', 'copy_disabled', 'too_many_recipients', 'image_unavailable', 'scim_unavailable', 'sources_changed', 'invalid_recipient', 'invalid_role', 'expiry_out_of_range', 'snapshot_too_large', 'sharing_disabled', 'not_owner', 'role_not_allowed', 'source_not_found', 'share_not_found', 'use_project_membership']) {
    assert.ok(SHARE_ERROR_CODES.includes(c), c)
    assert.equal(shareErrorKey({ status: 400, code: c }), `share.error.${c}`)
  }
  assert.equal(shareErrorKey({ status: 400, code: 'invalid_session_id' }), 'share.error.invalid')
  assert.equal(shareErrorKey({ status: 0, code: 'network' }), 'share.error.network')
  assert.equal(shareErrorKey({ status: 500, code: 'internal_error' }), 'share.error.generic')
})

test('Retry-After is whole seconds, bounded', () => {
  assert.equal(retryAfterSeconds('5'), 5)
  assert.equal(retryAfterSeconds('0'), null)
  assert.equal(retryAfterSeconds('abc'), null)
  assert.equal(retryAfterSeconds(null), null)
  assert.equal(retryAfterSeconds('99999'), 120)
})

test('what a row may do: the owner everything, a source owner only revoke, a recipient nothing', () => {
  assert.deepEqual(rowActions({ myRole: 'owner' }), { add: true, remove: true, expiry: true, revoke: true })
  assert.deepEqual(rowActions({ myRole: 'owner', sourceOwnerOnly: true }), { add: false, remove: false, expiry: false, revoke: true })
  assert.deepEqual(rowActions({ myRole: 'view' }), { add: false, remove: false, expiry: false, revoke: false })
  assert.deepEqual(rowActions({ myRole: 'owner', revokedAt: '2026-01-01T00:00:00Z' }), { add: false, remove: false, expiry: false, revoke: false })
})

test('the roster and its count are hidden for a source-owner-only row', () => {
  assert.equal(showsRoster({ sourceOwnerOnly: true }), false)
  assert.equal(showsRoster({}), true)
  assert.equal(showsRoster({ sourceOwnerOnly: false }), true)
})
