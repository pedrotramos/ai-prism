// S3: the legacy logo pair (no curated marks) is picked by background luminance, and a DS with no
// logo drops `<img data-ds-logo>` instead of leaving an unresolved (broken_asset) image behind.
// Synthetic fixtures only: neutral colors, tiny fake data URLs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDeckAssetMap, canonicalizeAssetIds, resolveDeckAssets } from './deckPlaceholders.ts'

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
    assert.equal((out.match(/<img\b/g) || []).length, 1)
    assert.match(out, /data-ds-missing="1"/)
  }
})

test('the editor (keepMarker) keeps the logo marker on a logo-less DS so the stored id survives', () => {
  const out = resolveDeckAssets(SLIDE('#FFFFFF'), buildDeckAssetMap({}), { keepMarker: true })
  assert.match(out, /data-ds-logo/)
})

// ---- S4: a made-up asset id snaps to the real asset (label, then same kind + word overlap), else the <img> goes ----
// Synthetic DS: opaque ids with human labels, like an imported DS carries them.
const D = (n: string) => `data:image/png;base64,${n}`
const CANON_TEMPLATE = {
  iconAssets: [
    { id: 'icon_ds_1', kind: 'icon', label: 'Network', dataUrl: D('ICON_NETWORK') },
    { id: 'illustration_ds_4', kind: 'illustration', label: 'Illustration Network', dataUrl: D('ILL_NETWORK') },
    { id: 'illustration_ds_65', kind: 'illustration', label: 'Ilustração nodal 01', dataUrl: D('ILL_NODAL_01') },
    { id: 'illustration_ds_66', kind: 'illustration', label: 'Ilustração nodal 02', dataUrl: D('ILL_NODAL_02') },
    { id: 'image_ds_9', kind: 'image', label: 'Skyline', dataUrl: D('IMG_SKYLINE') },
    { id: 'wm_1', kind: 'watermark', label: 'Mark', dataUrl: D('WM') },
  ],
}
const img = (id: string, extra = '') => `<section><img data-ds-asset-id="${id}" style="width:300px"${extra}></section>`
const idOf = (html: string) => /data-ds-asset-id="([^"]*)"/.exec(html)?.[1]

test('S4: an exact id is left untouched', () => {
  assert.equal(canonicalizeAssetIds(img('illustration_ds_4'), CANON_TEMPLATE), img('illustration_ds_4'))
})

test('S4: the label written as the id snaps by slug (ctl case: "Illustration Network")', () => {
  for (const made of ['Illustration Network', 'illustration-network', 'ILLUSTRATION_NETWORK']) {
    assert.equal(idOf(canonicalizeAssetIds(img(made), CANON_TEMPLATE)), 'illustration_ds_4', made)
  }
})

test('S4: a semantic name snaps by kind + word overlap (ctl: network-motif)', () => {
  assert.equal(idOf(canonicalizeAssetIds(img('network-motif'), CANON_TEMPLATE)), 'illustration_ds_4')
  assert.equal(idOf(canonicalizeAssetIds(img('network'), CANON_TEMPLATE)), 'icon_ds_1', 'no kind word: the first listed asset with the overlap')
})

test('S4: ref pattern: a coral nodal id snaps to the first nodal illustration (ties go to the first listed)', () => {
  assert.equal(idOf(canonicalizeAssetIds(img('illustration-nodal-coral'), CANON_TEMPLATE)), 'illustration_ds_65')
})

test('S4: never matches across kinds', () => {
  // "skyline" is only an image; an illustration-kind id with that word must not take it
  assert.doesNotMatch(canonicalizeAssetIds(img('illustration-skyline'), CANON_TEMPLATE), /<img/)
  assert.equal(idOf(canonicalizeAssetIds(img('image-skyline'), CANON_TEMPLATE)), 'image_ds_9')
})

test('S4: no match removes the <img> and keeps the rest; watermarks are never a target', () => {
  const out = canonicalizeAssetIds('<section><h1>T</h1><img data-ds-asset-id="rocket-launch" alt="x"><p>p</p><img data-ds-asset-id="Mark"></section>', CANON_TEMPLATE)
  assert.equal(out, '<section><h1>T</h1><p>p</p></section>')
})

test('S4: attributes survive the rewrite; logo ids, data-ds-logo and a DS with no assets', () => {
  assert.match(canonicalizeAssetIds(img('Illustration Network', ' alt="a" class="art"'), CANON_TEMPLATE), /^<section><img data-ds-asset-id="illustration_ds_4" style="width:300px" alt="a" class="art"><\/section>$/)
  const withLogo = { ...CANON_TEMPLATE, logoDataUrl: D('L') }
  assert.equal(canonicalizeAssetIds('<img data-ds-logo><img data-ds-asset-id="logo">', withLogo), '<img data-ds-logo><img data-ds-asset-id="logo">')
  assert.doesNotMatch(canonicalizeAssetIds(img('anything'), {}), /<img/)
  assert.equal(canonicalizeAssetIds(img('anything'), null), '<section></section>')
  assert.equal(canonicalizeAssetIds('<p>no images</p>', CANON_TEMPLATE), '<p>no images</p>')
})

test('S4: idempotent, and the result resolves to real art', () => {
  const once = canonicalizeAssetIds(img('Illustration Network'), CANON_TEMPLATE)
  assert.equal(canonicalizeAssetIds(once, CANON_TEMPLATE), once)
  const resolved = resolveDeckAssets(once, buildDeckAssetMap(CANON_TEMPLATE))
  assert.match(resolved, /ILL_NETWORK/)
  assert.doesNotMatch(resolved, /data-ds-missing/)
})

test('S4: an explicit kind also constrains label-slug matches', () => {
  // an image whose label starts with the word "Illustration": the id names the illustration kind, so it must not take the image
  const t = { iconAssets: [{ id: 'image_ds_9', kind: 'image', label: 'Illustration Skyline', dataUrl: D('IMG_SKYLINE') }, { id: 'illustration_ds_5', kind: 'illustration', label: 'Dunes', dataUrl: D('ILL_DUNES') }] }
  assert.doesNotMatch(canonicalizeAssetIds(img('illustration-skyline'), t), /image_ds_9/)
  assert.doesNotMatch(canonicalizeAssetIds(img('Illustration Skyline'), t), /image_ds_9/)
  // without a kind word the label slug still matches
  assert.equal(idOf(canonicalizeAssetIds(img('skyline'), t)), 'image_ds_9')
  // the matching kind still takes it
  assert.equal(idOf(canonicalizeAssetIds(img('image-illustration-skyline'), t)), 'image_ds_9')
})
