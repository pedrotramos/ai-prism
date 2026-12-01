// The sharing copy (ui-polish-r3 SH6): every string the dialog, the info popover, the manage panel, the shared view, the admin card and
// the error codes use exists in the three languages, and the info popover carries the draft copy of design section 2.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import catalogs from './index.ts'

const CODES = ['ephemeral_chat', 'copy_disabled', 'too_many_recipients', 'image_unavailable', 'scim_unavailable', 'sources_changed', 'invalid_recipient', 'invalid_role', 'expiry_out_of_range', 'snapshot_too_large', 'sharing_disabled', 'not_owner', 'role_not_allowed', 'source_not_found', 'share_not_found', 'use_project_membership']
const KEYS = [
  'share.dialog.title', 'share.mode.snapshot', 'share.mode.live', 'share.live.soon', 'share.live.project', 'share.info.aria', 'share.info.snapshot', 'share.info.live', 'share.info.both',
  'share.recipient.view', 'share.recipient.viewTip', 'share.expiry.label', 'share.sources.title', 'share.sources.authors', 'share.ack', 'share.copyLink', 'share.submit',
  'share.manage.title', 'share.manage.revoke', 'share.manage.expiry', 'share.shared.copy', 'share.shared.notFound', 'share.shared.liveSoon', 'share.shared.banner',
  'admin.shares.title', 'admin.shares.revoke', 'artifacts.confirm.snapshots', 'artifacts.scope.shared_with_me', 'artifacts.scope.shared_by_me', 'share.retryIn',
  ...CODES.map((c) => `share.error.${c}`),
]

test('every sharing key exists in pt, en and es', () => {
  for (const lang of ['pt', 'en', 'es'] as const) for (const k of KEYS) assert.ok(typeof (catalogs[lang] as Record<string, string>)[k] === 'string', `${lang} ${k}`)
})

test('the delete confirmation says the chat copies keep the artifact, with the count', () => {
  assert.match(catalogs.pt['artifacts.confirm.snapshots']!, /cópias do chat compartilhadas continuam com este artefato/)
  assert.match(catalogs.pt['artifacts.confirm.snapshots']!, /\{n\}/)
  assert.match(catalogs.en['artifacts.confirm.snapshots']!, /\{n\}/)
})

test('the snapshot is explained as view only with a copy of one\'s own', () => {
  assert.match(catalogs.en['share.info.snapshot']!, /exactly as it is now/)
  assert.match(catalogs.pt['share.info.snapshot']!, /exatamente como está agora/)
  assert.match(catalogs.es['share.info.snapshot']!, /exactamente como está ahora/)
})
