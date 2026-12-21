// versioning-v2 round 2 (architect ruling on PR #248, design-versioning.md §12 deltas e-g): a chat edit that names an existing artifact lands on it as vN+1
// or lands nowhere; when it cannot, it is REFUSED visibly (never copied). This is the pure part: the closed set of reasons, the localized notice
// (pt, en, es), the `artifact_edit_refused` event, the text the tool hands back to the model, and the dropping of the fences that name a refused artifact
// (with the {{block:N}} placeholders renumbered). No database, no gateway.
//
//   node --test server/domains/artifacts/artifactRefusal.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyEditRefusals, refusalEvent, refusalNotice, refusalNotices, refusalToolText, REFUSAL_REASONS } from './artifactRefusal.ts'
import type { RefusedEdit } from './artifactRefusal.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const busy: RefusedEdit = { kind: 'deck', id: '7', reason: 'busy', phase: 'reviewing', retryAfterMs: 4200, title: 'Q3 review' }

test('the reasons are a closed set: busy, read_only, gone, other_chat', () => {
  assert.deepEqual([...REFUSAL_REASONS].sort(), ['busy', 'gone', 'other_chat', 'read_only'])
})

test('the notice is localized (pt, en, es), names the title the caller can read, says nothing was changed and points at Regenerar only for busy', () => {
  for (const lang of ['pt', 'en', 'es']) {
    const n = refusalNotice(busy, lang)
    assert.ok(n.includes('Q3 review'), `${lang}: the readable title`)
    assert.ok(n.length > 40 && !n.includes('\n'), `${lang}: one paragraph`)
  }
  assert.notEqual(refusalNotice(busy, 'pt'), refusalNotice(busy, 'en'))
  assert.notEqual(refusalNotice(busy, 'en'), refusalNotice(busy, 'es'))
  assert.equal(refusalNotice(busy, 'xx'), refusalNotice(busy, 'pt'), 'an unknown language falls back to pt')
  assert.match(refusalNotice(busy, 'pt'), /revis[ãa]o visual/i, 'the phase is said (reviewing)')
  assert.match(refusalNotice({ ...busy, phase: 'generating' }, 'pt'), /gerando|gerado/i, 'the phase is said (generating)')
  assert.match(refusalNotice(busy, 'pt'), /Regenerar/)
  assert.match(refusalNotice(busy, 'en'), /Regenerate/)
  assert.match(refusalNotice(busy, 'es'), /Regenerar/)
  const ro = refusalNotice({ kind: 'document', id: '3', reason: 'read_only', title: 'Memo' }, 'en')
  assert.ok(ro.includes('Memo') && /not edit|cannot edit|can't edit/i.test(ro) && !/Regenerate/.test(ro))
  const oc = refusalNotice({ kind: 'spreadsheet', id: '4', reason: 'other_chat', title: 'Book' }, 'en')
  assert.ok(oc.includes('Book') && /another (chat|conversation)/i.test(oc))
  const gone = refusalNotice({ kind: 'deck', id: '9', reason: 'gone' }, 'en')
  assert.ok(/no longer exists|does not exist/i.test(gone), 'gone: no title to show')
  for (const r of REFUSAL_REASONS) assert.match(refusalNotice({ kind: 'deck', id: '1', reason: r, title: 'T' }, 'pt'), /N[ãa]o alterei/)
})

test('the title in a notice is one short line: markup, newlines and length are neutralised, never a way to inject text into the answer', () => {
  const n = refusalNotice({ ...busy, title: 'Evil\n\n## heading {{block:0}} <script>x</script> ' + 'z'.repeat(300) }, 'en')
  assert.ok(!n.includes('\n') && !n.includes('{{') && !n.includes('<script>') && n.length < 400, n)
})

test('refusalNotices: one paragraph per refused artifact, in order, deduplicated by (kind, id)', () => {
  const list: RefusedEdit[] = [busy, { ...busy }, { kind: 'document', id: '3', reason: 'gone' }]
  const out = refusalNotices(list, 'en')
  assert.equal(out.split('\n\n').length, 2)
  assert.equal(refusalNotices([], 'en'), '')
})

test('the event carries ids and reason only: phase and retryAfterMs for busy alone, never a title, a claim or content', () => {
  assert.deepEqual(refusalEvent(busy), { type: 'artifact_edit_refused', artifactKind: 'deck', artifactId: '7', reason: 'busy', phase: 'reviewing', retryAfterMs: 4200 })
  for (const r of ['read_only', 'gone', 'other_chat'] as const) {
    assert.deepEqual(refusalEvent({ kind: 'document', id: '3', reason: r, title: 'Secret title', phase: 'generating', retryAfterMs: 9 }), { type: 'artifact_edit_refused', artifactKind: 'document', artifactId: '3', reason: r })
  }
  assert.ok(!JSON.stringify(refusalEvent(busy)).includes('Q3 review'))
})

test('the tool text tells the model what happened and what not to do (instructions to the model, in English)', () => {
  const t = refusalToolText(busy)
  assert.match(t, /^deck 7 was not changed: /)
  assert.match(t, /being edited/i)
  assert.match(t, /reviewing/)
  assert.match(t, /Do not write this deck in your answer and do not create a new one unless the user asks for a copy\.$/)
  assert.match(refusalToolText({ kind: 'document', id: '3', reason: 'read_only' }), /can read it but not edit it/i)
  assert.match(refusalToolText({ kind: 'document', id: '3', reason: 'gone' }), /not found/i)
  assert.match(refusalToolText({ kind: 'spreadsheet', id: '4', reason: 'other_chat' }), /another chat/i)
  assert.ok(!refusalToolText({ ...busy, title: 'Q3 review' }).includes('Q3 review'), 'no title in the model-facing text')
})

// ---- applyEditRefusals: the fences of a turn after the answer is parsed ------------------------------------------------------------------------------

const ph = (n: number) => `\n\n{{block:${n}}}\n\n`
const doc = (extra: Record<string, unknown> = {}) => ({ type: 'document', title: 'D', markdown: '# d', ...extra })
const deck = (extra: Record<string, unknown> = {}) => ({ type: 'deck-html', title: 'K', slides: ['<section>a</section>'], ...extra })

function fakeLeases(over: Record<string, Loose> = {}) {
  const refused: RefusedEdit[] = []
  const calls: unknown[][] = []
  const leases = {
    acquire: async (...a: unknown[]) => (calls.push(a), over.acquire ? over.acquire(...a) : { lease: { claim: 'c' } }),
    classify: async (kind: Loose, id: string) => over.classify?.(kind, id) ?? ({ kind, id, reason: 'gone' } as RefusedEdit),
    refuse: (r: RefusedEdit) => {
      if (!refused.some((x) => x.kind === r.kind && x.id === r.id)) refused.push(r)
    },
    isRefused: (kind: string, id: string) => refused.some((x) => x.kind === kind && x.id === id),
    refusedOfKind: (kind: string) => refused.filter((x) => x.kind === kind),
  }
  return { leases, refused, calls }
}

test('a fence naming a refused artifact is DROPPED (never converted into a new one), and the placeholders after it are renumbered', async () => {
  const { leases } = fakeLeases()
  leases.refuse({ kind: 'document', id: '3', reason: 'busy', phase: 'generating', retryAfterMs: 5 })
  const content = `intro${ph(0)}middle${ph(1)}outro${ph(2)}end`
  const blocks = [{ type: 'chart', spec: {} }, doc({ of: { kind: 'document', id: '3' } }), doc({ title: 'Other', of: { kind: 'document', id: '5' } })]
  const out = await applyEditRefusals(content, blocks, leases)
  assert.deepEqual(out.blocks.map((b: Loose) => b.title ?? b.type), ['chart', 'Other'])
  assert.equal(out.content, `intro${ph(0)}middle\n\noutro${ph(1)}end`)
  assert.ok(out.blocks.every((b: Loose) => b.type !== 'document' || b.of?.id === '5'), 'the kept edit keeps its `of` for the commit')
})

for (const [reason, acquire, classify] of [
  ['busy', async () => ({ busy: true, phase: 'reviewing', retryAfterMs: 3000 }), undefined],
  ['read_only', async () => null, async (kind: string, id: string) => ({ kind, id, reason: 'read_only', title: 'T' })],
  ['gone', async () => null, async (kind: string, id: string) => ({ kind, id, reason: 'gone' })],
  ['other_chat', async () => null, async (kind: string, id: string) => ({ kind, id, reason: 'other_chat', title: 'T' })],
] as const) {
  test(`fence with \`of\`, reason ${reason}: the lease is asked for, the refusal recorded with its reason, the block dropped, nothing else touched`, async () => {
    const { leases, refused, calls } = fakeLeases({ acquire, classify })
    const out = await applyEditRefusals(`a${ph(0)}b`, [deck({ of: { kind: 'deck', id: '8' } })], leases)
    assert.deepEqual(calls, [['deck', '8']])
    assert.equal(out.blocks.length, 0)
    assert.equal(out.content, 'a\n\nb')
    assert.equal(refused.length, 1)
    assert.equal(refused[0]!.reason, reason)
    assert.equal(refused[0]!.id, '8')
    if (reason === 'busy') assert.deepEqual([refused[0]!.phase, refused[0]!.retryAfterMs], ['reviewing', 3000])
  })

  test(`fence bound by a refused tool call (no \`of\`), reason ${reason}: a fence of the same kind, in a turn whose update_* of that kind was refused, is dropped`, async () => {
    const { leases, refused, calls } = fakeLeases()
    leases.refuse({ kind: 'deck', id: '8', reason: reason as Loose })
    const before = refused.length
    const out = await applyEditRefusals(`a${ph(0)}b${ph(1)}c`, [deck(), doc()], leases)
    assert.equal(calls.length, 0, 'no lease is taken for a bound fence')
    assert.deepEqual(out.blocks.map((b: Loose) => b.type), ['document'], 'only the deck fence is bound; another kind is untouched')
    assert.equal(out.content, `a\n\nb${ph(0)}c`)
    assert.equal(refused.length, before, 'it adds no second notice: the refused tool call already has one')
  })
}

test('two refused artifacts of the same kind: a fence of that kind without `of` is dropped too (a generic drop, no guess which one)', async () => {
  const { leases } = fakeLeases()
  leases.refuse({ kind: 'deck', id: '8', reason: 'gone' })
  leases.refuse({ kind: 'deck', id: '9', reason: 'busy', phase: 'generating', retryAfterMs: 5 })
  const out = await applyEditRefusals(`a${ph(0)}b`, [deck()], leases)
  assert.equal(out.blocks.length, 0)
})

test('a tool-staged create (`staged`) and a fence of a kind nobody refused are never touched; `of` of another kind than the block is not an edit', async () => {
  const { leases } = fakeLeases()
  leases.refuse({ kind: 'deck', id: '8', reason: 'busy', phase: 'generating', retryAfterMs: 5 })
  const out = await applyEditRefusals(`a${ph(0)}b${ph(1)}c${ph(2)}`, [deck({ staged: true }), doc(), { type: 'chart', spec: {} }], leases)
  assert.equal(out.blocks.length, 3)
  assert.equal(out.content, `a${ph(0)}b${ph(1)}c${ph(2)}`)
})

test('no leases registry (a headless run): blocks without a refusal pass through, a block naming an artifact is dropped, never invented as new', async () => {
  const out = await applyEditRefusals(`a${ph(0)}b${ph(1)}`, [doc(), doc({ of: { kind: 'document', id: '3' } })], null)
  assert.equal(out.blocks.length, 1)
  assert.equal(out.blocks[0]!.of, undefined)
})
