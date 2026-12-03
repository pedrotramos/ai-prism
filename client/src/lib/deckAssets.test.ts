import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveDeckAssets } from './deckAssets.ts'

const MAP = new Map([['illustration_1', 'data:image/png;base64,AAAA']])

test('a double-quoted data-ds-asset-id resolves', () => {
  assert.match(resolveDeckAssets('<img data-ds-asset-id="illustration_1" alt="">', MAP), /src="data:image\/png;base64,AAAA"/)
})

test('a single-quoted data-ds-asset-id resolves to the DS asset', () => {
  const out = resolveDeckAssets("<img data-ds-asset-id='illustration_1' alt=''>", MAP)
  assert.match(out, /src="data:image\/png;base64,AAAA"/)
  assert.doesNotMatch(out, /data-ds-missing/)
})

test('a single-quoted id with the marker kept keeps a well-formed marker', () => {
  assert.match(resolveDeckAssets("<img data-ds-asset-id='illustration_1'>", MAP, { keepMarker: true }), /data-ds-asset-id="illustration_1"/)
})

test('a single-quoted unknown id is marked missing, not left as a remote src', () => {
  assert.match(resolveDeckAssets("<img data-ds-asset-id='nope' src='https://evil.test/x.png'>", MAP), /data-ds-missing="1" src=""/)
})

test('a single-quoted data-ds-logo value resolves', () => {
  assert.match(resolveDeckAssets("<img data-ds-logo='x'>", new Map([['logo', 'data:image/png;base64,BBBB']])), /src="data:image\/png;base64,BBBB"/)
})

// ── ui-polish-r2 T2: marked logos + contrast-aware data-ds-logo ──────────────
import { buildDeckAssetMap } from './deckAssets.ts'

const LOGO_TPL: Parameters<typeof buildDeckAssetMap>[0] = {
  iconAssets: [{ id: 'icon_1', dataUrl: 'data:image/png;base64,ICON' }],
  logoDataUrl: 'data:image/png;base64,GUESS',
  logoMarks: [
    { id: 'logo:a1', assetId: 'a1', variant: 'color' as const, label: '', dataUrl: 'data:image/png;base64,COLOR' },
    { id: 'logo:a2', assetId: 'a2', variant: 'light' as const, label: '', dataUrl: 'data:image/png;base64,WHITE' },
  ],
}

test('the asset map exposes the marked logos by id and not the guessed one', () => {
  const map = buildDeckAssetMap(LOGO_TPL)
  assert.equal(map.get('logo:a1'), 'data:image/png;base64,COLOR')
  assert.equal(map.get('logo:a2'), 'data:image/png;base64,WHITE')
  assert.notEqual(map.get('logo'), 'data:image/png;base64,GUESS')
  assert.equal(map.get('icon_1'), 'data:image/png;base64,ICON')
})

test('a template without marks keeps the legacy logo ids', () => {
  const map = buildDeckAssetMap({ logoDataUrl: 'data:image/png;base64,W', logoLightDataUrl: 'data:image/png;base64,C' })
  assert.equal(map.get('logo'), 'data:image/png;base64,W')
  assert.equal(map.get('logo-light'), 'data:image/png;base64,C')
})

test('data-ds-logo picks the marked variant that contrasts with the slide background', () => {
  const map = buildDeckAssetMap(LOGO_TPL)
  const dark = resolveDeckAssets('<section style="background:#0B1D26"><img data-ds-logo></section>', map)
  assert.match(dark, /base64,WHITE/)
  const light = resolveDeckAssets('<section style="background:#FFFFFF"><img data-ds-logo></section>', map)
  assert.match(light, /base64,COLOR/)
  // an explicit bg from the caller (template background) wins when the slide declares none
  assert.match(resolveDeckAssets('<section><img data-ds-logo></section>', map, { bgHex: '#FFFFFF' }), /base64,COLOR/)
})

test('data-ds-logo follows a slide background token instead of the template background', () => {
  const map = buildDeckAssetMap({ ...LOGO_TPL, backgroundColor: '#FFFFFF', primaryColor: '#0B1D26' })
  const html = '<section style="background:var(--primary)"><img data-ds-logo></section>'
  // buildDeckTokenStyle maps --primary to #0B1D26; on that dark background, use the light/white mark.
  assert.match(resolveDeckAssets(html, map), /base64,WHITE/)
})

test('data-ds-logo resolves a var() fallback, a gradient first stop and rgb(); an unknown value falls back to the template background', () => {
  const map = buildDeckAssetMap({ ...LOGO_TPL, backgroundColor: '#FFFFFF', primaryColor: '#0B1D26' })
  const pick = (bg: string) => resolveDeckAssets(`<section style="background:${bg}"><img data-ds-logo></section>`, map)
  assert.match(pick('var(--missing, #0B1D26)'), /base64,WHITE/)
  assert.match(pick('linear-gradient(135deg, var(--primary) 0%, #fff 100%)'), /base64,WHITE/)
  assert.match(pick('rgb(10, 20, 30)'), /base64,WHITE/)
  assert.match(pick('var(--nope)'), /base64,COLOR/) // unknown token -> template background (white) -> colour
})
