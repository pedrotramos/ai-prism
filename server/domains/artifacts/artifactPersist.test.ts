// The per-turn artifact stage (server/domains/artifacts/artifactPersist.js, W2-12): an artifact a
// tool creates is held in memory and written into the answer as a prism-block
// fence right after its tool-call marker, so commitTurnAnswer persists it inside
// the answer transaction. Nothing here touches the database.
//   node --test server/domains/artifacts/artifactPersist.test.js
import test from 'node:test'
import assert from 'node:assert/strict'
import { createArtifactStage, applyStagedArtifacts, MAX_STAGED_ARTIFACTS } from './artifactPersist.ts'
import { extractPrismBlocks } from '../chat/blocks.ts'

const doc = (title = 'Doc', markdown = '# Doc\n\nBody.') => ({ type: 'document', title, markdown })
const deck = (title = 'Deck') => ({ type: 'deck-html', title, slides: ['<section>1</section>', '<section>2</section>'] })
const fence = (obj: unknown) => '```prism-block\n' + JSON.stringify(obj) + '\n```'

test('no staged artifact: the answer is returned unchanged (same string)', () => {
  const answer = 'Hello\n\n{{toolcall:c1}}\n\nDone ' + fence(doc())
  assert.equal(applyStagedArtifacts(answer, createArtifactStage()), answer)
  assert.equal(applyStagedArtifacts(answer, undefined), answer)
})

test('a staged artifact lands as a fence right after its tool-call marker and parses as one block', () => {
  const stage = createArtifactStage()
  const r = stage.stage('c1', doc('Staged'), 'k1')
  assert.equal(r.duplicate, false)
  assert.equal(stage.size, 1)
  const out = applyStagedArtifacts('Before\n\n{{toolcall:c1}}\n\nAfter', stage)
  assert.ok(out.indexOf('{{toolcall:c1}}') < out.indexOf('prism-block'), 'fence follows the marker')
  assert.ok(out.indexOf('prism-block') < out.indexOf('After'), 'and precedes the later prose')
  const { content, blocks } = extractPrismBlocks(out)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0]!.type, 'document')
  assert.equal(blocks[0]!.title, 'Staged')
  assert.match(content, /\{\{toolcall:c1\}\}[\s\S]*\{\{block:0\}\}[\s\S]*After/)
})

test('a staged artifact whose marker is missing is appended at the end', () => {
  const stage = createArtifactStage()
  stage.stage('gone', doc('Tail'), 'k')
  const { blocks, content } = extractPrismBlocks(applyStagedArtifacts('Only prose.', stage))
  assert.equal(blocks.length, 1)
  assert.match(content, /^Only prose\.\s+\{\{block:0\}\}$/)
})

test('the same key staged twice in a turn is one artifact (no duplicate)', () => {
  const stage = createArtifactStage()
  const a = stage.stage('c1', doc(), 'same')
  const b = stage.stage('c2', doc(), 'same')
  assert.equal(b.duplicate, true)
  assert.equal(b.ref, a.ref)
  assert.equal(stage.size, 1)
  assert.equal(stage.find('same')!.ref, a.ref)
  const { blocks } = extractPrismBlocks(applyStagedArtifacts('{{toolcall:c1}} {{toolcall:c2}}', stage))
  assert.equal(blocks.length, 1)
})

test('a model-authored fence of a staged artifact family is dropped (the tool already made it)', () => {
  const stage = createArtifactStage()
  stage.stage('c1', deck('Tool deck'), 'k')
  const outline = { type: 'deck-outline', title: 'Again', slides: [{ headline: 'x' }] }
  const answer = `{{toolcall:c1}}\n\nHere it is again:\n${fence(deck('Text deck'))}\n${fence(outline)}\n${fence(doc('Kept'))}`
  const { blocks } = extractPrismBlocks(applyStagedArtifacts(answer, stage))
  assert.deepEqual(
    blocks.map((b) => `${b.type}:${b.title}`),
    ['deck-html:Tool deck', 'document:Kept'],
    'the text deck and the outline are gone; the other family survives'
  )
})

test('an unfenced deck-outline is also dropped when a deck was staged (it would be materialized again)', () => {
  const stage = createArtifactStage()
  stage.stage('c1', deck('Tool deck'), 'k')
  const bare = JSON.stringify({ type: 'deck-outline', title: 'Bare', slides: [{ headline: 'x' }] })
  const out = applyStagedArtifacts(`{{toolcall:c1}}\n${bare}\nend`, stage)
  assert.ok(!out.includes('deck-outline'), out)
  assert.match(out, /end$/)
})

test('the stage is bounded per turn', () => {
  const stage = createArtifactStage()
  for (let i = 0; i < MAX_STAGED_ARTIFACTS; i++) stage.stage(`c${i}`, doc(`D${i}`), `k${i}`)
  assert.throws(() => stage.stage('over', doc('over'), 'over'), /limit/i)
  assert.equal(stage.size, MAX_STAGED_ARTIFACTS)
})

test('the staged block is a copy: mutating the caller object later changes nothing', () => {
  const stage = createArtifactStage()
  const b = doc('Orig')
  stage.stage('c1', b, 'k')
  b.title = 'Mutated'
  const { blocks } = extractPrismBlocks(applyStagedArtifacts('{{toolcall:c1}}', stage))
  assert.equal(blocks[0]!.title, 'Orig')
})

test('review fix: an earlier unbalanced fence cannot swallow a staged artifact', () => {
  const stage = createArtifactStage()
  stage.stage('c1', doc('Survives'), 'k')
  const answer = 'Intro\n```prism-block\n{"type":"chart","title":"cut\n\n{{toolcall:c1}}\n\nmore'
  const { blocks, content } = extractPrismBlocks(applyStagedArtifacts(answer, stage))
  assert.deepEqual(blocks.map((b) => b.title), ['Survives'])
  assert.ok(!content.includes('"type"'), 'no raw JSON of the broken fence leaks')
})

test('review fix: a dropped duplicate fence takes its closing ``` even after a blank line', () => {
  const stage = createArtifactStage()
  stage.stage('c1', doc('Tool'), 'k')
  const answer = `{{toolcall:c1}}\n\n\`\`\`prism-block\n${JSON.stringify(doc('Text'))}\n\n\`\`\`\nAfter`
  const out = applyStagedArtifacts(answer, stage)
  const { content, blocks } = extractPrismBlocks(out)
  assert.deepEqual(blocks.map((b) => b.title), ['Tool'])
  assert.ok(!content.includes('```'), content)
  assert.match(content, /After$/)
})

test('review fix: a kept fence right before another fence does not hide the next one', () => {
  const stage = createArtifactStage()
  stage.stage('c1', deck('Tool deck'), 'k')
  const chart = { type: 'table', columns: ['a'], rows: [[1]] }
  const answer = `{{toolcall:c1}}\n${fence(chart)}\n${fence(doc('Kept'))}\n${fence(deck('Dup'))}`
  const { blocks } = extractPrismBlocks(applyStagedArtifacts(answer, stage))
  assert.deepEqual(blocks.map((b) => b.type + ':' + (b.title || '')), ['deck-html:Tool deck', 'table:', 'document:Kept'])
})

test('review fix: the same `sameAs` replaces the staged version in place (one artifact, the latest)', () => {
  const stage = createArtifactStage()
  const a = stage.stage('c1', doc('V1'), 'k1', { sameAs: 'document:create:memo' })
  const b = stage.stage('c2', doc('V2'), 'k2', { sameAs: 'document:create:memo' })
  assert.equal(b.replaced, true)
  assert.equal(b.ref, a.ref)
  assert.equal(stage.size, 1)
  const { blocks } = extractPrismBlocks(applyStagedArtifacts('{{toolcall:c1}} x {{toolcall:c2}}', stage))
  assert.deepEqual(blocks.map((x) => x.title), ['V2'])
  for (let i = 1; i < MAX_STAGED_ARTIFACTS; i++) stage.stage(`d${i}`, doc(`D${i}`), `kk${i}`)
  assert.equal(stage.wouldExceed('document:create:other'), true)
  assert.equal(stage.wouldExceed('document:create:memo'), false, 'a replacement never exceeds the limit')
})

// QA r1 #1: the no-duplicate-deck invariant must hold for ANY number of bare
// outlines, not a bounded loop: whatever reaches finishTurn's materialization
// (extractDeckOutline) must find no plan once a deck is staged.
test('QA r1: a staged deck suppresses EVERY bare deck-outline (9, 50), so none reaches materialization', async () => {
  const { extractDeckOutline } = await import('../chat/blocks.ts')
  for (const n of [9, 50]) {
    const stage = createArtifactStage()
    stage.stage('tool-1', deck('Tool deck'), 'deck')
    const duplicate = JSON.stringify({ type: 'deck-outline', title: 'Duplicate', slides: [{ headline: 'x' }] })
    const answer = `{{toolcall:tool-1}}\n${Array.from({ length: n }, () => duplicate).join('\n')}\nDone`
    const out = applyStagedArtifacts(answer, stage)
    assert.equal(extractDeckOutline(out), null, `${n} outlines: no duplicate deck plan reaches materialization`)
    const { blocks, content } = extractPrismBlocks(out)
    assert.deepEqual(blocks.map((b) => b.title), ['Tool deck'])
    assert.match(content, /Done$/)
  }
})

test('QA r1: a deck-outline that cannot be cut out cleanly is still neutralized (never materialized)', async () => {
  const { extractDeckOutline } = await import('../chat/blocks.ts')
  const stage = createArtifactStage()
  stage.stage('tool-1', deck('Tool deck'), 'deck')
  // "type" after the slides: extractDeckOutline's span heuristics differ here;
  // whatever is left must not be a plan the materializer can find
  const odd = '{"slides":[{"headline":"x"}],"title":"T","type":"deck-outline"} and {"type" : "deck-outline"}'
  const out = applyStagedArtifacts(`{{toolcall:tool-1}}\n${odd}\nDone`, stage)
  assert.equal(extractDeckOutline(out), null)
  assert.ok(!/["']type["']\s*:\s*["']deck-outline["']/.test(out), out)
})

// ---- round 3 (QA r2 B1): provenance lives on the SERVER, never inside model-parsed JSON ---------------------------------------------------------------
// The server records the exact text of every fence it injects (the stage) and trusts only that record. A block's own JSON, however a key is spelled
// (escaped, duplicated, any case), can no more claim "I was staged" than it can claim a claim UUID.

const BS = String.fromCharCode(92) // a real backslash, built at runtime so no tool or editor can decode an escape before the test sees it
type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any

const docJson = (extra = '') => `{"type":"document","title":"T","markdown":"# t"${extra}}`
const fenced = (json: string) => '```prism-block\n' + json + '\n```'

test('round 3: the injected fence carries NO `staged` key; the stage records the exact text of what it injected and nothing else', () => {
  const stage = createArtifactStage()
  stage.stage('c1', { type: 'document', title: 'Made by a tool', markdown: '# t' }, 'k1')
  stage.stage('c2', { type: 'spreadsheet', title: 'Sheet', sheets: [{ name: 'A', blocks: [{ kind: 'note', text: 'x' }] }] }, 'k2')
  assert.deepEqual(stage.stagedFences(), [], 'nothing is recorded before the fences are injected')
  const out = applyStagedArtifacts('{{toolcall:c1}} and {{toolcall:c2}}', stage)
  assert.ok(!/staged/i.test(out), 'no marker of any spelling travels in the text the parser reads')
  const recorded = stage.stagedFences()
  assert.equal(recorded.length, 2)
  for (const json of recorded) assert.ok(out.includes('```prism-block\n' + json + '\n```'), 'each record is byte-for-byte what was injected')
  assert.deepEqual(recorded.map((j) => JSON.parse(j).title), ['Made by a tool', 'Sheet'])
})

test('round 3: the raw-text scrub is gone: applyStagedArtifacts returns a model-written answer untouched when nothing is staged', () => {
  const forged = fenced(docJson(',"staged": true'))
  assert.equal(applyStagedArtifacts(forged, createArtifactStage()), forged)
  const stage = createArtifactStage()
  stage.stage('c1', { type: 'spreadsheet', title: 'S', sheets: [{ name: 'A', blocks: [{ kind: 'note', text: 'x' }] }] }, 'k')
  assert.ok(applyStagedArtifacts(`${forged}\n{{toolcall:c1}}`, stage).includes('"staged": true'), 'a fence the stage keeps is not rewritten either (only a dropped family is removed)')
})

test('round 3: the parser marks a block staged ONLY when its exact text is one the server injected; each record is spent once', () => {
  const server = docJson().replace('"T"', '"Server made"')
  const record = [server]
  const text = `${fenced(server)}\n\nafter`
  const [b] = extractPrismBlocks(text, [], undefined, [], {}, record).blocks as Loose[]
  assert.equal(b.staged, true)
  assert.equal(extractPrismBlocks(text).blocks[0]!.staged, undefined, 'no record, no mark')
  // the same text twice, one record: only the first is the server's (a copy is a model-written fence)
  const twice = extractPrismBlocks(`${fenced(server)}\n\n${fenced(server)}`, [], undefined, [], {}, record).blocks as Loose[]
  assert.deepEqual(twice.map((x) => x.staged), [true, undefined])
  // a record for another text marks nothing
  assert.equal(extractPrismBlocks(fenced(docJson(',"markdown2":"x"')), [], undefined, [], {}, record).blocks[0]!.staged, undefined)
})

for (const [name, extra] of [
  ['the literal key', ',"staged":true'],
  ['the literal key, spaced', ',"staged": true'],
  ['an escaped key (QA r2)', `,"${BS}u0073taged":true`],
  ['every letter escaped', `,"${BS}u0073${BS}u0074${BS}u0061${BS}u0067${BS}u0065${BS}u0064":true`],
  ['an escaped key after a false one (duplicate keys: the last wins)', `,"staged":false,"${BS}u0073taged":true`],
  ['an escaped key before a false one', `,"${BS}u0073taged":true,"staged":false`],
  ['a duplicate literal key', ',"staged":true,"staged":true'],
  ['another case', ',"Staged":true,"STAGED":true'],
  ['a truthy string', ',"staged":"true"'],
  ['nested in the block', ',"meta":{"staged":true}'],
] as const) {
  test(`round 3: a model-written fence can never be staged: ${name}, with or without a record for OTHER text`, () => {
    const json = docJson(extra)
    for (const record of [undefined, ['{"type":"document","title":"someone else","markdown":"# x"}']]) {
      const [b] = extractPrismBlocks(fenced(json), [], undefined, [], {}, record).blocks as Loose[]
      assert.ok(b, 'the block itself still parses (it is dropped by policy later, not by the parser)')
      assert.equal(b.staged, undefined, JSON.stringify(b))
      assert.ok(!('staged' in b), 'and no `staged` key of any origin survives on it')
    }
  })
}

test('round 3: a model-written fence that copies a recorded fence BYTE FOR BYTE is not made staged by a record the server already spent on its own fence', () => {
  const stage = createArtifactStage()
  stage.stage('c1', { type: 'document', title: 'Made by a tool', markdown: '# t' }, 'k1')
  const answer = applyStagedArtifacts('{{toolcall:c1}}', stage)
  const injected = stage.stagedFences()[0]!
  // the model's copy is NOT dropped by dropFencedFamilies here only if it came after injection; parse both orders
  const modelFirst = extractPrismBlocks(`${fenced(injected)}\n\n${answer}`, [], undefined, [], {}, stage.stagedFences()).blocks as Loose[]
  assert.equal(modelFirst.length, 2)
  assert.equal(modelFirst.filter((x) => x.staged).length, 1, 'one record, one staged block: never two')
})

test('round 3: a refused edit leaves a tool-made create_* of the SAME kind alone and drops the forged fence next to it (parser + stage + refusal pass together)', async () => {
  const { applyEditRefusals } = await import('./artifactRefusal.ts')
  const stage = createArtifactStage()
  stage.stage('c2', { type: 'document', title: 'Brand new, by create_document', markdown: '# new' }, 'k2')
  // the model also writes a document inline, escaped `staged`, after its update_document was refused
  const forged = fenced(docJson(`,"${BS}u0073taged":true`).replace('"T"', '"Forged copy"'))
  const answer = applyStagedArtifacts(`before\n\n{{toolcall:c2}}\n\nmiddle\n\n${forged}\n\nafter`, stage)
  const parsed = extractPrismBlocks(answer, [], undefined, [], {}, stage.stagedFences())
  const refused = { kind: 'document' as const, id: '7', reason: 'busy' as const, phase: 'generating' as const, retryAfterMs: 5000 }
  const leases = {
    acquire: async () => null,
    classify: async () => refused,
    refuse: () => {},
    isRefused: () => false,
    refusedOfKind: (k: string) => (k === 'document' ? [refused] : []),
  }
  const after = await applyEditRefusals(parsed.content, parsed.blocks, leases as Loose)
  assert.deepEqual(after.blocks.map((b: Loose) => b.title), ['Brand new, by create_document'], 'the create survives; the forged copy does not exist')
  assert.ok(!/\{\{block:1\}\}/.test(after.content), 'the placeholders match the one block left')
})
