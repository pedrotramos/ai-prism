// The pure logic of the sharing UI (ui-polish-r3 SH6): request bodies, the link, the acknowledgment, error copy, what a row may do.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ackKeys, authorCount, createBody, customExpiryError, DEFAULT_EXPIRY, expiresInOf, expiryOptions, EXPIRY_PRESETS, neverExpires, liveState, needsAck, parseRecipientInput, previewUrl, retryAfterSeconds, rowActions, shareErrorKey, showsRoster, shareLink, SHARE_ERROR_CODES,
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
  const body = createBody({ source: chat, recipients: [{ kind: 'user', principal: 'a@example.com' }], expiry: { kind: 'preset', days: 30 }, ack: ['genie:Sales'] })
  assert.deepEqual(body, { mode: 'snapshot', kind: 'chat', sessionId: '42', recipients: [{ kind: 'user', principal: 'a@example.com' }], expiresIn: { value: 30, unit: 'days' }, acknowledgedSources: ['genie:Sales'] })
  const art = createBody({ source: deck, recipients: [{ kind: 'group', principal: 'g' }], expiry: { kind: 'preset', days: 7 }, ack: [] })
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

// ---- SH8: live sharing UX ------------------------------------------------------------------------------------------------------------
import { allowedRoles, chatAccess, createBodyLive, liveDialogState, seedChip } from './shareLogic.ts'

test('SH8 live is offered only while the admin switch is on; a project chat keeps the project path; an unknown policy fails closed', () => {
  assert.deepEqual(liveDialogState({ inProject: false, projectConflict: false, liveAllowed: true }), { disabled: false, reason: null })
  assert.deepEqual(liveDialogState({ inProject: false, projectConflict: false, liveAllowed: false }), { disabled: true, reason: 'admin' })
  assert.deepEqual(liveDialogState({ inProject: false, projectConflict: false, liveAllowed: undefined }), { disabled: true, reason: 'admin' })
  assert.deepEqual(liveDialogState({ inProject: true, projectConflict: false, liveAllowed: true }), { disabled: true, reason: 'project' })
  assert.deepEqual(liveDialogState({ inProject: false, projectConflict: true, liveAllowed: true }), { disabled: true, reason: 'project' })
})

test('SH8 the roles a sharer may hand out: up to the admin maxRole and to their own rank; an image has no edit', () => {
  assert.deepEqual(allowedRoles({ maxRole: 'manage', mine: 'owner' }), ['view', 'edit', 'manage'])
  assert.deepEqual(allowedRoles({ maxRole: 'edit', mine: 'owner' }), ['view', 'edit'])
  assert.deepEqual(allowedRoles({ maxRole: 'manage', mine: 'manage' }), ['view', 'edit', 'manage'])
  assert.deepEqual(allowedRoles({ maxRole: 'manage', mine: 'edit' }), ['view', 'edit'])
  assert.deepEqual(allowedRoles({ maxRole: 'manage', mine: 'view' }), ['view'])
  assert.deepEqual(allowedRoles({ maxRole: 'manage', mine: 'owner', artifactKind: 'image' }), ['view', 'manage'])
  assert.deepEqual(allowedRoles({ maxRole: undefined, mine: 'owner' }), ['view'])
})

test('SH8 a live create body carries the mode and each recipient\'s role; a snapshot body still has none', () => {
  const body = createBodyLive({ source: chat, recipients: [{ kind: 'user', principal: 'a@example.com', role: 'edit' }, { kind: 'group', principal: 'g', role: 'view' }], expiry: { kind: 'preset', days: 7 }, ack: ['k'] })
  assert.equal(body.mode, 'live')
  assert.deepEqual(body.recipients, [{ kind: 'user', principal: 'a@example.com', role: 'edit' }, { kind: 'group', principal: 'g', role: 'view' }])
  assert.equal(createBody({ source: chat, recipients: [{ kind: 'user', principal: 'a@example.com' }], expiry: { kind: 'preset', days: 7 }, ack: [] }).mode, 'snapshot')
})

test('SH8 what a chat lets the caller do, by the share carried in the session payload', () => {
  assert.deepEqual(chatAccess(null), { live: false, role: null, post: true, rewrite: true, settings: true, share: true, remove: true, people: 0 })
  const as = (myRole: 'view' | 'edit' | 'manage' | 'owner', extra = {}) => chatAccess({ mode: 'live', myRole, ...extra })
  assert.deepEqual(as('view'), { live: true, role: 'view', post: false, rewrite: false, settings: false, share: false, remove: false, people: 0 })
  assert.deepEqual(as('edit'), { live: true, role: 'edit', post: true, rewrite: false, settings: false, share: false, remove: false, people: 0 })
  assert.deepEqual(as('manage'), { live: true, role: 'manage', post: true, rewrite: true, settings: true, share: true, remove: false, people: 0 })
  assert.deepEqual(as('owner', { recipients: 3 }), { live: true, role: 'owner', post: true, rewrite: true, settings: true, share: true, remove: true, people: 3 })
})

test('SH8 every share code SH7 shipped has a catalog key', () => {
  for (const c of ['share_read_only', 'live_shared', 'revision_required', 'turn_in_flight', 'artifact_read_only', 'tool_payloads_snapshot_only', 'payload_author_only']) {
    assert.ok(SHARE_ERROR_CODES.includes(c), c)
    assert.equal(shareErrorKey({ status: 403, code: c }), `share.error.${c}`)
  }
})

test('SH8 a live manager may add and remove people (never the expiry or the whole share); the owner everything; a viewer nothing', () => {
  assert.deepEqual(rowActions({ myRole: 'manage', mode: 'live' }), { add: true, remove: true, expiry: false, revoke: false })
  assert.deepEqual(rowActions({ myRole: 'edit', mode: 'live' }), { add: false, remove: false, expiry: false, revoke: false })
  assert.deepEqual(rowActions({ myRole: 'manage', mode: 'snapshot' }), { add: false, remove: false, expiry: false, revoke: false })
})

test('SH8 the Genie seed chip names the size and the source, and is absent when no seed was sent', () => {
  assert.equal(seedChip({ question: 'q' }), null)
  assert.deepEqual(seedChip({ contextSeed: 'abc', contextSeedChars: 1200, contextSeedSource: 'compaction' }), { chars: 1200, source: 'compaction' })
  assert.deepEqual(seedChip({ contextSeed: 'abcd' }), { chars: 4, source: null })
  assert.deepEqual(seedChip({ contextSeed: 'abc', contextSeedChars: 5, contextSeedSource: 'weird' }), { chars: 5, source: null })
})

test('expiresInOf: a preset is days, a custom is its own value and unit, never is null (the API meaning of "no expiry")', () => {
  assert.deepEqual(expiresInOf({ kind: 'preset', days: 7 }), { value: 7, unit: 'days' })
  assert.deepEqual(expiresInOf({ kind: 'custom', value: 8, unit: 'hours' }), { value: 8, unit: 'hours' })
  assert.equal(expiresInOf({ kind: 'never' }), null)
})

test('create bodies carry expiresIn: a custom 8 hours, and null for never (live too)', () => {
  const custom = createBody({ source: chat, recipients: [], expiry: { kind: 'custom', value: 8, unit: 'hours' }, ack: [] })
  assert.deepEqual(custom.expiresIn, { value: 8, unit: 'hours' })
  assert.ok(!('expiresInDays' in custom))
  const never = createBodyLive({ source: chat, recipients: [{ kind: 'user', principal: 'a@example.com', role: 'edit' }], expiry: { kind: 'never' }, ack: [] })
  assert.ok('expiresIn' in never && never.expiresIn === null)
  assert.equal(never.mode, 'live')
})

test('customExpiryError: whole numbers from 1 up to the admin maximum, in hours or days', () => {
  assert.equal(customExpiryError(8, 'hours', 90), null)
  assert.equal(customExpiryError(45, 'days', 90), null)
  assert.equal(customExpiryError(90, 'days', 90), null)
  assert.equal(customExpiryError(2160, 'hours', 90), null)
  assert.equal(customExpiryError(91, 'days', 90), 'too_long')
  assert.equal(customExpiryError(2161, 'hours', 90), 'too_long')
  for (const v of [0, -1, 1.5, NaN]) assert.equal(customExpiryError(v, 'hours', 90), 'invalid', String(v))
})

test('expiryOptions: the presets within the admin maximum, "never" only while the policy allows it (a preview without a policy fails closed)', () => {
  assert.deepEqual(expiryOptions({ maxExpiryDays: 90, allowNeverExpire: true }), { presets: [7, 30, 90], never: true, maxDays: 90 })
  assert.deepEqual(expiryOptions({ maxExpiryDays: 30, allowNeverExpire: false }), { presets: [7, 30], never: false, maxDays: 30 })
  assert.deepEqual(expiryOptions({ maxExpiryDays: 5 }), { presets: [5], never: false, maxDays: 5 })
  assert.deepEqual(expiryOptions(undefined), { presets: [7, 30, 90], never: false, maxDays: 90 })
})

test('neverExpires: a share with no expiry date', () => {
  assert.equal(neverExpires({ expiresAt: null }), true)
  assert.equal(neverExpires({ expiresAt: '2026-01-01T00:00:00Z' }), false)
})

test('the never-expire refusal has its own catalog key', () => {
  assert.ok(SHARE_ERROR_CODES.includes('never_expire_disabled'))
  assert.equal(shareErrorKey({ status: 400, code: 'never_expire_disabled' }), 'share.error.never_expire_disabled')
})

// ---- versioning-v5: the access of an artifact share ------------------------------------------------------------------------------------------------------
import { accessOf, accessOptions, createBodyAccess, isVersionedKind, MAX_SHARED_VERSIONS, toggleVersion, versionsPickError } from './shareLogic.ts'

test('accessOptions: "only these versions" is always offered; the live ones follow the admin switch, a project chat and the maxRole (fail closed without a policy)', () => {
  const o = (policy: Parameters<typeof accessOptions>[0]['policy'], extra = {}) => accessOptions({ inProject: false, projectConflict: false, policy, ...extra })
  assert.deepEqual(o({ live: true, maxRole: 'manage' }).map((x) => [x.id, x.disabled]), [['versions', false], ['all_versions', false], ['edit', false]])
  assert.deepEqual(o({ live: false, maxRole: 'manage' }).map((x) => [x.id, x.disabled, x.reason]), [['versions', false, null], ['all_versions', true, 'admin'], ['edit', true, 'admin']])
  assert.deepEqual(o(undefined).map((x) => x.disabled), [false, true, true])
  assert.deepEqual(o({ live: true, maxRole: 'view' }).map((x) => [x.id, x.disabled, x.reason]), [['versions', false, null], ['all_versions', false, null], ['edit', true, 'role']])
  assert.deepEqual(o({ live: true, maxRole: 'manage' }, { inProject: true }).map((x) => [x.disabled, x.reason]), [[false, null], [true, 'project'], [true, 'project']])
})

test('accessOf: "can edit" with the manage box is `manage`; nothing else changes', () => {
  assert.equal(accessOf('edit', true), 'manage')
  assert.equal(accessOf('edit', false), 'edit')
  assert.equal(accessOf('versions', true), 'versions')
  assert.equal(accessOf('all_versions', true), 'all_versions')
})

test('toggleVersion keeps the selection ascending, unticks, and stops at the maximum', () => {
  assert.deepEqual(toggleVersion([], 5), [5])
  assert.deepEqual(toggleVersion([5], 2), [2, 5])
  assert.deepEqual(toggleVersion([2, 5], 5), [2])
  const full = Array.from({ length: MAX_SHARED_VERSIONS }, (_, i) => i + 1)
  assert.deepEqual(toggleVersion(full, 99), full)
  assert.deepEqual(toggleVersion(full, 3).length, MAX_SHARED_VERSIONS - 1)
  assert.equal(versionsPickError([]), 'pick')
  assert.equal(versionsPickError([1]), null)
})

test('createBodyAccess sends access (never a mode), the versions and the base only for `versions`; isVersionedKind excludes images', () => {
  const expiry = { kind: 'preset', days: 30 } as const
  const rec = [{ kind: 'user', principal: 'a@x.test' }] as const
  const v = createBodyAccess({ source: deck, recipients: [...rec], expiry, ack: [], access: 'versions', versionNos: [7, 3], baseRevision: 4 })
  assert.deepEqual(v, { kind: 'artifact', artifact: { kind: 'deck', id: '7' }, access: 'versions', versionNos: [3, 7], baseRevision: 4, recipients: [{ kind: 'user', principal: 'a@x.test' }], expiresIn: { value: 30, unit: 'days' }, acknowledgedSources: [] })
  assert.equal('mode' in v, false)
  const e = createBodyAccess({ source: deck, recipients: [...rec], expiry, ack: [], access: 'manage', versionNos: [1] })
  assert.equal(e.access, 'manage')
  assert.equal('versionNos' in e, false)
  assert.equal('baseRevision' in e, false)
  assert.equal(isVersionedKind('deck') && isVersionedKind('document') && isVersionedKind('spreadsheet'), true)
  assert.equal(isVersionedKind('image'), false)
  for (const code of ['share_versions_invalid', 'invalid_access', 'version_required', 'deck_busy', 'document_conflict']) assert.equal(shareErrorKey({ status: 400, code }), `share.error.${code}`, code)
})
