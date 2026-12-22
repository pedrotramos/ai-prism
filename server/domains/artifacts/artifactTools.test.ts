import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { artifactToolDefs, invokeArtifactTool, knownArtifacts, ARTIFACT_TOOL_KIND } from './artifactTools.ts'
import { createArtifactStage, applyStagedArtifacts } from './artifactPersist.ts'
import { extractPrismBlocks } from '../chat/blocks.ts'
import { buildToolDefs } from '../chat/tools.ts'

// The artifact tools (server/domains/artifacts/artifactTools.js, W2-12): create_/update_ deck,
// spreadsheet and document through function-calling, over the Prism engines. A
// tool never writes a row: it STAGES the artifact (server/domains/artifacts/artifactPersist.js)
// and the answer commit persists it. The engine and the owner-scoped reads are
// injected here, so these run without a gateway or a database.
//   node --test server/domains/artifacts/artifactTools.test.js

type Deps = NonNullable<Parameters<typeof invokeArtifactTool>[4]>
type Ctx = NonNullable<Parameters<typeof invokeArtifactTool>[3]>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any // the fakes record and replay whatever the engine hands them, and the assertions read arbitrary fields of it

const OUTLINE = {
  title: 'Q3 review',
  slides: [
    { kind: 'cover', headline: 'Q3 review' },
    { kind: 'content', headline: 'Revenue grew', content: 'Up 12%.' },
  ],
}

function fakeDeps(over: Record<string, unknown> = {}) {
  const calls = { generate: [] as Loose[], template: 0, getDeck: [] as unknown[], getSpreadsheet: [] as unknown[], getDocument: [] as unknown[] }
  const deps = {
    getSelectedDeckTemplate: async () => {
      calls.template++
      return { id: 't1' }
    },
    generateDeckFromOutline: async (token: unknown, model: unknown, outline: Loose, opts: Loose) => {
      calls.generate.push({ token, model, outline, opts })
      opts.onTitle?.(outline.title, outline.slides.length)
      const slides = outline.slides.map((s: Loose, i: number) => `<section class="slide"><h2>${s.headline || i}</h2></section>`)
      slides.forEach((h: string, i: number) => opts.onSlide?.(h, i))
      return { slides, usage: { prompt_tokens: 10, completion_tokens: 20 }, ok: slides.length, cancelled: false }
    },
    getDeck: async (email: unknown, token: unknown, id: unknown) => {
      calls.getDeck.push(id)
      return null
    },
    getSpreadsheet: async (email: unknown, token: unknown, id: unknown) => {
      calls.getSpreadsheet.push(id)
      return null
    },
    getDocument: async (email: unknown, token: unknown, id: unknown) => {
      calls.getDocument.push(id)
      return null
    },
    ...over,
  } as unknown as Deps // partial doubles of the db and engine seams
  return { deps, calls }
}

function ctxFor(extra: Record<string, unknown> = {}) {
  const events: Loose[] = []
  return {
    ctx: { email: 'a@test.invalid', sessionId: '1', model: 'm1', toolCallId: 'c1', send: (e: unknown) => events.push(e), artifacts: createArtifactStage(), ...extra } as unknown as Ctx & { artifacts: NonNullable<Ctx['artifacts']>; sessionId: string; signal?: AbortSignal },
    events,
  }
}

const KNOWN = { deck: [{ id: '1', title: 'D' }], spreadsheet: [{ id: '2', title: 'S' }], document: [{ id: '3', title: 'T' }] }
const resolverFor = (name: string) => artifactToolDefs({ deck: true, spreadsheet: true, document: true, known: KNOWN }).find((d) => d.def.function.name === name)!.resolver

const staged = (ctx: Ctx) => extractPrismBlocks(applyStagedArtifacts(`{{toolcall:${ctx.toolCallId}}}`, ctx.artifacts)).blocks as Loose[]

// ---------------------------------------------------------------- definitions

test('tool defs are gated per artifact capability of the turn; update_X only when the chat has an X', () => {
  const names = (caps: Parameters<typeof artifactToolDefs>[0]) => artifactToolDefs(caps).map((d) => d.def.function.name).sort()
  assert.deepEqual(names({}), [])
  assert.deepEqual(names({ known: KNOWN }), [], 'no capability, no tool even with known artifacts')
  assert.deepEqual(names({ deck: true }), ['create_deck'])
  assert.deepEqual(names({ deck: true, known: KNOWN }), ['create_deck', 'update_deck'])
  assert.deepEqual(names({ spreadsheet: true, known: KNOWN }), ['create_spreadsheet', 'update_spreadsheet'])
  assert.deepEqual(names({ document: true, known: { document: KNOWN.document } }), ['create_document', 'update_document'])
  for (const d of artifactToolDefs({ deck: true, spreadsheet: true, document: true, known: KNOWN })) {
    assert.equal(d.def.type, 'function')
    assert.equal(d.def.function.parameters.type, 'object')
    assert.ok(d.def.function.description.length > 40)
    assert.equal(d.resolver.kind, ARTIFACT_TOOL_KIND)
  }
})

test('the update tools list the chat\'s own artifacts (ids are stripped from the replayed history)', () => {
  const update = artifactToolDefs({ document: true, known: { document: [{ id: '44', title: 'Memo "Q3"' }] } }).find((d) => d.def.function.name === 'update_document')
  assert.match(update!.def.function.description, /document id 44: "Memo \\"Q3\\""/)
})

test('knownArtifacts reads the stored block ids from the history, newest first, deduped and bounded', () => {
  const history = [
    { role: 'assistant', blocks: [{ type: 'deck-html', deckId: '1', title: 'Old deck' }, { type: 'chart' }] },
    { role: 'user', content: 'x' },
    { role: 'assistant', blocks: [{ type: 'document', documentId: 7, title: 'Memo\n two' }, { type: 'deck-html', deckId: '2', title: 'New deck' }] },
    { role: 'assistant', blocks: [{ type: 'deck-html', deckId: '2', title: 'New deck' }, { type: 'spreadsheet', title: 'no id yet' }] },
    { role: 'assistant', blocks: null },
  ]
  const k = knownArtifacts(history)
  assert.deepEqual(k.deck, [{ id: '2', title: 'New deck' }, { id: '1', title: 'Old deck' }])
  assert.deepEqual(k.document, [{ id: '7', title: 'Memo two' }])
  assert.deepEqual(k.spreadsheet, [])
  const many = Array.from({ length: 20 }, (_, i) => ({ blocks: [{ type: 'document', documentId: i, title: `d${i}` }] }))
  assert.equal(knownArtifacts(many).document.length, 8)
  assert.deepEqual(knownArtifacts(undefined), { deck: [], spreadsheet: [], document: [], chart: [] })
})

test('buildToolDefs registers the artifact tools AFTER the other tools, only when asked', async () => {
  const none = await buildToolDefs([], 't', 'a@test.invalid', { includePython: true })
  assert.ok(!none.tools.some((t) => /^(create|update)_/.test(t.function.name)))
  const built = await buildToolDefs([], 't', 'a@test.invalid', { includePython: true, artifacts: { deck: true, document: true, known: KNOWN } } as Loose)
  const names = built.tools.map((t) => t.function.name)
  assert.equal(names[0], 'execute_python', 'existing tools keep their position')
  assert.deepEqual(names.slice(1).sort(), ['create_deck', 'create_document', 'update_deck', 'update_document'])
  assert.equal(built.resolvers.get('create_deck')?.kind, ARTIFACT_TOOL_KIND)
  assert.equal(built.resolvers.get('create_deck')?.toolName, 'create_deck')
})

// ---------------------------------------------------------------- create_*

test('create_deck: generates through the engine with the turn signal, streams, stages one deck-html, writes nothing', async () => {
  const { deps, calls } = fakeDeps()
  const { ctx, events } = ctxFor({ signal: new AbortController().signal })
  const r = await invokeArtifactTool('tok', resolverFor('create_deck'), OUTLINE, ctx, deps)
  assert.equal(calls.generate.length, 1)
  const g = calls.generate[0]
  assert.equal(g.model, 'm1', 'the turn model materializes the slides')
  assert.equal(g.opts.signal, ctx.signal, 'the abort signal reaches the slide queue')
  assert.equal(g.opts.usageKind, 'artifact', 'the slide calls land in the ledger as kind artifact')
  assert.deepEqual(g.opts.template, { id: 't1' })
  assert.deepEqual(
    events.map((e) => e.type),
    ['deck_stream_start', 'deck_slide', 'deck_slide']
  )
  assert.equal(events[0].total, 2, 'the Studio can show "slide N of M"')
  const blocks = staged(ctx)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'deck-html')
  assert.equal(blocks[0].slides.length, 2)
  assert.equal(blocks[0].deckId, undefined, 'no row yet: the commit stamps the id')
  assert.match(r.resultText, /Q3 review/)
  assert.match(r.resultText, /2 slides/)
  assert.ok(r.resultText.length < 600, 'the model gets a summary, not the slide HTML')
  assert.ok(!r.resultText.includes('<section'), 'no HTML replayed to the model')
  assert.deepEqual(r.usage, { prompt_tokens: 10, completion_tokens: 20 })
})

test('create_deck twice with the same arguments in one turn generates and stages once', async () => {
  const { deps, calls } = fakeDeps()
  const { ctx } = ctxFor()
  await invokeArtifactTool('tok', resolverFor('create_deck'), OUTLINE, ctx, deps)
  const again = await invokeArtifactTool('tok', resolverFor('create_deck'), OUTLINE, { ...ctx, toolCallId: 'c2' }, deps)
  assert.equal(calls.generate.length, 1)
  assert.equal(ctx.artifacts.size, 1)
  assert.match(again.resultText, /already/i)
})

test('create_deck: an aborted signal rejects with the abort reason and stages nothing', async () => {
  const ac = new AbortController()
  const { deps } = fakeDeps({
    generateDeckFromOutline: async (token: unknown, model: unknown, outline: Loose, opts: Loose) => {
      ac.abort()
      return { slides: [], usage: null, ok: 0, cancelled: true, signal: opts.signal }
    },
  })
  const { ctx } = ctxFor({ signal: ac.signal })
  await assert.rejects(invokeArtifactTool('tok', resolverFor('create_deck'), OUTLINE, ctx, deps), (e: Loose) => e?.name === 'AbortError')
  assert.equal(ctx.artifacts.size, 0)
})

test('create_deck: an invalid outline is a tool error (thrown), nothing staged', async () => {
  const { deps, calls } = fakeDeps()
  const { ctx } = ctxFor()
  await assert.rejects(invokeArtifactTool('tok', resolverFor('create_deck'), { title: 'x', slides: [] }, ctx, deps), /slides/i)
  assert.equal(calls.generate.length, 0)
  assert.equal(ctx.artifacts.size, 0)
})

test('create_spreadsheet: sanitized spec staged; the workbook model must materialize', async () => {
  const { deps } = fakeDeps()
  const { ctx } = ctxFor()
  const args = { title: 'Sales', sheets: [{ name: 'Data', blocks: [{ kind: 'table', columns: [{ header: 'Item' }, { header: 'Qty', format: 'integer' }], rows: [['a', 1]] }] }] }
  const r = await invokeArtifactTool('tok', resolverFor('create_spreadsheet'), args, ctx, deps)
  const blocks = staged(ctx)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'spreadsheet')
  assert.equal(blocks[0].sheets[0].name, 'Data')
  assert.match(r.resultText, /Sales/)
  await assert.rejects(invokeArtifactTool('tok', resolverFor('create_spreadsheet'), { title: 'x', sheets: [] }, ctx, deps), /sheet/i)
})

test('create_document: sanitized markdown staged (unsafe HTML neutralized)', async () => {
  const { deps } = fakeDeps()
  const { ctx } = ctxFor()
  await invokeArtifactTool('tok', resolverFor('create_document'), { title: 'Memo', markdown: '# Memo\n\n<script>x</script>Hi' }, ctx, deps)
  const [b] = staged(ctx)
  assert.equal(b.type, 'document')
  assert.equal(b.title, 'Memo')
  assert.ok(!b.markdown.includes('<script'), b.markdown)
  await assert.rejects(invokeArtifactTool('tok', resolverFor('create_document'), { title: 'Empty', markdown: '  ' }, ctx, deps), /markdown/i)
})

test('a tool called outside a turn (no stage) refuses instead of writing anything', async () => {
  const { deps } = fakeDeps()
  await assert.rejects(invokeArtifactTool('tok', resolverFor('create_document'), { markdown: '# a' }, { email: 'a@test.invalid' }, deps), /turn/i)
})

// ---------------------------------------------------------------- update_*

test('update_* on an artifact the caller does not own (or that does not exist) is a not-found refusal', async () => {
  const { deps, calls } = fakeDeps()
  const { ctx } = ctxFor()
  await assert.rejects(invokeArtifactTool('tok', resolverFor('update_deck'), { deck_id: '42', title: 'x' }, ctx, deps), /not found/i)
  await assert.rejects(invokeArtifactTool('tok', resolverFor('update_spreadsheet'), { spreadsheet_id: '43', sheets: [] }, ctx, deps), /not found/i)
  await assert.rejects(invokeArtifactTool('tok', resolverFor('update_document'), { document_id: '44', markdown: '# x' }, ctx, deps), /not found/i)
  // read through the owner-scoped getters with the caller's identity
  assert.deepEqual([calls.getDeck, calls.getSpreadsheet, calls.getDocument], [['42'], ['43'], ['44']])
  // a non-numeric id never reaches the database
  await assert.rejects(invokeArtifactTool('tok', resolverFor('update_document'), { document_id: '1; drop', markdown: '# x' }, ctx, deps), /not found/i)
  assert.deepEqual(calls.getDocument, ['44'])
  assert.equal(ctx.artifacts.size, 0)
})

test('update_deck: rebuilds only the listed slides, copies the rest, stages a new deck (the source row is untouched)', async () => {
  const source = { id: '9', sessionId: '1', title: 'Old', slides: ['<section>A</section>', '<section>B</section>', '<section>C</section>'], format: 'html', audience: 'Board' }
  const { deps, calls } = fakeDeps({ getDeck: async () => source })
  const { ctx, events } = ctxFor()
  await invokeArtifactTool('tok', resolverFor('update_deck'), { deck_id: '9', title: 'New', slides: [{ index: 1, headline: 'B2' }, { index: 7, headline: 'D' }] }, ctx, deps)
  assert.equal(calls.generate.length, 1)
  assert.deepEqual(calls.generate[0].outline.slides.map((s: Loose) => s.headline), ['B2', 'D'], 'only the changed briefs are generated')
  const [b] = staged(ctx)
  assert.equal(b.type, 'deck-html')
  assert.equal(b.title, 'New')
  assert.equal(b.audience, 'Board')
  assert.deepEqual(b.slides.map((s: Loose) => s.replace(/<[^>]+>/g, '')), ['A', 'B2', 'C', 'D'])
  assert.deepEqual(source.slides, ['<section>A</section>', '<section>B</section>', '<section>C</section>'], 'source not mutated')
  assert.deepEqual(b.of, { kind: 'deck', id: '9' }, 'versioning-v2: the staged revision names the artifact it revises (the commit writes vN+1 on that id)')
  // live build: the whole deck streams, indexes in final order
  const slideEvents = events.filter((e) => e.type === 'deck_slide')
  assert.deepEqual([...new Set(slideEvents.map((e) => e.index))].sort(), [0, 1, 2, 3])
  assert.equal(events[0].type, 'deck_stream_start')
  assert.equal(events[0].total, 4, 'total = the revised deck length (kept + rewritten + appended)')
})

test('update_deck: live-build deltas stream under the final index of each rewritten or appended slide', async () => {
  const source = { id: '9', sessionId: '1', title: 'Old', slides: ['<section>A</section>', '<section>B</section>', '<section>C</section>'], format: 'html' }
  const generated: Loose = {
    generateDeckFromOutline: async (_t: unknown, _m: unknown, outline: Loose, opts: Loose) => {
      opts.onTitle?.(outline.title, outline.slides.length)
      const slides = outline.slides.map((s: Loose) => `<section class="slide"><h2>${s.headline}</h2></section>`)
      slides.forEach((h: string, j: number) => {
        opts.onSlideDelta?.(j, '<section class="slide">')
        opts.onSlideDelta?.(j, `<h2>${outline.slides[j].headline}</h2>`)
        opts.onSlide?.(h, j)
      })
      return { slides, usage: null, ok: slides.length, cancelled: false }
    },
  }
  const { deps } = fakeDeps({ getDeck: async () => source, ...generated })
  const { ctx, events } = ctxFor()
  await invokeArtifactTool('tok', resolverFor('update_deck'), { deck_id: '9', title: 'New', slides: [{ index: 1, headline: 'B2' }, { index: 7, headline: 'D' }] }, ctx, deps)
  const deltas = events.filter((e) => e.type === 'deck_slide_delta')
  assert.deepEqual([...new Set(deltas.map((e) => e.index))].sort(), [1, 3], 'rewritten slide 1 and the appended slide (final index 3)')
  assert.ok(deltas.every((e) => e.attempt === 0 && typeof e.chunk === 'string'))
  for (const i of [1, 3]) {
    const first = events.findIndex((e) => e.type === 'deck_slide_delta' && e.index === i)
    const done = events.findIndex((e) => e.type === 'deck_slide' && e.index === i)
    assert.ok(first >= 0 && first < done, `slide ${i}: deltas before its finished slide`)
  }
})

test('update_spreadsheet: replaces sheets by name and appends new ones', async () => {
  const table = (v: unknown) => ({ kind: 'table', columns: [{ header: 'V' }], rows: [[v]] })
  const source = { id: '5', sessionId: '1', title: 'Book', sheets: [{ name: 'A', blocks: [table('a')] }, { name: 'B', blocks: [table('b')] }] }
  const { deps } = fakeDeps({ getSpreadsheet: async () => source })
  const { ctx } = ctxFor()
  await invokeArtifactTool('tok', resolverFor('update_spreadsheet'), { spreadsheet_id: '5', sheets: [{ name: 'b', blocks: [table('b2')] }, { name: 'C', blocks: [table('c')] }] }, ctx, deps)
  const [b] = staged(ctx)
  assert.equal(b.title, 'Book')
  assert.deepEqual(b.sheets.map((s: Loose) => `${s.name}:${s.blocks[0].rows[0][0]}`), ['A:a', 'b:b2', 'C:c'])
  assert.deepEqual(b.of, { kind: 'spreadsheet', id: '5' })
})

test('update_document: replaces the markdown, keeps the title unless given', async () => {
  const { deps } = fakeDeps({ getDocument: async () => ({ id: '3', sessionId: '1', title: 'Memo', markdown: '# Memo\n\nold' }) })
  const { ctx } = ctxFor()
  await invokeArtifactTool('tok', resolverFor('update_document'), { document_id: '3', markdown: '# Memo\n\nnew' }, ctx, deps)
  const [b] = staged(ctx)
  assert.equal(b.title, 'Memo')
  assert.match(b.markdown, /new/)
  assert.deepEqual(b.of, { kind: 'document', id: '3' })
})

// ---------------------------------------------------------------- versioning-v2: the lease and `of`

const leaseOf = (kind: string, id: string) => ({ email: 'a@test.invalid', token: 'tok', kind, id, claim: 'c-' + id, revision: 1 })
function fakeLeases(result: Loose) {
  const calls: unknown[][] = []
  const noop = { get: () => null, releaseAll: async () => {}, announce: () => {}, refuse: () => {}, release: async () => {}, isRefused: () => false, classify: async (kind: string, id: string) => ({ kind, id, reason: 'gone' }) }
  return { calls, leases: { ...noop, acquire: async (...a: unknown[]) => (calls.push(a), typeof result === 'function' ? result(...a) : result) } }
}

test('versioning-v2: update_* takes the turn\'s lease BEFORE reading the source or spending on generation; a busy artifact is a tool error with no spend', async () => {
  const order: string[] = []
  const { deps, calls } = fakeDeps({
    getDeck: async () => (order.push('read'), { id: '9', sessionId: '1', title: 'Old', slides: ['<section>A</section>'], format: 'html' }),
  })
  const l = fakeLeases(async () => (order.push('acquire'), { lease: leaseOf('deck', '9') }))
  const { ctx } = ctxFor({ leases: l.leases })
  await invokeArtifactTool('tok', resolverFor('update_deck'), { deck_id: '9', slides: [{ index: 0, headline: 'A2' }] }, ctx, deps)
  assert.deepEqual(order, ['acquire', 'read'], 'lease first: nobody can write between the read and the commit')
  assert.deepEqual(l.calls, [['deck', '9']])
  assert.equal(calls.generate.length, 1)

  const busy = fakeLeases({ busy: true, phase: 'reviewing', retryAfterMs: 4000 })
  const b = fakeDeps({ getDeck: async () => ({ id: '9', sessionId: '1', title: 'Old', slides: ['<section>A</section>'], format: 'html' }) })
  const { ctx: ctx2 } = ctxFor({ leases: busy.leases })
  await assert.rejects(invokeArtifactTool('tok', resolverFor('update_deck'), { deck_id: '9', slides: [{ index: 0, headline: 'A2' }] }, ctx2, b.deps), /being edited|busy/i)
  assert.equal(b.calls.generate.length, 0, 'busy before any spend')
  assert.equal(ctx2.artifacts.size, 0)
  for (const [name, args, over] of [
    ['update_spreadsheet', { spreadsheet_id: '5', title: 'x' }, { getSpreadsheet: async () => ({ id: '5', sessionId: '1', title: 'B', sheets: [{ name: 'A', blocks: [] }] }) }],
    ['update_document', { document_id: '3', markdown: '# n' }, { getDocument: async () => ({ id: '3', sessionId: '1', title: 'M', markdown: '# o' }) }],
  ] as const) {
    const d = fakeDeps(over)
    await assert.rejects(invokeArtifactTool('tok', resolverFor(name), args, ctxFor({ leases: busy.leases }).ctx, d.deps), /being edited|busy/i, name)
  }
})

// ---- round 2 (ruling on PR #248, R1): an update_* that cannot land is REFUSED before any spend, never staged for a copy ----------------------------

type RefusedLike = { kind: string; id: string; reason: string; phase?: string; retryAfterMs?: number; title?: string }
function refusingLeases(acquire: unknown, classify?: (kind: string, id: string) => RefusedLike) {
  const refused: RefusedLike[] = []
  const released: string[][] = []
  const leases = {
    acquire: async () => acquire,
    classify: async (kind: string, id: string) => (classify ? classify(kind, id) : ({ kind, id, reason: 'gone' } as RefusedLike)),
    refuse: (r: RefusedLike) => void refused.push(r),
    release: async (kind: string, id: string) => void released.push([kind, id]),
    isRefused: () => false,
    get: () => null,
    announce: () => {},
    releaseAll: async () => {},
  }
  return { leases, refused, released }
}
const UPDATES = [
  ['deck', 'update_deck', { deck_id: '9', slides: [{ index: 0, headline: 'A2' }] }, 'getDeck', { id: '9', sessionId: '1', title: 'Old', slides: ['<section>A</section>'], format: 'html' }],
  ['spreadsheet', 'update_spreadsheet', { spreadsheet_id: '5', title: 'New' }, 'getSpreadsheet', { id: '5', sessionId: '1', title: 'B', sheets: [{ name: 'A', blocks: [{ kind: 'table', columns: [{ header: 'V' }], rows: [['a']] }] }] }],
  ['document', 'update_document', { document_id: '3', markdown: '# n' }, 'getDocument', { id: '3', sessionId: '1', title: 'M', markdown: '# o' }],
] as const

for (const [kind, tool, args, getter, source] of UPDATES) {
  const id = String(Object.values(args)[0])
  for (const [reason, acquire, classify, sentence] of [
    ['busy', { busy: true, phase: 'reviewing', retryAfterMs: 4000 }, undefined, /being edited.*reviewing/i],
    ['read_only', null, (k: string, i: string) => ({ kind: k, id: i, reason: 'read_only', title: 'T' }), /can read it but not edit it/i],
    ['gone', null, (k: string, i: string) => ({ kind: k, id: i, reason: 'gone' }), /not found/i],
    ['other_chat', null, (k: string, i: string) => ({ kind: k, id: i, reason: 'other_chat', title: 'T' }), /another chat/i],
  ] as const) {
    test(`round 2 R1: ${tool} on a ${reason} ${kind} is refused BEFORE any read or spend: a tool error that says what happened, the refusal recorded with its reason, nothing staged`, async () => {
      const l = refusingLeases(acquire, classify as never)
      const d = fakeDeps({ [getter]: async () => source })
      const { ctx } = ctxFor({ leases: l.leases })
      await assert.rejects(invokeArtifactTool('tok', resolverFor(tool), args, ctx, d.deps), (e: Loose) => {
        assert.match(e.message, new RegExp(`^${kind} ${id} was not changed: `))
        assert.match(e.message, sentence)
        assert.match(e.message, new RegExp(`Do not write this ${kind} in your answer and do not create a new one unless the user asks for a copy\\.$`))
        return true
      })
      assert.equal(l.refused.length, 1)
      assert.deepEqual([l.refused[0]!.kind, l.refused[0]!.id, l.refused[0]!.reason], [kind, id, reason])
      if (reason === 'busy') assert.deepEqual([l.refused[0]!.phase, l.refused[0]!.retryAfterMs], ['reviewing', 4000])
      assert.equal(d.calls.generate.length, 0, 'no generation spend')
      assert.equal(ctx.artifacts.size, 0, 'nothing staged: there is no block to copy')
    })
  }

  test(`round 2 R1: ${tool} on a ${kind} of ANOTHER chat (the lease was granted, the source says so): the lease is given back at once, the refusal is other_chat, nothing is generated`, async () => {
    const l = refusingLeases({ lease: leaseOf(kind, id) })
    const d = fakeDeps({ [getter]: async () => ({ ...source, sessionId: '77' }) })
    const { ctx } = ctxFor({ leases: l.leases })
    await assert.rejects(invokeArtifactTool('tok', resolverFor(tool), args, ctx, d.deps), /another chat/i)
    assert.deepEqual(l.released, [[kind, id]], 'an artifact this chat cannot edit is not held for the turn')
    assert.deepEqual([l.refused[0]!.reason, l.refused[0]!.title], ['other_chat', source.title])
    assert.equal(d.calls.generate.length, 0)
    assert.equal(ctx.artifacts.size, 0)
  })

  test(`round 2 R1: ${tool} on a ${kind} the caller can only reach without a chat (sessionId null: an artifact-only recipient) is other_chat too`, async () => {
    const l = refusingLeases({ lease: leaseOf(kind, id) })
    const d = fakeDeps({ [getter]: async () => ({ ...source, sessionId: null }) })
    await assert.rejects(invokeArtifactTool('tok', resolverFor(tool), args, ctxFor({ leases: l.leases }).ctx, d.deps), /another chat/i)
    assert.equal(l.refused[0]!.reason, 'other_chat')
  })
}

test('round 2 R1: create_* takes no lease and is never refused', async () => {
  const l = refusingLeases(null)
  await invokeArtifactTool('tok', resolverFor('create_document'), { title: 'Fresh', markdown: '# f' }, ctxFor({ leases: l.leases }).ctx, fakeDeps().deps)
  assert.deepEqual(l.refused, [])
})

test('round 3: a block a tool staged is recognised by the stage\'s record of the injected fence (never by a key in its JSON); an update names `of`, a create does not', async () => {
  const { deps } = fakeDeps({ getDocument: async () => ({ id: '3', sessionId: '1', title: 'Memo', markdown: '# Memo' }) })
  const a = ctxFor({ leases: refusingLeases({ lease: leaseOf('document', '3') }).leases })
  await invokeArtifactTool('tok', resolverFor('update_document'), { document_id: '3', markdown: '# new' }, a.ctx, deps)
  const b = ctxFor()
  await invokeArtifactTool('tok', resolverFor('create_document'), { title: 'Fresh', markdown: '# f' }, b.ctx, fakeDeps().deps)
  const parse = (ctx: Ctx & { artifacts: NonNullable<Ctx['artifacts']> }) => {
    const answer = applyStagedArtifacts(`{{toolcall:${ctx.toolCallId}}}`, ctx.artifacts)
    assert.ok(!/staged/i.test(answer), 'no marker in the fence text')
    return extractPrismBlocks(answer, [], undefined, [], {}, ctx.artifacts.stagedFences()).blocks as Loose[]
  }
  assert.equal(parse(a.ctx)[0].staged, true)
  assert.equal(parse(b.ctx)[0].staged, true)
  assert.deepEqual(parse(a.ctx)[0].of, { kind: 'document', id: '3' })
  assert.equal(parse(b.ctx)[0].of, undefined)
  // and without the record (a model-written copy of the same text) the same block is NOT staged
  assert.equal((staged(a.ctx)[0] as Loose).staged, undefined)
})

test('versioning-v2: a text fence naming `of` (a canonical id of the block\'s own kind) keeps it; anything else is dropped', () => {
  const fence = (b: object) => '```prism-block\n' + JSON.stringify(b) + '\n```'
  const doc = { type: 'document', title: 'T', markdown: '# t' }
  const of = (b: object) => (extractPrismBlocks(fence(b)).blocks[0] as Loose)?.of
  assert.deepEqual(of({ ...doc, of: '44' }), { kind: 'document', id: '44' })
  assert.deepEqual(of({ ...doc, of: 44 }), { kind: 'document', id: '44' })
  assert.deepEqual(of({ ...doc, of: ' 007 ' }), { kind: 'document', id: '7' }, 'the canonical id, as the tools read it')
  for (const bad of ['1; drop table', '', -1, 1.5, { id: 4 }, ['4'], null, '9'.repeat(30)]) assert.equal(of({ ...doc, of: bad }), undefined, JSON.stringify(bad))
  assert.equal(extractPrismBlocks(fence({ ...doc })).blocks[0]!.of, undefined, 'no `of`, no update: a fence without it is a new artifact')
  assert.deepEqual(of({ type: 'deck-html', title: 'D', slides: ['<section>a</section>'], of: '9' }), { kind: 'deck', id: '9' })
  assert.deepEqual(of({ type: 'spreadsheet', title: 'S', sheets: [{ name: 'A', blocks: [{ kind: 'note', text: 'x' }] }], of: '5' }), { kind: 'spreadsheet', id: '5' })
  assert.equal(of({ type: 'chart', spec: { kind: 'bar' }, of: '9' } as object), undefined, 'only the three versioned kinds')
})

test('review fix: a create_deck past the per-turn limit is refused before any slide is generated', async () => {
  const { deps, calls } = fakeDeps()
  const { ctx } = ctxFor()
  for (let i = 0; i < 6; i++) ctx.artifacts.stage(`x${i}`, { type: 'document', title: `D${i}`, markdown: '# d' }, `k${i}`)
  await assert.rejects(invokeArtifactTool('tok', resolverFor('create_deck'), OUTLINE, ctx, deps), /limit/i)
  assert.equal(calls.generate.length, 0, 'no slide call spent')
})

test('review fix: create_deck again with the same title and changed slides replaces the staged deck (no second deck)', async () => {
  const { deps, calls } = fakeDeps()
  const { ctx } = ctxFor()
  await invokeArtifactTool('tok', resolverFor('create_deck'), OUTLINE, ctx, deps)
  const changed = { ...OUTLINE, slides: [...OUTLINE.slides, { kind: 'closing', headline: 'Thanks' }] }
  const r = await invokeArtifactTool('tok', resolverFor('create_deck'), changed, { ...ctx, toolCallId: 'c2' }, deps)
  assert.equal(calls.generate.length, 2)
  assert.equal(ctx.artifacts.size, 1)
  assert.match(r.resultText, /replaces/)
  const [b] = staged(ctx)
  assert.equal(b.slides.length, 3, 'the latest version is the one kept')
})

test('review fix: update_deck with the same index twice generates that slide once (the later brief)', async () => {
  const source = { id: '9', sessionId: '1', title: 'Old', slides: ['<section>A</section>', '<section>B</section>'], format: 'html' }
  const { deps, calls } = fakeDeps({ getDeck: async () => source })
  const { ctx } = ctxFor()
  await invokeArtifactTool('tok', resolverFor('update_deck'), { deck_id: '9', slides: [{ index: 0, headline: 'X' }, { index: 0, headline: 'Y' }] }, ctx, deps)
  assert.deepEqual(calls.generate[0].outline.slides.map((s: Loose) => s.headline), ['Y'])
  const [b] = staged(ctx)
  assert.deepEqual(b.slides.map((s: Loose) => s.replace(/<[^>]+>/g, '')), ['Y', 'B'])
})

// QA r1 #2: "7", "007" and 7 address the same BIGINT row, so they are one
// update source: canonical form at the boundary, for the getter and the stage.
test('QA r1: numeric aliases of one update source ("7", "007", 7) stage ONE artifact and read the canonical id', async () => {
  const seen: unknown[] = []
  const { deps } = fakeDeps({
    getDocument: async (email: unknown, token: unknown, id: unknown) => {
      seen.push(id)
      return { id: '7', sessionId: '1', title: 'Doc', markdown: '# Original' }
    },
  })
  const { ctx } = ctxFor()
  await invokeArtifactTool('tok', resolverFor('update_document'), { document_id: '7', markdown: '# First' }, ctx, deps)
  await invokeArtifactTool('tok', resolverFor('update_document'), { document_id: '007', markdown: '# Second' }, { ...ctx, toolCallId: 'c2' }, deps)
  const last = await invokeArtifactTool('tok', resolverFor('update_document'), { document_id: 7, markdown: '# Latest' }, { ...ctx, toolCallId: 'c3' }, deps)
  assert.equal(ctx.artifacts.size, 1, 'one source row, one staged artifact')
  assert.deepEqual(seen, ['7', '7', '7'], 'the getter only ever sees the canonical id')
  assert.match(last.resultText, /replaces/)
  const [b] = staged(ctx)
  assert.match(b.markdown, /Latest/)
})

test('QA r1: canonical ids also for decks and spreadsheets; out-of-range ids never reach the database', async () => {
  const seen: { deck: unknown[]; sheet: unknown[] } = { deck: [], sheet: [] }
  const { deps } = fakeDeps({
    getDeck: async (e: unknown, t: unknown, id: unknown) => (seen.deck.push(id), null),
    getSpreadsheet: async (e: unknown, t: unknown, id: unknown) => (seen.sheet.push(id), null),
  })
  const { ctx } = ctxFor()
  await assert.rejects(invokeArtifactTool('tok', resolverFor('update_deck'), { deck_id: '00042', title: 'x' }, ctx, deps), /deck 42 was not changed: it was not found/)
  await assert.rejects(invokeArtifactTool('tok', resolverFor('update_spreadsheet'), { spreadsheet_id: ' 0043 ', title: 'x' }, ctx, deps), /not found/)
  // past BIGINT (2^63-1): not a row id, refused before any read
  await assert.rejects(invokeArtifactTool('tok', resolverFor('update_deck'), { deck_id: '9223372036854775808', title: 'x' }, ctx, deps), /not found/)
  assert.deepEqual(seen, { deck: ['42'], sheet: ['43'] })
})

// ---------------------------------------------------------------- N7-13: argument size

test('N7-13: oversized arguments of any artifact tool are refused before any work, with the limit named', async () => {
  const { deps, calls } = fakeDeps()
  const huge = 'x'.repeat(2_100_000)
  for (const [tool, args] of [
    ['create_document', { title: 'Big', markdown: huge }],
    ['create_deck', { title: 'Big', slides: [{ kind: 'content', headline: 'h', content: huge }] }],
    ['create_spreadsheet', { title: 'Big', sheets: [{ name: 'A', blocks: [{ type: 'note', text: huge }] }] }],
    ['update_document', { document_id: '3', markdown: huge }],
  ] as const) {
    const { ctx } = ctxFor()
    await assert.rejects(invokeArtifactTool('tok', resolverFor(tool), args, ctx, deps), /too large.*2,?000,?000|2000000/i, tool)
    assert.equal(staged(ctx).length, 0, `${tool} staged nothing`)
  }
  assert.equal(calls.generate.length, 0, 'no deck generation spent')
  assert.deepEqual(calls.getDocument, [], 'no database read either')
})

test('N7-13: a huge `sheets` / `slides` array is refused by size, not iterated', async () => {
  const { deps } = fakeDeps()
  const sheets = Array.from({ length: 200_000 }, (_, i) => ({ name: `s${i}` }))
  const { ctx } = ctxFor()
  await assert.rejects(invokeArtifactTool('tok', resolverFor('update_spreadsheet'), { spreadsheet_id: '2', sheets }, ctx, deps), /too large/i)
})

test('N7-13: arguments within the limit still work (a 190k-character document)', async () => {
  const { deps } = fakeDeps()
  const { ctx } = ctxFor()
  await invokeArtifactTool('tok', resolverFor('create_document'), { title: 'Long', markdown: '# Long\n\n' + 'palavra '.repeat(23_000) }, ctx, deps)
  assert.equal(staged(ctx).length, 1)
})

describe("chartDeckOrdering.qa", () => {
  // Regression repro: update_chart followed by update_deck in one answer must retain
  // the chart edit when the deck update rewrites a different slide.

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Loose = any

  const spec = {
    v: 2,
    type: 'bar',
    data: { series: [{ name: 'Sales', data: [{ label: 'A', value: 1 }, { label: 'B', value: 2 }] }] },
    format: { title: 'Original title' },
  }
  const slides = [
    '<section class="slide"><h2>Old cover</h2></section>',
    `<section class="slide"><figure data-prism-chart='${JSON.stringify(spec)}'></figure></section>`,
  ]
  const deck = { id: '9', sessionId: '1', title: 'Deck', slides, format: 'html' }
  const defs = artifactToolDefs({
    deck: true,
    known: {
      deck: [{ id: '9', title: 'Deck' }],
      chart: [{ id: 'd:9:1:0', title: 'Original title', type: 'bar' }],
    },
  })
  const chartTool = defs.find((d) => d.def.function.name === 'update_chart')!.resolver
  const deckTool = defs.find((d) => d.def.function.name === 'update_deck')!.resolver
  const lease = { email: 'owner@example.invalid', token: 'fake', kind: 'deck', id: '9', claim: 'c', revision: 1 }
  const ctx: Loose = {
    email: 'owner@example.invalid',
    sessionId: '1',
    model: 'test',
    toolCallId: 'chart-call',
    send: () => {},
    artifacts: createArtifactStage(),
    leases: {
      acquire: async () => ({ lease }),
      classify: async () => ({ kind: 'deck', id: '9', reason: 'gone' }),
      release: async () => {},
      releaseAll: async () => {},
      announce: () => {},
      refuse: () => {},
      isRefused: () => false,
      get: () => lease,
    },
  }
  const deps: Loose = {
    getDeck: async () => deck,
    getSelectedDeckTemplate: async () => null,
    generateDeckFromOutline: async () => ({ slides: ['<section class="slide"><h2>New cover</h2></section>'] }),
    getSpreadsheet: async () => null,
    getDocument: async () => null,
    readChart: async () => null,
  }
  const chartTitle = (html: string) => {
    const encoded = /data-prism-chart='([^']*)'/.exec(html)?.[1]
    return encoded ? JSON.parse(encoded.replace(/&amp;/g, '&').replace(/&#39;/g, "'")).format.title : null
  }

  test('a later update_deck keeps an earlier update_chart on an untouched slide', async () => {
    await invokeArtifactTool('fake', chartTool, { chart_id: 'd:9:1:0', format: { title: 'Edited title' } }, ctx, deps)
    ctx.toolCallId = 'deck-call'
    await invokeArtifactTool('fake', deckTool, { deck_id: '9', slides: [{ index: 0, kind: 'content', headline: 'New cover', content: 'Updated' }] }, ctx, deps)

    const [entry] = ctx.artifacts.entries()
    assert.equal(entry.block.slides[0], '<section class="slide"><h2>New cover</h2></section>')
    assert.equal(chartTitle(entry.block.slides[1]), 'Edited title')
  })
})
