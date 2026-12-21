// The snapshot of a chat or an artifact (ui-polish-r3 SH5, design §2 "Snapshot shape v:1"): pure and bounded, built only from what the
// sharer may share. Golden shape plus canaries: nothing the design excludes ever reaches it.
//
//   node --test server/domains/artifacts/shareSnapshot.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { acknowledgmentKeys, buildSnapshot, publicSnapshot, snapshotImageFile, SHARE_SNAPSHOT_MAX_BYTES, SnapshotTooLargeError } from './shareSnapshot.ts'

const ME = 'owner@x.test'
const OTHER = 'other@x.test'
const SECRET = 'CANARY-RESULT-ROWS'

const thread = [
  { id: '1', role: 'user', content: 'quanto vendemos?', attachments: ['planilha.xlsx'], created_at: '2026-11-30T10:00:00.000Z', sent_by: ME, blocks: null, sources: null, tool_calls: null },
  {
    id: '2',
    role: 'assistant',
    content: 'Vendemos 10. {{block:0}} {{cite:1}}',
    created_at: '2026-11-30T10:00:05.000Z',
    sent_by: ME,
    reasoning: 'CANARY-REASONING',
    blocks: [{ type: 'deck-html', deckId: '7', title: 'Vendas' }],
    sources: [{ id: 'S1', n: 1, kind: 'uc-table', title: 'main.sales.orders', fullName: 'main.sales.orders', rows: 300, explorerUrl: 'https://w/explore/CANARY-URL', toolCallId: 'c1' }],
    tool_calls: [{ id: 'c1', name: 'ask_genie_one', label: 'Genie One', args: { sql: 'SELECT CANARY-SQL' }, result: SECRET, status: 'ok', durationMs: 120 }],
    variants: [{ id: '3', content: 'CANARY-OTHER-VARIANT' }],
    media_processing: { x: 'CANARY-MEDIA' },
    intent_classify: { x: 'CANARY-INTENT' },
    prompt_tokens: 10,
    completion_tokens: 5,
    model: 'm',
  },
  {
    id: '4',
    role: 'assistant',
    content: 'resposta de outra pessoa',
    created_at: '2026-11-30T10:01:00.000Z',
    sent_by: OTHER,
    blocks: null,
    sources: null,
    tool_calls: [{ id: 'c2', name: 'genie__space', label: 'Genie', args: { q: 'OTHER-ARGS' }, result: 'OTHER-RESULT', status: 'ok', durationMs: 5 }],
  },
]
const artifacts = [
  { kind: 'deck' as const, id: '7', title: 'Vendas', body: { slides: ['<section>1</section>'], meta: { format: 'html' } } },
  { kind: 'image' as const, id: '9', title: 'img', body: { prompt: 'p', model: 'm' }, file: { volumePath: '/Volumes/a/b/c/u/x.png', contentType: 'image/png' } },
]

test('golden shape v1: only what the design lists, tool payloads null, no reasoning, no other variants, no row counts or explorer links', () => {
  const { snapshot, bytes } = buildSnapshot({ sharer: ME, messages: thread, artifacts, includeToolPayloads: false, payloadsAllowed: false })
  assert.equal(snapshot.v, 1)
  const pub = publicSnapshot(snapshot)
  assert.deepEqual(pub, {
    v: 1,
    messages: [
      { role: 'user', content: 'quanto vendemos?', blocks: null, sources: [], sentBy: ME, createdAt: '2026-11-30T10:00:00.000Z', toolCalls: [] },
      {
        role: 'assistant',
        content: 'Vendemos 10. {{block:0}} {{cite:1}}',
        blocks: [{ type: 'deck-html', deckId: '7', title: 'Vendas' }],
        sources: [{ id: 'S1', n: 1, kind: 'uc-table', title: 'main.sales.orders', fullName: 'main.sales.orders', toolCallId: 'c1' }],
        sentBy: ME,
        createdAt: '2026-11-30T10:00:05.000Z',
        toolCalls: [{ name: 'ask_genie_one', label: 'Genie One', status: 'ok', durationMs: 120, args: null, result: null }],
      },
      {
        role: 'assistant',
        content: 'resposta de outra pessoa',
        blocks: null,
        sources: [],
        sentBy: OTHER,
        createdAt: '2026-11-30T10:01:00.000Z',
        toolCalls: [{ name: 'genie__space', label: 'Genie', status: 'ok', durationMs: 5, args: null, result: null }],
      },
    ],
    artifacts: [
      { kind: 'deck', id: '7', title: 'Vendas', body: { slides: ['<section>1</section>'], meta: { format: 'html' } } },
      { kind: 'image', id: '9', title: 'img', body: { prompt: 'p', model: 'm' } },
    ],
    images: ['9'],
  })
  const text = JSON.stringify(snapshot)
  for (const canary of ['CANARY-SQL', SECRET, 'CANARY-REASONING', 'CANARY-OTHER-VARIANT', 'CANARY-MEDIA', 'CANARY-INTENT', 'CANARY-URL', 'OTHER-ARGS', 'OTHER-RESULT', 'planilha.xlsx', 'chart_candidates']) {
    assert.ok(!text.includes(canary), `${canary} must not be in the snapshot`)
  }
  assert.equal(bytes, Buffer.byteLength(JSON.stringify(snapshot)))
})

test('the public view never carries the storage path of an image; the server resolves a file only for an id inside the snapshot', () => {
  const { snapshot } = buildSnapshot({ sharer: ME, messages: thread, artifacts, includeToolPayloads: false, payloadsAllowed: false })
  assert.ok(!JSON.stringify(publicSnapshot(snapshot)).includes('/Volumes'))
  assert.deepEqual(snapshotImageFile(snapshot, '9'), { volumePath: '/Volumes/a/b/c/u/x.png', contentType: 'image/png' })
  assert.equal(snapshotImageFile(snapshot, '10'), null)
  assert.equal(snapshotImageFile(snapshot, '__proto__'), null)
  assert.equal(snapshotImageFile(null, '9'), null)
})

test('tool payloads: only the sharer’s own turns, only when she opted in AND the policy allows; others’ turns stay null even then', () => {
  const opt = { sharer: ME, messages: thread, artifacts: [], includeToolPayloads: true, payloadsAllowed: true }
  const { snapshot } = buildSnapshot(opt)
  const calls = snapshot.messages.flatMap((m) => m.toolCalls)
  assert.deepEqual(calls[0], { name: 'ask_genie_one', label: 'Genie One', status: 'ok', durationMs: 120, args: { sql: 'SELECT CANARY-SQL' }, result: SECRET })
  assert.deepEqual(calls[1], { name: 'genie__space', label: 'Genie', status: 'ok', durationMs: 5, args: null, result: null }, 'another participant’s payload is author-only')
  // the policy says never: the opt-in is ignored
  const never = buildSnapshot({ ...opt, payloadsAllowed: false }).snapshot
  assert.ok(!JSON.stringify(never).includes(SECRET))
  // a call whose payload the thread already hid
  const hidden = buildSnapshot({ ...opt, messages: [{ ...thread[1]!, tool_calls: [{ name: 't', label: 'l', status: 'ok', durationMs: 1, args: null, result: null, payloadHidden: true }] }] }).snapshot
  assert.deepEqual(hidden.messages[0]!.toolCalls, [{ name: 't', label: 'l', status: 'ok', durationMs: 1, args: null, result: null }])
})

test('bounded: a snapshot over SHARE_SNAPSHOT_MAX_BYTES is refused with a typed error', () => {
  assert.equal(SHARE_SNAPSHOT_MAX_BYTES, 25 * 1024 * 1024)
  assert.throws(
    () => buildSnapshot({ sharer: ME, messages: thread, artifacts: [{ kind: 'document', id: '1', title: 'big', body: { markdown: 'x'.repeat(2000) } }], includeToolPayloads: false, payloadsAllowed: false, maxBytes: 1000 }),
    (e: unknown) => e instanceof SnapshotTooLargeError && /1000/.test((e as Error).message)
  )
})

test('an artifact snapshot carries the artifact and no messages', () => {
  const { snapshot } = buildSnapshot({ sharer: ME, messages: [], artifacts: [artifacts[0]!], includeToolPayloads: false, payloadsAllowed: false })
  assert.deepEqual(publicSnapshot(snapshot), { v: 1, messages: [], artifacts: [{ kind: 'deck', id: '7', title: 'Vendas', body: { slides: ['<section>1</section>'], meta: { format: 'html' } } }], images: [] })
})

test('the acknowledgment keys are kind:label, and the set must match exactly', () => {
  const ds = [
    { kind: 'uc-table' as const, label: 'main.sales.orders', obo: true, count: 2 },
    { kind: 'genie-one' as const, label: 'Genie One', obo: true, count: 1 },
  ]
  assert.deepEqual(acknowledgmentKeys(ds), ['uc-table:main.sales.orders', 'genie-one:Genie One'])
  assert.deepEqual(acknowledgmentKeys([]), [])
})
