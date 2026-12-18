// The generation contract matches the slide document v2 (design-slides §4.6): the DS stylesheet is loaded, and absolute positioning follows the DS's own specimens.
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDsStyleContract, SLIDE_MATERIALIZE_POLICY } from './deckHtmlPolicy.ts'

test('a design system with a stylesheet tells the model its classes are loaded and must not be re-declared', () => {
  const c = buildDsStyleContract({ primaryColor: '#123456', dsCss: '.card{padding:8px}', dsCards: [] })
  assert.match(c, /CSS do design system (está )?CARREGAD/i)
  assert.match(c, /não as redeclare|NÃO redeclare/i)
})

test('without a stylesheet the contract does not claim one is loaded', () => {
  assert.doesNotMatch(buildDsStyleContract({ primaryColor: '#123456', dsCards: [] }), /CARREGAD/i)
  assert.doesNotMatch(buildDsStyleContract({ primaryColor: '#123456', dsCss: null, dsCards: [] }), /CARREGAD/i)
})

test('absolute positioning is allowed only where the DS specimens use it, never for laying out content', () => {
  assert.doesNotMatch(SLIDE_MATERIALIZE_POLICY, /NUNCA use position:absolute/)
  assert.match(SLIDE_MATERIALIZE_POLICY, /position:absolute[^.]*(próprio exemplo|exemplo do design system|moldura|rodapé)/i)
  assert.match(SLIDE_MATERIALIZE_POLICY, /FLUI/)
})
