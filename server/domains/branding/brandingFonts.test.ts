import test from 'node:test'
import assert from 'node:assert/strict'
import { brandFontFile, brandFontsCss, clearBrandFontCache, curatedFontFamilies } from './brandingFonts.ts'
import { DEFAULT_BRANDING, deriveThemeVars, normalizeBranding } from '../../../shared/branding.ts'

const GOOGLE_CSS = `/* latin */
@font-face {
  font-family: 'Playfair Display';
  font-style: normal;
  font-weight: 600;
  font-display: swap;
  src: url(https://fonts.gstatic.com/s/playfairdisplay/v37/nuFiD-vYSZviVYUb_rj3ij__anPXDTzYgA.woff2) format('woff2');
}
@import url(https://evil.example.com/x.css);
@font-face { font-family: 'X'; src: url(https://evil.example.com/a.woff2) format('woff2'); }`

function fakeFetcher(calls: string[]) {
  return (async (url: string | URL) => {
    const s = String(url)
    calls.push(s)
    if (s.startsWith('https://fonts.googleapis.com/css2?')) return { status: 200, headers: {}, body: Buffer.from(GOOGLE_CSS), url: s }
    if (s.startsWith('https://fonts.gstatic.com/')) return { status: 200, headers: {}, body: Buffer.from('wOF2-bytes'), url: s }
    return { status: 404, headers: {}, body: Buffer.alloc(0), url: s }
  }) as never
}

test('curatedFontFamilies keeps only curated fonts that need a download', () => {
  assert.deepEqual(curatedFontFamilies(['Playfair Display', 'IBM Plex Sans']), ['Playfair Display'])
  assert.deepEqual(curatedFontFamilies('DM Sans'), ['DM Sans'])
  assert.deepEqual(curatedFontFamilies(['Comic Sans', 'https://evil.example.com', '', 42]), [])
  assert.deepEqual(curatedFontFamilies(['Lato', 'lato', 'Poppins', 'Lora']), ['Lato', 'Poppins'])
  assert.deepEqual(curatedFontFamilies(undefined), [])
})

test('brandFontsCss rewrites font files to the same-origin proxy and drops anything else', async () => {
  clearBrandFontCache()
  const calls: string[] = []
  const css = await brandFontsCss(['Playfair Display'], fakeFetcher(calls))
  assert.ok(calls[0]!.includes('family=Playfair+Display'))
  assert.match(css, /url\(\/api\/branding\/fonts\/s\/playfairdisplay\/v37\/nuFiD-vYSZviVYUb_rj3ij__anPXDTzYgA\.woff2\)/)
  assert.doesNotMatch(css, /fonts\.gstatic\.com|evil\.example\.com|@import/)
  // cached: a second request does not hit the network
  await brandFontsCss(['Playfair Display'], fakeFetcher(calls))
  assert.equal(calls.length, 1)
  assert.equal(await brandFontsCss([], fakeFetcher(calls)), '')
})

test('brandFontFile only proxies fonts.gstatic.com woff2 paths', async () => {
  clearBrandFontCache()
  const calls: string[] = []
  const ok = await brandFontFile('s/playfairdisplay/v37/abc_DEF-1.woff2', fakeFetcher(calls))
  assert.equal(ok?.toString(), 'wOF2-bytes')
  assert.deepEqual(calls, ['https://fonts.gstatic.com/s/playfairdisplay/v37/abc_DEF-1.woff2'])
  for (const bad of ['s/x/v1/../../etc/passwd', 's/x/v1/a.css', '../s/x/v1/a.woff2', 's/x/1/a.woff2', 'https://evil.example.com/a.woff2']) {
    assert.equal(await brandFontFile(bad, fakeFetcher(calls)), null, bad)
  }
  assert.equal(calls.length, 1)
})

test('brand theme drives the revamp action tokens and leaves them alone when off', () => {
  const on = normalizeBranding({ enabled: true, accentColor: '#EB6619' })
  for (const mode of ['light', 'dark'] as const) {
    const { vars } = deriveThemeVars(on, mode)
    assert.equal(vars['--action'], vars['--accent-strong'])
    assert.equal(vars['--on-action'], vars['--on-accent'])
    assert.equal(vars['--raised'], undefined, 'surfaces untouched without overrides')
  }
  const surf = normalizeBranding({ enabled: true, accentColor: '#EB6619', lightSurfaces: { bg: '#FFF8F2' } })
  assert.equal(deriveThemeVars(surf, 'light').vars['--raised'], '#FFFFFF')
  assert.deepEqual(deriveThemeVars(DEFAULT_BRANDING, 'light').vars, {})
})
