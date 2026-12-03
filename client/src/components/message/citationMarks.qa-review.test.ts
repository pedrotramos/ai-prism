// QA C4 r1: the live hold-back follows the marker grammar, not a fixed length: a valid unfinished marker of
// any length the parser accepts (24 ids, value <= 40 characters) never shows raw syntax at any offset.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { holdBackPartialMark } from './citationMarks.ts'

const ids = Array.from({ length: 24 }, (_, i) => i + 1)

test('every partial live citation naming the 24 permitted sources stays hidden while streaming', () => {
  const marker = `[[${ids.map((n) => `S${n}`).join(',')}]]`
  for (let i = 0; i < marker.length; i++) {
    const partial = `Answer ${marker.slice(0, i)}`
    assert.doesNotMatch(holdBackPartialMark(partial), /\[\[|\]\]/, `offset ${i}`)
  }
})

test('every partial persisted citation naming the 24 permitted sources stays hidden while streaming', () => {
  const marker = `{{cite:${ids.join(',')}}}`
  for (let i = 0; i < marker.length; i++) {
    const partial = `Answer ${marker.slice(0, i)}`
    assert.doesNotMatch(holdBackPartialMark(partial), /\{\{|\}\}/, `offset ${i}`)
  }
})

test('every partial uncertainty mark, with the longest value the parser accepts, stays hidden', () => {
  const value = 'v'.repeat(40)
  for (const marker of [`[[?u12|${value}]]`, `{{unc:u12|${value}}}`, `[[ S1 , S2 ]]`]) {
    for (let i = 0; i < marker.length; i++) {
      assert.doesNotMatch(holdBackPartialMark(`Answer ${marker.slice(0, i)}`), /\[\[|\]\]|\{\{|\}\}/, `${marker} offset ${i}`)
    }
  }
})

test('prose that merely starts like a marker is not held back forever', () => {
  assert.equal(holdBackPartialMark('Veja [[nota de rodapé sobre o tema'), 'Veja [[nota de rodapé sobre o tema')
  assert.equal(holdBackPartialMark('Mapa {{ chave: valor'), 'Mapa {{ chave: valor')
})
