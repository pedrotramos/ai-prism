// versioning-v4: the client of the versions API. Every write names its base in If-Match; Accept-Language travels on every call; a 428 is logged and never retried;
// a deck version's .pptx is posted with the ops of the rendered VERSION, to the version's own route.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createVersionsApi } from './versionsApi.ts'

interface Call {
  url: string
  init: RequestInit & { headers: Record<string, string> }
}
function fakeFetch(answers: Array<{ status?: number; body?: unknown; blob?: string }>) {
  const calls: Call[] = []
  const f = (async (url: string, init: Call['init']) => {
    calls.push({ url, init: { ...init, headers: init?.headers ?? {} } })
    const a = answers.shift() ?? { status: 200, body: {} }
    const status = a.status ?? 200
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => a.body ?? {},
      blob: async () => new Blob([a.blob ?? 'x']),
      headers: { get: () => null },
    } as unknown as Response
  }) as unknown as typeof fetch
  return { f, calls }
}
const mk = (answers: Array<{ status?: number; body?: unknown; blob?: string }>, lang = 'es') => {
  const { f, calls } = fakeFetch(answers)
  const logs: unknown[][] = []
  return { api: createVersionsApi({ fetch: f, lang: () => lang, log: (...a) => logs.push(a) }), calls, logs }
}

test('every call carries Accept-Language, in the UI language', async () => {
  const { api, calls } = mk([{ body: { phase: 'idle' } }, { body: { items: [] } }, { body: {} }], 'es')
  await api.state('deck', '4')
  await api.list('deck', '4')
  await api.get('deck', '4', 2)
  for (const c of calls) assert.equal(c.init.headers['Accept-Language'], 'es')
  assert.equal(calls[0]!.url, '/api/artifacts/deck/4/state')
  assert.equal(calls[1]!.url, '/api/artifacts/deck/4/versions')
  assert.equal(calls[2]!.url, '/api/artifacts/deck/4/versions/2')
})

test('save version and restore send If-Match (the strong, quoted-free integer the save routes read) and no body base', async () => {
  const { api, calls } = mk([{ body: { versionNo: 5, revision: 12, created: true } }, { body: { versionNo: 6, revision: 13, created: true } }])
  const saved = await api.save('spreadsheet', '9', 11)
  assert.deepEqual(saved, { versionNo: 5, revision: 12, created: true })
  await api.restore('spreadsheet', '9', 3, 12)
  assert.equal(calls[0]!.init.method, 'POST')
  assert.equal(calls[0]!.init.headers['If-Match'], '11')
  assert.equal(calls[0]!.url, '/api/artifacts/spreadsheet/9/versions')
  assert.equal(calls[1]!.url, '/api/artifacts/spreadsheet/9/versions/3/restore')
  assert.equal(calls[1]!.init.headers['If-Match'], '12')
  assert.ok(!('baseRevision' in JSON.parse(String(calls[0]!.init.body ?? '{}'))))
})

test('a write with no known revision is refused before the network (never a blind write)', async () => {
  const { api, calls } = mk([])
  await assert.rejects(() => api.save('deck', '4', null), (e: { code?: string }) => e.code === 'revision_unknown')
  assert.equal(calls.length, 0)
})

test('428 is a client bug: logged once, thrown, never retried', async () => {
  const { api, calls, logs } = mk([{ status: 428, body: { code: 'revision_required', message: 'x' } }])
  await assert.rejects(() => api.save('deck', '4', 3), (e: { status?: number; code?: string }) => e.status === 428 && e.code === 'revision_required')
  assert.equal(calls.length, 1)
  assert.equal(logs.length, 1)
})

test('409 conflict is flagged for the existing conflict dialog and carries the server revision', async () => {
  const { api } = mk([{ status: 409, body: { code: 'deck_conflict', revision: 14, message: 'm' } }])
  await assert.rejects(
    () => api.restore('deck', '4', 1, 3),
    (e: { conflict?: boolean; revision?: number; busy?: boolean }) => e.conflict === true && e.revision === 14 && !e.busy,
  )
})

test('409 busy carries the phase and retryAfterMs', async () => {
  const { api } = mk([{ status: 409, body: { code: 'document_busy', phase: 'reviewing', retryAfterMs: 7000, message: 'm' } }])
  await assert.rejects(
    () => api.save('document', '4', 3),
    (e: { busy?: boolean; phase?: string; retryAfterMs?: number; conflict?: boolean }) => e.busy === true && e.phase === 'reviewing' && e.retryAfterMs === 7000 && !e.conflict,
  )
})

test('a spreadsheet or document version exports by GET (md for markdown); a deck by POST with the ops it was given', async () => {
  const { api, calls } = mk([{ blob: 'xlsx' }, { blob: 'md' }, { blob: 'pptx' }])
  await api.exportVersion('spreadsheet', '9', 2, {})
  await api.exportVersion('document', '9', 2, { format: 'md' })
  const ops = [{ elements: [{ type: 'text' }] }, { elements: [] }]
  await api.exportVersion('deck', '4', 1, { ops, embedFonts: true })
  assert.equal(calls[0]!.init.method ?? 'GET', 'GET')
  assert.equal(calls[0]!.url, '/api/artifacts/spreadsheet/9/versions/2/export')
  assert.equal(calls[1]!.url, '/api/artifacts/document/9/versions/2/export?format=md')
  assert.equal(calls[2]!.url, '/api/artifacts/deck/4/versions/1/export')
  assert.equal(calls[2]!.init.method, 'POST')
  assert.deepEqual(JSON.parse(String(calls[2]!.init.body)), { slides: ops, embedFonts: true })
  assert.equal(calls[2]!.init.headers['Accept-Language'], 'es')
})

test('a deck export without ops is refused before the network: the head\'s DOM is never a stand-in', async () => {
  const { api, calls } = mk([])
  await assert.rejects(() => api.exportVersion('deck', '4', 1, {}), (e: { code?: string }) => e.code === 'ops_required')
  assert.equal(calls.length, 0)
})

test('400 export_slides_mismatch is logged and thrown, never retried with other ops', async () => {
  const { api, calls, logs } = mk([{ status: 400, body: { code: 'export_slides_mismatch', message: 'm' } }])
  await assert.rejects(() => api.exportVersion('deck', '4', 1, { ops: [{}] }), (e: { code?: string }) => e.code === 'export_slides_mismatch')
  assert.equal(calls.length, 1)
  assert.equal(logs.length, 1)
})
