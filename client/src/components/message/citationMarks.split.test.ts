// P9: while a turn streams, a partly received citation / uncertainty mark never shows as raw syntax, at any
// split of the stream: every character offset of a fixture with S-marks and u-marks (live and canonical), and
// every UTF-8 byte offset (a multi-byte character cut in two reaches the client through a streaming decoder).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { holdBackPartialMark, visibleText, liveNumbers, uncItemsFromBlocks, type ClientSource, type CitationCtx } from './citationMarks.ts'

const FIXTURE = 'A margem caiu 3,3 p.p.[[S1]] O frete pesou — água.[[S2,S1]] Restam [[?u1|0,2 p.p.]] sem explicação.[[ S3 , S1 ]] Fim [[S9]]'
const CANON = 'A margem caiu 3,3 p.p.{{cite:1}} O frete pesou — água.{{cite:2,1}} Restam {{unc:u1|0,2 p.p.}} sem explicação.'
const RAW_SYNTAX = /\[\[|\]\]|\[\?|\{\{|\}\}|\[$|\{$/

const sources: ClientSource[] = [1, 2, 3].map((n) => ({ id: `S${n}`, n: null, kind: 'web', title: `fonte ${n}` }))
const unc = uncItemsFromBlocks([{ type: 'uncertainty', items: [{ id: 'u1', label: 'l', reason: 'r', confidence: 'low' }] }])
const shown = (text: string): string => visibleText(text, { sources, numbers: liveNumbers(text, sources), unc } as CitationCtx, true)

test('the hold-back shows no raw marker syntax at any character offset of the fixtures', () => {
  for (const f of [FIXTURE, CANON]) {
    for (let i = 0; i <= f.length; i++) assert.doesNotMatch(shown(f.slice(0, i)), RAW_SYNTAX, `offset ${i}: ${JSON.stringify(f.slice(0, i).slice(-14))}`)
  }
})

test('the text shown only grows: a longer prefix never takes back what a shorter one showed', () => {
  let prev = ''
  for (let i = 0; i <= FIXTURE.length; i++) {
    const now = shown(FIXTURE.slice(0, i))
    assert.ok(now.startsWith(prev.replace(/⟨\d+⟩$/, '')), `offset ${i}: ${JSON.stringify(prev.slice(-12))} -> ${JSON.stringify(now.slice(-12))}`)
    prev = now
  }
})

test('every UTF-8 byte split, decoded as the client does (streaming TextDecoder), shows no raw marker syntax', () => {
  const bytes = new TextEncoder().encode(FIXTURE)
  assert.ok(bytes.length > FIXTURE.length, 'the fixture has multi-byte characters')
  for (let i = 0; i <= bytes.length; i++) {
    const dec = new TextDecoder()
    const text = dec.decode(bytes.slice(0, i), { stream: true })
    assert.doesNotMatch(text, /�/, `byte ${i}: a split character is held by the decoder, never replaced`)
    assert.doesNotMatch(shown(text), RAW_SYNTAX, `byte ${i}`)
  }
})

test('adjacent ids without a comma cannot become a mark: the tail is shown, not held for the rest of the stream', () => {
  for (const tail of ['[[S1S', '[[S1S1', '[[S1 S2', '[[S1S1]', '[[S1,S2S']) {
    const text = `Answer ${tail}`
    assert.equal(holdBackPartialMark(text), text, tail)
  }
  assert.equal(holdBackPartialMark('Answer [[S1,'), 'Answer ')
  assert.equal(holdBackPartialMark('Answer [[S1, S'), 'Answer ')
  assert.equal(holdBackPartialMark('Answer [[S1 ]'), 'Answer ')
})

test('a very long malformed adjacent-id tail is not withheld as a partial citation', () => {
  const input = `Answer [[${'S1'.repeat(40)}`
  assert.equal(holdBackPartialMark(input), input)
})
