// thumbnailUrl on the artifact listing and on the version metadata (design-charts §5.6): null when ARTIFACT_THUMBNAILS is off or the kind is an image.
//   node --test server/domains/artifacts/thumbnails/urls.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { attachThumbnailUrls, versionThumbnailUrl } from './urls.ts'

const item = (kind: string, id: string, extra: Record<string, unknown> = {}) => ({ kind, id, title: 't', share: null, ...extra })
/** a client whose revision query answers from `revs` (kind:id -> revision) and counts its calls */
function client(revs: Record<string, number>) {
  const calls: { sql: string; params: unknown[] }[] = []
  return {
    calls,
    query: async (sql: string, params: unknown[]) => {
      calls.push({ sql, params })
      const table = /FROM (chat_\w+)/.exec(sql)?.[1]
      const kind = table === 'chat_decks' ? 'deck' : table === 'chat_spreadsheets' ? 'spreadsheet' : 'document'
      const ids = params[0] as string[]
      return { rows: ids.filter((id) => `${kind}:${id}` in revs).map((id) => ({ id, revision: revs[`${kind}:${id}`] })) }
    },
  }
}

test('each readable head gets the owner URL with its revision and the template key; an image gets null', async () => {
  const c = client({ 'deck:1': 4, 'document:2': 9 })
  const items = [item('deck', '1'), item('document', '2'), item('image', '3')]
  await attachThumbnailUrls(c as never, 'a@example.com', items as never, { templateKey: 'k1', flag: undefined })
  assert.deepEqual(items.map((i) => (i as { thumbnailUrl?: unknown }).thumbnailUrl), ['/api/artifacts/deck/1/thumbnail?r=4&t=k1', '/api/artifacts/document/2/thumbnail?r=9&t=k1', null])
})

test('one revision query per kind present, never one per item', async () => {
  const c = client({ 'deck:1': 1, 'deck:2': 1, 'deck:3': 1, 'spreadsheet:4': 1 })
  await attachThumbnailUrls(c as never, 'a@example.com', [item('deck', '1'), item('deck', '2'), item('deck', '3'), item('spreadsheet', '4')] as never, { flag: undefined })
  assert.equal(c.calls.length, 2)
})

test('the revision query repeats the owner read rule (artifactReadSql), so a head the caller cannot read gets no URL', async () => {
  const c = client({})
  const items = [item('deck', '1')]
  await attachThumbnailUrls(c as never, 'a@example.com', items as never, { flag: undefined })
  assert.match(c.calls[0]?.sql ?? '', /chat_sessions/)
  assert.equal((items[0] as { thumbnailUrl?: unknown }).thumbnailUrl, null)
})

test('an item reached only through a `versions` share points at the share route with its newest listed version', async () => {
  const c = client({})
  const items = [item('deck', '1', { access: 'versions', sharedVersionNos: [3, 7], share: { token: 'T'.repeat(22), mode: 'snapshot', myRole: 'view' } })]
  await attachThumbnailUrls(c as never, 'a@example.com', items as never, { flag: undefined })
  assert.equal((items[0] as { thumbnailUrl?: unknown }).thumbnailUrl, `/api/shares/${'T'.repeat(22)}/thumbnail?v=7`)
})

test('ARTIFACT_THUMBNAILS=off: every thumbnailUrl is null and the database is not asked', async () => {
  const c = client({ 'deck:1': 4 })
  const items = [item('deck', '1'), item('document', '2')]
  await attachThumbnailUrls(c as never, 'a@example.com', items as never, { flag: 'off' })
  assert.deepEqual(items.map((i) => (i as { thumbnailUrl?: unknown }).thumbnailUrl), [null, null])
  assert.equal(c.calls.length, 0)
})

test('a per-kind switch (`deck:off`) nulls only that kind', async () => {
  const c = client({ 'deck:1': 4, 'document:2': 9 })
  const items = [item('deck', '1'), item('document', '2')]
  await attachThumbnailUrls(c as never, 'a@example.com', items as never, { flag: 'deck:off' })
  assert.deepEqual(items.map((i) => (i as { thumbnailUrl?: unknown }).thumbnailUrl), [null, '/api/artifacts/document/2/thumbnail?r=9'])
})

test('versionThumbnailUrl: the sealed version URL (no revision), null when off', () => {
  assert.equal(versionThumbnailUrl('deck', '7', 3, { templateKey: 'k', flag: undefined }), '/api/artifacts/deck/7/thumbnail?v=3&t=k')
  assert.equal(versionThumbnailUrl('deck', '7', 3, { flag: 'off' }), null)
  assert.equal(versionThumbnailUrl('spreadsheet', '7', 3, { flag: 'spreadsheet:off' }), null)
})
