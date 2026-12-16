// S3: the legacy logo pair (no curated marks) is picked by background luminance, and a DS with no
// logo drops `<img data-ds-logo>` instead of leaving an unresolved (broken_asset) image behind.
// Synthetic fixtures only: neutral colors, tiny fake data URLs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDeckAssetMap, resolveDeckAssets } from './deckPlaceholders.ts'

const WHITE = 'data:image/png;base64,WHITELOCKUP' // logoDataUrl: light lockup, for dark slides
const COLOR = 'data:image/png;base64,COLORLOCKUP' // logoLightDataUrl: colour lockup, for light slides
const LEGACY = { logoDataUrl: WHITE, logoLightDataUrl: COLOR, logoMarks: null, backgroundColor: '#0B1D26' }
const SLIDE = (bg: string) => `<section style="background:${bg}"><img data-ds-logo alt=""></section>`

test('legacy logos on a light slide background use the colour lockup', () => {
  const out = resolveDeckAssets(SLIDE('#F1ECE1'), buildDeckAssetMap(LEGACY))
  assert.match(out, /COLORLOCKUP/)
  assert.doesNotMatch(out, /WHITELOCKUP/)
})

test('legacy logos on a dark slide background use the white lockup', () => {
  const out = resolveDeckAssets(SLIDE('#0B1D26'), buildDeckAssetMap(LEGACY))
  assert.match(out, /WHITELOCKUP/)
  assert.doesNotMatch(out, /COLORLOCKUP/)
})

test('legacy logos follow a slide background token, then the template background', () => {
  const map = buildDeckAssetMap({ ...LEGACY, backgroundColor: '#F1ECE1', primaryColor: '#0B1D26' })
  assert.match(resolveDeckAssets(SLIDE('var(--primary)'), map), /WHITELOCKUP/)
  assert.match(resolveDeckAssets('<section><img data-ds-logo></section>', map), /COLORLOCKUP/)
})

test('a single legacy logo is used whatever the background', () => {
  const map = buildDeckAssetMap({ logoDataUrl: WHITE })
  assert.match(resolveDeckAssets(SLIDE('#F1ECE1'), map), /WHITELOCKUP/)
  const colorOnly = buildDeckAssetMap({ logoLightDataUrl: COLOR })
  assert.match(resolveDeckAssets(SLIDE('#0B1D26'), colorOnly), /COLORLOCKUP/)
})

test('a DS with no logo removes data-ds-logo: no <img>, so no broken_asset', () => {
  for (const map of [buildDeckAssetMap({ backgroundColor: '#FFFFFF' }), buildDeckAssetMap({ logoMarks: [] })]) {
    const out = resolveDeckAssets(`<section><h1>T</h1><img data-ds-logo alt="">${'<img data-ds-asset-id="x">'}</section>`, map)
    assert.doesNotMatch(out, /data-ds-logo/)
    assert.match(out, /<h1>T<\/h1>/)
    // the unrelated unresolved asset id is still marked (only the logo shorthand is dropped)
    assert.match(out, /data-ds-asset-id="x"[^>]*data-ds-missing|data-ds-missing[^>]*data-ds-asset-id="x"/)
  }
})

test('the editor (keepMarker) keeps the logo marker on a logo-less DS so the stored id survives', () => {
  const out = resolveDeckAssets(SLIDE('#FFFFFF'), buildDeckAssetMap({}), { keepMarker: true })
  assert.match(out, /data-ds-logo/)
})
