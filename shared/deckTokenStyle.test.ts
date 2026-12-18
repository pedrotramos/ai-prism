// buildDeckTokenStyle moved out of HtmlSlideFrame.tsx so the server composes the same token CSS the browser paints (design-charts §5.6).
//   node --test shared/deckTokenStyle.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDeckTokenStyle, deckTemplateKey } from './deckTokenStyle.ts'

const TPL = {
  primaryColor: '#112233',
  backgroundColor: '#fafafa',
  headingFont: 'Fraunces',
  palette: [{ varName: '--ink', value: '#000' }],
  fontAssets: [{ family: 'Fraunces', dataUrl: 'data:font/woff2;base64,AAAA', weight: 700 }],
}

test('no template, no CSS', () => {
  assert.equal(buildDeckTokenStyle(null), '')
})

test('tokens come from the palette and the brand fields, fonts from fontAssets', () => {
  const css = buildDeckTokenStyle(TPL)
  assert.match(css, /--ink:#000;/)
  assert.match(css, /--primary:#112233;/)
  assert.match(css, /--background:#fafafa;/)
  assert.match(css, /@font-face\{font-family:'Fraunces'/)
  assert.match(css, /--font-heading:'Fraunces'/)
})

test('fonts:false leaves the webfonts out and keeps every token (thumbnails)', () => {
  const css = buildDeckTokenStyle(TPL, { fonts: false })
  assert.equal(css.includes('@font-face'), false)
  assert.equal(css.includes('data:font'), false)
  assert.match(css, /--primary:#112233;/)
  assert.match(css, /--font-heading:'Fraunces'/)
})

test('deckTemplateKey follows the tokens, not the font payloads', () => {
  assert.equal(deckTemplateKey(null), '0')
  assert.equal(deckTemplateKey(TPL), deckTemplateKey({ ...TPL, fontAssets: [] }))
  assert.notEqual(deckTemplateKey(TPL), deckTemplateKey({ ...TPL, primaryColor: '#445566' }))
  assert.match(deckTemplateKey(TPL), /^[0-9a-z]{1,12}$/)
})
