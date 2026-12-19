import test from 'node:test'
import assert from 'node:assert/strict'
import { buildTurns, answerSnippet, activeTurn, stepIndex, turnTimestamp, railCardPlacement, TURN_RAIL_MIN_TURNS } from './turnRailLogic.ts'

const u = (id: number, content: string, created_at = '2026-12-10T23:12:00Z') => ({ id, role: 'user', content, created_at })
const a = (id: number, content: string, extra = {}) => ({ id, role: 'assistant', content, ...extra })

test('buildTurns: one entry per user message, paired with the next answer, keyed like ChatView', () => {
  const turns = buildTurns([u(1, 'Q1'), a(2, 'A1'), u(3, 'Q2'), a(4, 'A2'), { role: 'compaction', content: '' }, u(5, 'Q3')])
  assert.deepEqual(turns.map((t) => [t.key, t.prompt, t.answer]), [['1', 'Q1', 'A1'], ['3', 'Q2', 'A2'], ['5', 'Q3', '']])
})

test('buildTurns: a local row without id keys by its index, like the message list', () => {
  const turns = buildTurns([{ role: 'user', content: 'hi' }])
  assert.equal(turns[0]!.key, 'local-0')
})

test('buildTurns: a prompt that is only attachments still gets a turn', () => {
  assert.equal(buildTurns([u(1, '')]).length, 1)
})

test('answerSnippet drops code fences, tool/block markers, markdown syntax and collapses whitespace', () => {
  const raw = '## Title\n\n**Bold** and [a link](https://x.test/p) `code`\n\n```chart\n{"a":1}\n```\n<tool_call>x</tool_call>\n- item one\n\n![img](http://x/y.png)'
  const s = answerSnippet(raw, 200)
  assert.equal(s, 'Title Bold and a link code item one')
  assert.ok(!/[`*#<>\[\]{}]/.test(s))
})

test('answerSnippet truncates on a word boundary with an ellipsis, never beyond max+1', () => {
  const s = answerSnippet('word '.repeat(100), 40)
  assert.ok(s.endsWith('…'))
  assert.ok(s.length <= 41)
  assert.equal(answerSnippet('short', 40), 'short')
  assert.equal(answerSnippet(undefined, 40), '')
})

test('answerSnippet is linear: a huge answer is cut before sanitizing', () => {
  const t0 = answerSnippet('x '.repeat(500_000), 100)
  assert.ok(t0.length <= 101)
})

test('activeTurn: the last turn whose top has crossed the reading line; the first when none has', () => {
  assert.equal(activeTurn([-300, -50, 400, 900], 100), 1)
  assert.equal(activeTurn([200, 500], 100), 0)
  assert.equal(activeTurn([], 100), -1)
})

test('stepIndex clamps, Home/End jump', () => {
  assert.equal(stepIndex(0, 'up', 5), 0)
  assert.equal(stepIndex(4, 'down', 5), 4)
  assert.equal(stepIndex(2, 'down', 5), 3)
  assert.equal(stepIndex(2, 'home', 5), 0)
  assert.equal(stepIndex(2, 'end', 5), 4)
})

test('the rail needs at least 3 turns', () => assert.equal(TURN_RAIL_MIN_TURNS, 3))

test('turnTimestamp: localized date and time; empty when missing or invalid', () => {
  assert.equal(turnTimestamp('2026-12-10T23:12:00Z', 'en-US').replace(/\s/g, ' ').replace(/\u202f/g, ' ').includes('Dec 10'), true)
  assert.match(turnTimestamp('2026-12-10T23:12:00Z', 'pt-BR'), /dez/i)
  assert.equal(turnTimestamp(null), '')
  assert.equal(turnTimestamp('nope'), '')
})

test('buildTurns counts work: 200 turns touch each message a bounded number of times', () => {
  let reads = 0
  const msgs = Array.from({ length: 400 }, (_, i) => {
    const m = { id: i, role: i % 2 ? 'assistant' : 'user', created_at: null as string | null }
    return Object.defineProperty(m, "content", { get: () => (reads++, "x") }) as unknown as { id: number; role: string; content: string }
  })
  assert.equal(buildTurns(msgs).length, 200)
  assert.ok(reads <= 400 * 3, `content reads: ${reads}`)
})

test('answerSnippet removes persisted block and tool marker payloads', () => {
  assert.equal(answerSnippet('Before {{block:0}} middle {{toolcall:callgenie1}} after', 160), 'Before middle after')
})

test('answerSnippet removes citation chips (live and persisted) and the attachments tail', () => {
  assert.equal(answerSnippet('Revenue grew [[S1,S3]] this year {{cite:1,3}} and {{unc:u1|0,2 p.p.}} more [[?u1|0,2 p.p.]].', 160), 'Revenue grew this year and more .')
  assert.equal(answerSnippet('Answer\n\n--- ANEXOS ---\nfile.pdf', 160), 'Answer')
})

// railCardPlacement: the card is centered on its dash, then clamped into [boundTop, boundBottom] with a margin
const P = { dashTop: 300, dashBottom: 312, dashRight: 30, cardH: 100, boundTop: 50, boundBottom: 850, margin: 8, gap: 8 }

test('railCardPlacement: a middle dash gets a centered card, to the right of the dash', () => {
  const { x, y } = railCardPlacement(P)
  assert.ok(Math.abs(y + P.cardH / 2 - (P.dashTop + P.dashBottom) / 2) <= 1)
  assert.equal(x, P.dashRight + 8)
})

test('railCardPlacement: near the top it stops at boundTop + margin', () => {
  assert.equal(railCardPlacement({ ...P, dashTop: 60, dashBottom: 72 }).y, P.boundTop + 8)
})

test('railCardPlacement: near the bottom the card ends at boundBottom - margin', () => {
  const { y } = railCardPlacement({ ...P, dashTop: 840, dashBottom: 852 })
  assert.equal(y + P.cardH, P.boundBottom - 8)
})

test('railCardPlacement: a card taller than the bounds is top-aligned', () => {
  assert.equal(railCardPlacement({ ...P, cardH: 900 }).y, P.boundTop + 8)
})

test('railCardPlacement: bounds are clipped to the viewport height', () => {
  const { y } = railCardPlacement({ ...P, dashTop: 2500, dashBottom: 2512, boundBottom: 2600, viewportH: 900 })
  assert.equal(y + P.cardH, 900 - 8)
})
