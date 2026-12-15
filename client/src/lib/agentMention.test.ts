// agents-t5: the pure part of the composer's `@` mention (client/src/components/composer/AgentMention.tsx).
//   node --test client/src/lib/agentMention.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyMention, filterAgents, mentionQuery } from './agentMention.ts'

test('mentionQuery: an @ at the start or after whitespace, up to the caret; never inside a word or an e-mail', () => {
  assert.deepEqual(mentionQuery('@rel', 4), { start: 0, query: 'rel' })
  assert.deepEqual(mentionQuery('oi @', 4), { start: 3, query: '' })
  assert.deepEqual(mentionQuery('oi\n@ana x', 7), { start: 3, query: 'ana' })
  assert.equal(mentionQuery('a@example.com', 7), null)
  assert.equal(mentionQuery('oi @rel texto', 13), null, 'a space after the query closes it')
  assert.equal(mentionQuery('sem arroba', 5), null)
  assert.equal(mentionQuery('@' + 'x'.repeat(60), 61), null, 'a runaway query is not a mention')
})

test('filterAgents: name or description, case and accent insensitive, name matches first, capped', () => {
  const cards = [
    { key: 'studio:1', name: 'Relatório semanal', description: 'resume' },
    { key: 'studio:2', name: 'Outro', description: 'gera relatorio mensal' },
    { key: 'studio:3', name: 'Zzz', description: '' },
  ]
  assert.deepEqual(filterAgents(cards, 'RELATORIO').map((c) => c.key), ['studio:1', 'studio:2'])
  assert.deepEqual(filterAgents(cards, '').map((c) => c.key), ['studio:1', 'studio:2', 'studio:3'])
  assert.equal(filterAgents(Array.from({ length: 30 }, (_, i) => ({ key: `studio:${i + 1}`, name: `n${i}`, description: '' })), '').length, 8)
})

test('applyMention removes the @query text (the chip is state, not text) and puts the caret where it was', () => {
  assert.deepEqual(applyMention('oi @rel e mais', { start: 3, query: 'rel' }), { text: 'oi e mais', caret: 3 })
  assert.deepEqual(applyMention('@', { start: 0, query: '' }), { text: '', caret: 0 })
})
