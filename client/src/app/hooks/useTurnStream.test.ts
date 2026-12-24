import { test, beforeEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import type { ChatMessage } from './useSessions.ts'
import { makeSSEHandler, detectTurnFailure, reconcileFailedTurn, retryPlan, stripNotices } from './useTurnStream.ts'

// requestAnimationFrame does not exist in Node: queue the callbacks and run
// them on demand, like one browser frame.
let frames: FrameRequestCallback[] = []
beforeEach(() => {
  frames = []
  globalThis.requestAnimationFrame = (cb) => frames.push(cb) // the id is never read
  globalThis.cancelAnimationFrame = () => {
    frames = []
  }
})
const flushFrame = () => {
  const f = frames
  frames = []
  f.forEach((cb) => cb(0))
}

// a target message the handler patches, plus spies for everything it calls
function harness() {
  let msg: ChatMessage = { role: 'assistant', content: '' }
  const calls: { errors: string[]; deckIds: unknown[]; streamingDeck: unknown[] } = { errors: [], deckIds: [], streamingDeck: [] }
  let deckId: string | number | null = null
  const h = makeSSEHandler({
    setTarget: (p) => {
      msg = typeof p === 'function' ? p(msg) : { ...msg, ...p }
    },
    accRef: { value: '' },
    onError: (e) => calls.errors.push(e),
    setDeckStudioId: (v) => {
      deckId = typeof v === 'function' ? v(deckId) : v
      calls.deckIds.push(deckId)
    },
    setStreamingDeck: (v) => calls.streamingDeck.push(typeof v === 'function' ? v(null) : v),
    deckFailMsg: 'deck failed',
  })
  return { h, calls, get msg() { return msg }, get deckId() { return deckId } }
}

test('tokens coalesce into one paint per frame and finalize paints the tail', () => {
  const x = harness()
  x.h({ type: 'token', value: 'Hel' })
  x.h({ type: 'token', value: 'lo' })
  assert.equal(frames.length, 1, 'one frame scheduled for two tokens')
  assert.equal(x.msg.content, '')
  flushFrame()
  assert.ok(x.msg.content.length > 0 && 'Hello'.startsWith(x.msg.content), `the first frame types a prefix (${x.msg.content})`)
  x.h({ type: 'token', value: '!' })
  x.h.finalize()
  assert.equal(x.msg.content, 'Hello!')
})

test('a tool call inserts its inline marker and a running chip, then the result updates it', () => {
  const x = harness()
  x.h({ type: 'token', value: 'Looking.' })
  x.h({ type: 'tool_call', id: 't1', name: 'genie', label: 'Genie', args: {} })
  x.h({ type: 'tool_result', id: 't1', status: 'ok', result: '3 rows', durationMs: 40 })
  assert.equal(x.msg.content, 'Looking.\n\n{{toolcall:t1}}\n\n')
  assert.deepEqual(x.msg.toolCalls, [{ id: 't1', name: 'genie', label: 'Genie', args: {}, status: 'ok', result: '3 rows', durationMs: 40, startedAt: x.msg.toolCalls![0]!.startedAt }])
  assert.equal(typeof x.msg.toolCalls![0]!.startedAt, 'number')
})

test('a running tool call is stamped with the client clock; a server ping does not move it', () => {
  const realNow = Date.now
  try {
    Date.now = () => 50_000
    const x = harness()
    x.h({ type: 'tool_call', id: 't1', name: 'genie', label: 'Genie', args: {} })
    assert.equal(x.msg.toolCalls![0]!.startedAt, 50_000)
    Date.now = () => 57_000
    x.h({ type: 'tool_progress', id: 't1', elapsedMs: 7000 })
    assert.equal(x.msg.toolCalls![0]!.startedAt, 50_000)
    assert.equal(x.msg.toolCalls![0]!.elapsedMs, 7000)
  } finally {
    Date.now = realNow
  }
})

test('an error event is reported, appended inline and remembered for the failure check', () => {
  const x = harness()
  x.h({ type: 'error', error: 'AI Gateway returned 503' })
  assert.deepEqual(x.calls.errors, ['AI Gateway returned 503'])
  assert.equal(x.msg.content, '⚠️ AI Gateway returned 503')
  assert.deepEqual(x.h.streamErrors, ['AI Gateway returned 503'])
})

test('a deck announced but never delivered is torn down with a message on finalize', () => {
  const x = harness()
  x.h({ type: 'deck_stream_start', title: 'Q3' })
  assert.equal(x.deckId, 'streaming')
  x.h.finalize()
  assert.equal(x.deckId, null)
  assert.deepEqual(x.calls.errors, ['deck failed'])
})

test('a delivered deck replaces the streaming one and finalize leaves it open', () => {
  const x = harness()
  x.h({ type: 'deck_stream_start', title: 'Q3' })
  x.h({ type: 'blocks', content: '{{block:0}}', blocks: [{ type: 'deck-html', deckId: 9 }] })
  x.h.finalize()
  assert.equal(x.deckId, 9)
  assert.deepEqual(x.calls.errors, [])
})

test('detectTurnFailure: a thrown error is a failure, an abort is not', () => {
  const err = new Error('HTTP 500')
  assert.deepEqual(detectTurnFailure({ thrown: err, streamErrors: [], text: '' }), { error: 'HTTP 500' })
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
  assert.equal(detectTurnFailure({ thrown: abort, streamErrors: [], text: '' }), null)
})

test('detectTurnFailure: a stream error with no answer is a failure; with an answer it is a notice', () => {
  assert.deepEqual(detectTurnFailure({ thrown: null, streamErrors: ['boom'], text: '⚠️ boom' }), { error: 'boom' })
  assert.equal(detectTurnFailure({ thrown: null, streamErrors: ['truncated'], text: 'Half an answer\n\n⚠️ truncated' }), null)
  assert.equal(detectTurnFailure({ thrown: null, streamErrors: [], text: '' }), null)
})

const user = (id: string, content: string): ChatMessage => ({ id, role: 'user', content })
const asst = (id: string, content: string): ChatMessage => ({ id, role: 'assistant', content })

test('send failed before the server stored anything: the local prompt comes back with an error row', () => {
  const files = [{ name: 'a.csv' }] as File[] // a test double: only the name is read
  const out = reconcileFailedTurn([user('1', 'hi'), asst('2', 'hello')], { route: 'send', prompt: 'again', attachments: '["a.csv"]', files, error: 'HTTP 500', partial: '', model: 'm1' })
  assert.equal(out.length, 4)
  assert.deepEqual(out[2], { role: 'user', content: 'again', attachments: '["a.csv"]', local: true })
  assert.deepEqual(out[3], { role: 'assistant', content: '', model: 'm1', local: true, error: { message: 'HTTP 500', retry: { route: 'send', prompt: 'again', files } } })
})

test('send failed after the server stored the prompt: the error row follows the stored prompt', () => {
  const out = reconcileFailedTurn([user('1', 'again')], { route: 'send', prompt: 'again', error: 'boom', partial: '', model: 'm1' })
  assert.deepEqual(out.map((x) => [x.id, x.role]), [['1', 'user'], [undefined, 'assistant']])
  assert.equal(out[1]!.error!.message, 'boom')
})

test('send failed after the server stored an answer: that answer is marked as failed', () => {
  const out = reconcileFailedTurn([user('1', 'again'), asst('2', 'partial')], { route: 'send', prompt: 'again', error: 'boom', partial: 'partial', model: 'm1' })
  assert.equal(out.length, 2)
  assert.deepEqual(out[1], { ...asst('2', 'partial'), error: { message: 'boom', retry: { route: 'regenerate', messageId: '2' } } })
})

test('continue failed: the error row goes after the unanswered prompt', () => {
  const out = reconcileFailedTurn([user('1', 'q')], { route: 'continue', error: 'boom', partial: '', model: 'm1' })
  assert.equal(out.length, 2)
  assert.deepEqual(out[1]!.error, { message: 'boom', retry: { route: 'continue' } })
})

test('regenerate failed: the regenerated message is marked, the rest is untouched', () => {
  const list = [user('1', 'q'), asst('2', 'old answer')]
  const out = reconcileFailedTurn(list, { route: 'regenerate', messageId: '2', error: 'boom' })
  assert.deepEqual(out[0], list[0])
  assert.deepEqual(out[1], { ...list[1], error: { message: 'boom', retry: { route: 'regenerate', messageId: '2' } } })
  assert.deepEqual(reconcileFailedTurn(list, { route: 'regenerate', messageId: '404', error: 'boom' }), list)
})

test('retryPlan: a local failed send drops the pair and resends the prompt with its files', () => {
  const files = [{ name: 'a.csv' }] as File[] // a test double: only the name is read
  const list = reconcileFailedTurn([user('1', 'hi')], { route: 'send', prompt: 'again', files, error: 'x', model: 'm' })
  const plan = retryPlan(list, 2)
  assert.deepEqual(plan, { route: 'send', prompt: 'again', files, keep: 1 })
})

test('retryPlan: a stored prompt without answer continues; a stored answer regenerates', () => {
  const afterStoredPrompt = reconcileFailedTurn([user('1', 'q')], { route: 'send', prompt: 'q', error: 'x', model: 'm' })
  assert.deepEqual(retryPlan(afterStoredPrompt, 1), { route: 'continue', keep: 1 })
  const regen = reconcileFailedTurn([user('1', 'q'), asst('2', 'a')], { route: 'regenerate', messageId: '2', error: 'x' })
  assert.deepEqual(retryPlan(regen, 1), { route: 'regenerate', messageId: '2' })
})

test('retryPlan: a row without an error has nothing to retry', () => {
  assert.equal(retryPlan([user('1', 'q'), asst('2', 'a')], 1), null)
  assert.equal(retryPlan([], 0), null)
})

test('a repeated prompt that failed before it was stored does not mark the previous answer', () => {
  const before = [user('1', 'ok'), asst('2', 'good answer')]
  const out = reconcileFailedTurn(before, { route: 'send', prompt: 'ok', error: 'x', model: 'm', knownIds: ['1', '2'] })
  assert.deepEqual(out[1], before[1], 'the old answer is untouched')
  assert.deepEqual(out.slice(2).map((r) => [r.role, r.content, !!r.local]), [['user', 'ok', true], ['assistant', '', true]])
  assert.equal(out[3]!.error!.retry!.route, 'send')
})

test('a repeated prompt after an unanswered stored one gets its own local row', () => {
  const out = reconcileFailedTurn([user('1', 'ok')], { route: 'send', prompt: 'ok', error: 'x', model: 'm', knownIds: ['1'] })
  assert.deepEqual(out.map((r) => [r.id, r.role, r.content]), [['1', 'user', 'ok'], [undefined, 'user', 'ok'], [undefined, 'assistant', '']])
})

test('the text streamed before a failure is kept in the error row', () => {
  const out = reconcileFailedTurn([], { route: 'send', prompt: 'q', error: 'reset', partial: 'Half of it', model: 'm' })
  assert.equal(out[1]!.content, 'Half of it')
})

test('stripNotices removes the inline ⚠️ notices and keeps the answer', () => {
  assert.equal(stripNotices('Half an answer\n\n⚠️ truncated'), 'Half an answer')
  assert.equal(stripNotices('⚠️ boom'), '')
  assert.equal(stripNotices('plain'), 'plain')
})

test('a notice event shows inline (ℹ️) in the live answer and is not a failure', () => {
  const x = harness()
  x.h({ type: 'token', value: 'Aqui está.' })
  x.h({ type: 'notice', code: 'image_model_fallback', message: 'ℹ️ The image model A is no longer available; I used B.' })
  x.h.finalize()
  assert.equal(x.msg.content, 'Aqui está.\n\nℹ️ The image model A is no longer available; I used B.')
  assert.deepEqual(x.h.streamErrors, [])
  assert.deepEqual(x.calls.errors, [])
  assert.equal(detectTurnFailure({ streamErrors: x.h.streamErrors, text: x.msg.content }), null)
})

// versioning-v4: the artifact frames of the turn reach the studios as window events, and a refused edit shows once under the answer until the stored content replaces it.
test('artifact_phase and artifact_version are handed to the studios as window events; blocks clears the live refusals', async () => {
  const seen: Array<{ name: string; detail: unknown }> = []
  const w = new EventTarget()
  ;(globalThis as { window?: unknown }).window = w
  for (const name of ['prism:artifact-phase', 'prism:artifact-version']) w.addEventListener(name, (e) => seen.push({ name, detail: (e as CustomEvent).detail }))
  try {
    const x = harness()
    x.h({ type: 'artifact_phase', artifactKind: 'deck', artifactId: 42, phase: 'generating' })
    x.h({ type: 'artifact_version', artifactKind: 'deck', artifactId: 42, versionNo: 5, source: 'chat_edit' })
    assert.deepEqual(seen.map((s) => s.name), ['prism:artifact-phase', 'prism:artifact-version'])
    assert.deepEqual(seen[0]!.detail, { artifactKind: 'deck', artifactId: 42, phase: 'generating', versionNo: undefined })
    assert.deepEqual(seen[1]!.detail, { artifactKind: 'deck', artifactId: 42, versionNo: 5, source: 'chat_edit' })
    // a refusal: once per artifact (the stream may repeat it), then the stored content replaces the live element
    x.h({ type: 'artifact_edit_refused', artifactKind: 'deck', artifactId: 42, reason: 'busy', phase: 'reviewing', retryAfterMs: 5000 })
    x.h({ type: 'artifact_edit_refused', artifactKind: 'deck', artifactId: 42, reason: 'busy', phase: 'reviewing', retryAfterMs: 5000 })
    x.h({ type: 'artifact_edit_refused', artifactKind: 'document', artifactId: 7, reason: 'read_only' })
    assert.deepEqual(x.msg.refusals?.map((r) => `${r.artifactKind}:${r.artifactId}:${r.reason}`), ['deck:42:busy', 'document:7:read_only'])
    assert.equal(x.msg.refusals?.[0]?.phase, 'reviewing')
    x.h({ type: 'blocks', content: 'stored answer with the notice', blocks: [] })
    assert.equal(x.msg.refusals, undefined)
    assert.equal(x.msg.content, 'stored answer with the notice')
  } finally {
    delete (globalThis as { window?: unknown }).window
  }
})

test('the artifact frames are inert without a window (the stream handler also runs in tests and workers)', () => {
  const x = harness()
  assert.doesNotThrow(() => x.h({ type: 'artifact_phase', artifactKind: 'deck', artifactId: 1, phase: 'idle' }))
})

// B31-4: an archive refusal arrives as an SSE error whose text is a code; the bubble shows copy, the failure detector still sees the code
test('a zip refusal code is shown as its copy, and streamErrors keeps the code', () => {
  let msg: ChatMessage = { role: 'assistant', content: '' }
  const seen: string[] = []
  const h = makeSSEHandler({
    setTarget: (p) => {
      msg = typeof p === 'function' ? p(msg) : { ...msg, ...p }
    },
    accRef: { value: '' },
    onError: (e) => seen.push(e),
    setDeckStudioId: () => {},
    setStreamingDeck: () => {},
    errorText: (e) => (e === 'zip_bomb' ? 'This ZIP expands far beyond its size' : e),
  })
  h({ type: 'error', error: 'zip_bomb', code: 'zip_bomb' })
  assert.match(msg.content, /This ZIP expands far beyond its size/)
  assert.doesNotMatch(msg.content, /zip_bomb/)
  assert.deepEqual(h.streamErrors, ['zip_bomb'])
  assert.deepEqual(seen, ['zip_bomb'])
})

test('deck_slide_delta builds the live view per slide; the finished slide replaces it; a replay from zero rebuilds it', () => {
  const run = () => {
    let deck: any = null
    const h = makeSSEHandler({
      setTarget: () => {},
      accRef: { value: '' },
      setDeckStudioId: () => {},
      setStreamingDeck: (v: any) => {
        deck = typeof v === 'function' ? v(deck) : v
      },
    })
    return { h, get deck() { return deck } }
  }
  const events = [
    { type: 'deck_stream_start', title: 'T', total: 2 },
    { type: 'deck_slide_delta', index: 0, attempt: 0, chunk: '<section><h2>Olá' },
    { type: 'deck_slide_delta', index: 0, attempt: 0, chunk: '</h2>' },
    { type: 'deck_slide_delta', index: 1, attempt: 0, chunk: '<section>B' },
  ]
  const a = run()
  for (const e of events) a.h(e as any)
  assert.deepEqual(a.deck.live, { 0: '<section><h2>Olá</h2>', 1: '<section>B' })
  assert.equal(a.deck.streaming, true)
  const b = run() // a re-attach replays the persisted frames from the start
  for (const e of events) b.h(e as any)
  assert.deepEqual(b.deck.live, a.deck.live)
  a.h({ type: 'deck_slide', index: 0, html: '<section><h2>Olá</h2></section>' } as any)
  assert.deepEqual(a.deck.live, { 1: '<section>B' }, 'the finished slide drops its live copy')
  assert.equal(a.deck.slides[0], '<section><h2>Olá</h2></section>')
})

// smooth-stream: the handler paints through the pacer
test('a burst is revealed over several frames, a tool call and the end of the turn reveal the rest at once', () => {
  const x = harness()
  const burst = 'palavra '.repeat(50).trim() // 399 chars
  x.h({ type: 'token', value: burst })
  const t0 = performance.now()
  let clock = t0
  const nowMock = mock.method(performance, 'now', () => clock)
  const seen: number[] = []
  try {
    for (let i = 0; i < 3; i++) {
      clock = t0 + 16 * i
      const f = frames
      frames = []
      f.forEach((cb) => cb(clock))
      seen.push(x.msg.content.length)
    }
  } finally {
    nowMock.mock.restore()
  }
  assert.ok(seen[0]! > 0 && seen[0]! < 399, `first frame shows part of the burst (${seen[0]})`)
  assert.ok(seen[2]! > seen[0]!, 'it keeps growing')
  x.h({ type: 'tool_call', id: 't1', name: 'genie', label: 'Genie', args: {} })
  assert.equal(x.msg.content, burst + '\n\n{{toolcall:t1}}\n\n', 'a sequence point reveals everything')
  x.h({ type: 'token', value: ' mais' })
  x.h.finalize()
  assert.equal(x.msg.content, burst + '\n\n{{toolcall:t1}}\n\n mais')
})

test('a replayed stretch is shown at its next frame; Stop freezes what is shown', () => {
  const x = harness()
  x.h.markReplay()
  x.h({ type: 'token', value: 'x'.repeat(2000) })
  flushFrame()
  assert.equal(x.msg.content.length, 2000)
  const live = harness()
  live.h({ type: 'token', value: 'y'.repeat(300) })
  flushFrame()
  const was = live.msg.content.length
  live.h.freeze()
  live.h({ type: 'token', value: 'z'.repeat(300) })
  flushFrame()
  assert.equal(live.msg.content.length, was)
  assert.equal(frames.length, 0)
  live.h.finalize() // after Stop the end of the turn does not type out the buffer either: the reload brings what the server kept
  assert.equal(live.msg.content.length, was)
})

test('replay frames remain instant when replay delivery lasts longer than the replay window', () => {
  const originalNow = performance.now
  let now = 0
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now })
  try {
    const x = harness()
    x.h.markReplay()
    now = 501
    x.h({ type: 'token', value: 'replayed answer' })
    flushFrame()
    assert.equal(x.msg.content, 'replayed answer')
  } finally {
    Object.defineProperty(performance, 'now', { configurable: true, value: originalNow })
  }
})

test('after Stop, a sequence-point notice does not reveal buffered text before cancellation ends', () => {
  const x = harness()
  x.h({ type: 'token', value: 'buffered answer' })
  flushFrame()
  const shownAtStop = x.msg.content
  assert.ok(shownAtStop.length > 0 && shownAtStop.length < 'buffered answer'.length)
  x.h.freeze()
  x.h({ type: 'notice', message: 'late notice' })
  assert.ok(x.msg.content.startsWith(shownAtStop))
  assert.ok(x.msg.content.endsWith('late notice'))
  assert.ok(!x.msg.content.includes('buffered answer'))
})

test('a replay lasts until the server says it is over (replay_end), however long it takes; live tokens after it are paced again', () => {
  const x = harness()
  x.h.markReplay()
  x.h({ type: 'token', value: 'a'.repeat(200) })
  flushFrame()
  assert.equal(x.msg.content.length, 200)
  x.h({ type: 'token', value: 'b'.repeat(200) }) // still replaying (no clock involved)
  flushFrame()
  assert.equal(x.msg.content.length, 400)
  x.h({ type: 'replay_end' })
  x.h({ type: 'token', value: 'c'.repeat(300) })
  flushFrame()
  assert.ok(x.msg.content.length > 400 && x.msg.content.length < 700, 'live again: paced, not instant')
})

test('after Stop, an error and a tool marker also show themselves without the buffered answer; the server blocks then settle the text', () => {
  const x = harness()
  x.h({ type: 'token', value: 'buffered answer that is long enough to be cut' })
  flushFrame()
  const shown = x.msg.content
  x.h.freeze()
  x.h({ type: 'error', error: 'boom' })
  assert.ok(x.msg.content.startsWith(shown) && x.msg.content.includes('boom') && !x.msg.content.includes('long enough'))
  x.h({ type: 'blocks', content: 'the stored answer', blocks: [] } as never)
  assert.equal(x.msg.content, 'the stored answer')
  x.h.finalize()
  assert.equal(x.msg.content, 'the stored answer')
})
