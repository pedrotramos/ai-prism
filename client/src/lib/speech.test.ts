// speechText: what is spoken (and captioned) never carries tool-call/block markers, citation chips or
// half-streamed `{{...` placeholders. Speech state: one message speaks at a time, a click on the speaking
// one stops it, and a cancelled read never chains into its next sentence.
import test, { before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

type Utt = { text: string; onstart?: () => void; onend?: () => void; onerror?: () => void; onboundary?: unknown }
const spoken: Utt[] = []
let cancels = 0
let m: any

before(async () => {
  const g = globalThis as any
  g.SpeechSynthesisUtterance = class {
    text: string
    constructor(t: string) {
      this.text = t
    }
  }
  g.window = {
    speechSynthesis: {
      getVoices: () => [],
      cancel: () => {
        cancels++
      },
      speak: (u: Utt) => spoken.push(u),
    },
  }
  m = await import('./speech.ts')
})
beforeEach(() => {
  spoken.length = 0
  cancels = 0
  m.stopSpeaking()
})

test('the exact caption from the bug report loses the tool-call marker', () => {
  const s = m.speechText('Vou buscar. {{toolcall:callae2a0a4cb88c4afda7cd45d23d740106}}. A busca indica que sim.')
  assert.doesNotMatch(s, /toolcall|\{\{|\}\}|callae2a/)
  assert.match(s, /A busca indica que sim/)
})

test('block markers, other placeholders, citation chips and prism-block fences are dropped', () => {
  const s = m.speechText('Veja {{block:3}} e {{whatever:x}} ok.\n\n```prism-block\n{"type":"chart"}\n```\n\nFim')
  assert.doesNotMatch(s, /block|whatever|\{|prism|chart/)
  assert.match(s, /Veja/)
  assert.match(s, /Fim/)
})

test('half-streamed markers are never spoken, whichever chunk the split lands on', () => {
  const full = 'Antes {{toolcall:callabc123}} depois'
  for (let i = 1; i < full.length; i++) {
    const s = m.speechText(full.slice(0, i))
    assert.doesNotMatch(s, /\{|toolcall|callabc|tool$/, `prefix ${i}: ${JSON.stringify(s)}`)
  }
  // the joined chunks equal the whole
  assert.equal(m.speechText('Antes {{tool' + 'call:callabc123}} depois'), m.speechText(full))
})

test('underscores inside words survive; emphasis markers go', () => {
  assert.equal(m.speechText('a coluna user_email e _ênfase_ e **forte**'), 'a coluna user_email e ênfase e forte')
})

test('markdown still reads as prose', () => {
  assert.equal(m.speechText('# Título\n\nUm [link](http://x) e `code`.'), 'Título. Um link e code.')
})

test('speak(id) publishes who is speaking; stop clears it', () => {
  const seen: Array<string | null> = []
  const un = m.subscribeSpeech(() => seen.push(m.getSpeakingId()))
  m.speak('Olá. Mundo.', { id: 'a' })
  assert.equal(m.getSpeakingId(), 'a')
  m.stopSpeaking()
  assert.equal(m.getSpeakingId(), null)
  un()
  assert.deepEqual(seen, ['a', null])
})

test('starting another message replaces the first; the first one ending later does not clear the second', () => {
  m.speak('Primeiro.', { id: 'a' })
  const first = spoken[0]!
  m.speak('Segundo.', { id: 'b' })
  assert.equal(m.getSpeakingId(), 'b')
  first.onend?.() // a late event of the cancelled utterance
  assert.equal(m.getSpeakingId(), 'b')
  assert.equal(spoken.length, 2, 'the cancelled read did not chain into more speech')
})

test('a stopped multi-sentence read does not continue with the next sentence', () => {
  m.speak('Um. Dois. Três.', { id: 'a' })
  const first = spoken[0]!
  m.stopSpeaking()
  first.onend?.()
  assert.equal(spoken.length, 1)
  assert.equal(m.getSpeakingId(), null)
})

test('natural end and error reset the state', () => {
  m.speak('Só uma.', { id: 'a' })
  spoken[0]!.onend?.()
  assert.equal(m.getSpeakingId(), null)
  m.speak('Outra.', { id: 'b' })
  spoken[1]!.onerror?.()
  assert.equal(m.getSpeakingId(), null)
})

test('toggleSpeak: first click speaks, second click on the same id stops (no restart)', () => {
  m.toggleSpeak('Olá.', { id: 'a' })
  assert.equal(m.getSpeakingId(), 'a')
  const n = spoken.length
  m.toggleSpeak('Olá.', { id: 'a' })
  assert.equal(m.getSpeakingId(), null)
  assert.equal(spoken.length, n)
})
