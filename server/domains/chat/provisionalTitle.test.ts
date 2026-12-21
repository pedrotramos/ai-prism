// The title a new chat gets the moment its first message is written (item 25):
// the first ~40 characters of the prompt, until the model's title replaces it.
//   node --test server/domains/chat/provisionalTitle.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { provisionalTitle, PROVISIONAL_TITLE_MAX } from './provisionalTitle.ts'

test('a short prompt is the title as is, whitespace collapsed', () => {
  assert.equal(provisionalTitle('  Resumo   das\nvendas\tde Q3 ', []), 'Resumo das vendas de Q3')
})

test('a long prompt is cut at a word boundary with an ellipsis, within the limit', () => {
  const t = provisionalTitle('Compare a receita por região do terceiro trimestre com o ano anterior e explique', [])
  assert.equal(t, 'Compare a receita por região do terceiro…')
  assert.ok(t.length <= PROVISIONAL_TITLE_MAX + 1)
})

test('one very long word is hard-cut', () => {
  const t = provisionalTitle('x'.repeat(100), [])
  assert.equal(t, 'x'.repeat(PROVISIONAL_TITLE_MAX) + '…')
})

test('a cut never leaves trailing punctuation before the ellipsis', () => {
  assert.equal(provisionalTitle('Explique, em detalhes, o que, de fato, acontece aqui ok', []), 'Explique, em detalhes, o que, de fato…')
})

test('attachments-only prompt uses the attachment names', () => {
  assert.equal(provisionalTitle('   ', ['q3.xlsx', 'notes.pdf']), 'q3.xlsx, notes.pdf')
})

test('nothing to go on keeps the default title', () => {
  assert.equal(provisionalTitle('', []), 'Nova conversa')
  assert.equal(provisionalTitle(undefined, undefined), 'Nova conversa')
})

test('a cut never leaves an unpaired surrogate from an emoji', () => {
  const t = provisionalTitle('a'.repeat(39) + '😀 beyond the limit', [])
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(t), 'no lone surrogate')
  assert.ok(Array.from(t).length <= PROVISIONAL_TITLE_MAX + 1)
  const t2 = provisionalTitle('😀'.repeat(60), [])
  assert.equal(t2, '😀'.repeat(PROVISIONAL_TITLE_MAX) + '…')
})

test('leading markdown markers are stripped; URLs and RTL are untouched', () => {
  assert.equal(provisionalTitle('# Resumo das vendas', []), 'Resumo das vendas')
  assert.equal(provisionalTitle('**Resumo** das vendas', []), 'Resumo das vendas')
  assert.equal(provisionalTitle('__Resumo__ das vendas', []), 'Resumo das vendas')
  assert.equal(provisionalTitle('> citação importante', []), 'citação importante')
  assert.equal(provisionalTitle('- primeiro item', []), 'primeiro item')
  assert.equal(provisionalTitle('1. primeiro item', []), 'primeiro item')
  assert.equal(provisionalTitle('```sql\nSELECT 1', []), 'SELECT 1')
  assert.equal(provisionalTitle('https://example.com/a-b', []), 'https://example.com/a-b')
  assert.equal(provisionalTitle('مرحبا بالعالم', []), 'مرحبا بالعالم')
})
