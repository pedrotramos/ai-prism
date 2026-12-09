// Slide document v2 (design-slides §4.2): the DS stylesheet layer, and one token builder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildSlideDocument, buildDeckTokenStyle, slideDocVersionOf } from './slideDocument.ts'
import * as tokens from './deckTokenStyle.ts'

const tpl = { primaryColor: '#123456', dsCss: '.card{padding:8px}', dsCssHash: 'h1' }
const sec = '<section class="slide"><div class="card">x</div></section>'

test('there is one buildDeckTokenStyle: the document module re-exports the token module\'s', () => {
  assert.equal(buildDeckTokenStyle, tokens.buildDeckTokenStyle)
})

test('v2 puts the DS css in @layer ds, after the tokens and before the unlayered stage rules', () => {
  const doc = buildSlideDocument(sec, tpl, { version: 2, mode: 'view' })
  const tok = doc.indexOf('data-ds-tokens')
  const layer = doc.indexOf('@layer ds{.card{padding:8px}}')
  const stage = doc.indexOf('section.slide,section{box-sizing:border-box;')
  assert.ok(tok >= 0 && layer > tok && stage > layer, `${tok} ${layer} ${stage}`)
})

test('v1 ignores dsCss: byte-identical to the same template without it', () => {
  const a = buildSlideDocument(sec, tpl, { version: 1, mode: 'view' })
  const b = buildSlideDocument(sec, { primaryColor: '#123456' }, { version: 1, mode: 'view' })
  assert.equal(a, b)
  assert.doesNotMatch(a, /@layer/)
})

test('v2 without a stylesheet adds nothing', () => {
  const a = buildSlideDocument(sec, { primaryColor: '#123456' }, { version: 2, mode: 'view' })
  assert.doesNotMatch(a, /@layer/)
})

test('v2 carries the layer in every mode (view, edit, export, live, check)', () => {
  for (const mode of ['view', 'edit', 'export', 'live', 'check'] as const) {
    assert.match(buildSlideDocument(sec, tpl, { version: 2, mode }), /@layer ds\{\.card\{padding:8px\}\}/, mode)
  }
})

test('a stylesheet cannot close its own style element', () => {
  const doc = buildSlideDocument(sec, { ...tpl, dsCss: '.a{color:red}</style><script>1</script>' }, { version: 2, mode: 'view' })
  assert.doesNotMatch(doc, /<script>1/)
})

test('slideDocVersionOf: absent or unknown is 1, only 2 is 2', () => {
  assert.equal(slideDocVersionOf({ docVersion: 2 }), 2)
  assert.equal(slideDocVersionOf({ docVersion: 1 }), 1)
  assert.equal(slideDocVersionOf({}), 1)
  assert.equal(slideDocVersionOf(null), 1)
})

test('a stylesheet with an unbalanced brace (it could close @layer early) is not loaded', () => {
  for (const dsCss of ['.a{color:red}}.b{width:1px}', '.a{color:red', '}@layer x{', '.a{content:"}"}}']) {
    const doc = buildSlideDocument(sec, { ...tpl, dsCss }, { version: 2, mode: 'view' })
    assert.doesNotMatch(doc, /@layer ds/, dsCss)
  }
  // a brace inside a string or a comment is not structure
  const ok = buildSlideDocument(sec, { ...tpl, dsCss: '.a::before{content:"}"}/* } */.b{color:red}' }, { version: 2, mode: 'view' })
  assert.match(ok, /@layer ds\{/)
})

test('deckDocVersion reads a deck as the app holds it: meta spread on the deck, or nested under meta (a version)', async () => {
  const { deckDocVersion } = await import('./slideDocument.ts')
  assert.equal(deckDocVersion({ docVersion: 2 }), 2)
  assert.equal(deckDocVersion({ meta: { docVersion: 2 } }), 2)
  assert.equal(deckDocVersion({ docVersion: 1, meta: { docVersion: 2 } }), 1)
  assert.equal(deckDocVersion({}), 1)
  assert.equal(deckDocVersion(undefined), 1)
})
