import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_BRANDING,
  brandFontsHref,
  brandSidebarLabel,
  buildGoogleFontsUrl,
  localizeAiWord,
  deriveThemeVars,
  matchCuratedFont,
  normalizeBranding,
  redactSourceUrl,
  pickBrandLogo,
  sanitizeImageDataUrl,
  sanitizeSvgMarkup,
  svgToDataUrl,
  validateBrandingPayload,
} from './branding.ts'

test('WCAG AA contrast holds across diverse brand colors in both light and dark modes', () => {
  const brandColors = [
    '#1B232B', // Fast Shop charcoal
    '#F37021', // Natura warm orange
    '#FF6B00', // Assaí vibrant orange
    '#FFD100', // Bright yellow
    '#0052CC', // Royal blue
    '#0F766E', // Emerald
    '#FF3621', // Databricks lava
    '#7C3AED', // Vivid violet
    '#E11D48', // Crimson
    '#00E5FF', // Bright cyan
  ]

  for (const hex of brandColors) {
    const branding = normalizeBranding({
      enabled: true,
      accentColor: hex,
      buttonRadius: 'pill',
    })
    for (const mode of ['light', 'dark'] as const) {
      const { vars, contrast } = deriveThemeVars(branding, mode)
      assert.ok(vars['--accent-strong'], `${hex} ${mode} defines --accent-strong`)
      assert.ok(vars['--on-accent'], `${hex} ${mode} defines --on-accent`)
      assert.ok(vars['--accent-text'], `${hex} ${mode} defines --accent-text`)
      assert.ok(contrast.ctaRatio >= 4.5, `${hex} ${mode} CTA contrast ${contrast.ctaRatio} < 4.5`)
      assert.ok(contrast.ctaHoverRatio >= 4.5, `${hex} ${mode} CTA hover contrast ${contrast.ctaHoverRatio} < 4.5`)
      assert.ok(contrast.accentTextRatio >= 4.5, `${hex} ${mode} accent-text contrast ${contrast.accentTextRatio} < 4.5`)
    }
  }
})

test('disabled branding emits no CSS overrides', () => {
  const { vars } = deriveThemeVars(DEFAULT_BRANDING, 'dark')
  assert.deepEqual(vars, {})
})

test('SVG sanitizer strips scripts, event handlers, foreignObject, and remote urls', () => {
  const dirty = `
    <svg viewBox="0 0 100 100" onload="alert(1)">
      <script>alert("xss")</script>
      <style>@import url("https://evil.test/x.css"); .a { fill: url(https://evil.test/g); }</style>
      <foreignObject width="10" height="10"><div>bad</div></foreignObject>
      <a xlink:href="javascript:alert(2)"><rect width="50" height="50" onclick="evil()" fill="#F37021"/></a>
    </svg>
  `
  const clean = sanitizeSvgMarkup(dirty)
  assert.ok(clean)
  assert.ok(clean.includes('xmlns="http://www.w3.org/2000/svg"'))
  assert.ok(!/script/i.test(clean))
  assert.ok(!/onload|onclick/i.test(clean))
  assert.ok(!/foreignObject/i.test(clean))
  assert.ok(!/javascript:/i.test(clean))
  assert.ok(!/@import/i.test(clean))
  assert.ok(!/evil\.test/i.test(clean))

  const dataUrl = svgToDataUrl(dirty)
  assert.ok(dataUrl?.startsWith('data:image/svg+xml;base64,'))
  assert.equal(sanitizeImageDataUrl('data:text/html;base64,PHNjcmlwdD4='), undefined)
  assert.equal(sanitizeImageDataUrl('https://evil.test/logo.png'), undefined)
})

test('validateBrandingPayload rejects invalid colors, themes, and oversized/malformed logos', () => {
  assert.ok(validateBrandingPayload({ accentColor: 'red' }).error)
  assert.ok(validateBrandingPayload({ defaultTheme: 'neon' }).error)
  assert.ok(validateBrandingPayload({ buttonRadius: 'oval' }).error)
  assert.ok(validateBrandingPayload({ logoLight: 'https://example.com/logo.png' }).error)
  assert.ok(validateBrandingPayload({ lightSurfaces: { bg: 'not-hex' } }).error)

  const ok = validateBrandingPayload({
    enabled: true,
    appName: 'Natura IA',
    accentColor: '#f37021',
    defaultTheme: 'light',
    buttonRadius: 'pill',
    headingFont: 'Plus Jakarta Sans',
    bodyFont: 'Inter',
    logoLight: 'data:image/png;base64,iVBORw0KGgo=',
  })
  assert.ok(ok.branding)
  assert.equal(ok.branding.accentColor, '#F37021')
  assert.equal(ok.branding.appName, 'Natura IA')
})

test('matchCuratedFont and buildGoogleFontsUrl map external stacks cleanly', () => {
  assert.equal(matchCuratedFont('"Playfair Display", Georgia, serif'), 'Playfair Display')
  assert.equal(matchCuratedFont('Proxima Nova, sans-serif'), 'DM Sans')
  assert.equal(matchCuratedFont('Poppins, Arial'), 'Poppins')
  // IBM Plex ships with the app: nothing to download; everything else goes through the same-origin proxy
  assert.equal(matchCuratedFont('"IBM Plex Sans", sans-serif'), 'IBM Plex Sans')
  assert.equal(matchCuratedFont('IBM Plex Serif'), 'IBM Plex Serif')
  assert.equal(buildGoogleFontsUrl('IBM Plex Sans', 'IBM Plex Serif'), null)
  assert.equal(brandFontsHref('IBM Plex Sans', 'IBM Plex Sans'), null)
  assert.equal(brandFontsHref('Playfair Display', 'IBM Plex Sans'), '/api/branding/fonts.css?f=Playfair%20Display')
  assert.ok(buildGoogleFontsUrl('Inter', 'Inter')?.includes('family=Inter'))
  const url = buildGoogleFontsUrl('Playfair Display', 'DM Sans')
  assert.ok(url?.includes('Playfair+Display'))
  assert.ok(url?.includes('DM+Sans'))
})

test('pickBrandLogo falls back cleanly across light/dark and slot variants', () => {
  const b = normalizeBranding({
    enabled: true,
    logoLight: 'data:image/png;base64,AAAA',
    logoDark: 'data:image/png;base64,BBBB',
    heroLogoLight: 'data:image/png;base64,CCCC',
  })
  assert.equal(pickBrandLogo(b, 'sidebar', 'light'), 'data:image/png;base64,AAAA')
  assert.equal(pickBrandLogo(b, 'sidebar', 'dark'), 'data:image/png;base64,BBBB')
  assert.equal(pickBrandLogo(b, 'hero', 'light'), 'data:image/png;base64,CCCC')
  assert.equal(pickBrandLogo(b, 'hero', 'dark'), 'data:image/png;base64,BBBB')
  assert.equal(pickBrandLogo(b, 'favicon', 'light'), 'data:image/png;base64,AAAA')
})

test('the AI word follows the user language; an empty sidebar label shows it next to a brand logo', () => {
  assert.equal(localizeAiWord('IA', 'AI'), 'AI')
  assert.equal(localizeAiWord('ai', 'IA'), 'IA')
  assert.equal(localizeAiWord('Natura IA', 'AI'), 'Natura AI')
  assert.equal(localizeAiWord('Fast Shop AI', 'IA'), 'Fast Shop IA')
  assert.equal(localizeAiWord('Via Varejo', 'AI'), 'Via Varejo', 'only a whole trailing word')
  assert.equal(localizeAiWord('Assistente Natura', 'AI'), 'Assistente Natura')
  assert.equal(localizeAiWord('', 'AI'), '')

  const b = normalizeBranding({ enabled: true, appName: 'Natura IA', sidebarTitle: '' })
  assert.equal(brandSidebarLabel(b, true, 'AI'), 'AI', 'empty label + logo: the AI word')
  assert.equal(brandSidebarLabel(b, true, 'IA'), 'IA')
  assert.equal(brandSidebarLabel(b, false, 'AI'), 'Natura AI', 'empty label, no logo: the app name')
  assert.equal(brandSidebarLabel({ ...b, sidebarTitle: 'IA' }, true, 'AI'), 'AI', 'a saved "IA" is translated too')
  assert.equal(brandSidebarLabel({ ...b, sidebarTitle: 'Beleza' }, true, 'AI'), 'Beleza')
  assert.equal(brandSidebarLabel({ ...b, enabled: false }, true, 'AI'), '')
})

test('branding provenance drops URL query, fragment and userinfo before persistence', () => {
  const result = validateBrandingPayload({
    enabled: true,
    sourceUrl: 'https://user:pw@brand.example/path/x?access_token=secret#fragment',
  })
  assert.equal(result.error, undefined)
  assert.equal(result.branding?.sourceUrl, 'https://brand.example/path/x')
  assert.doesNotMatch(JSON.stringify(result.branding), /access_token|secret|user:pw/)
  assert.equal(redactSourceUrl('https://brand.example/?a=1#b'), 'https://brand.example/')
  assert.equal(redactSourceUrl('not a url'), undefined)
})

test('SVG sanitizer drops external href and xlink:href but keeps same-document fragments', () => {
  const clean = sanitizeSvgMarkup(
    '<svg><image href="https://assets.example/t.svg"/><image xlink:href=\'//assets.example/t.svg\'/><use href="#a"/><use xlink:href="#b"/></svg>',
  )
  assert.ok(clean)
  assert.doesNotMatch(clean, /assets\.example/)
  assert.match(clean, /href="#a"/)
  assert.match(clean, /xlink:href="#b"/)
  assert.ok(clean.includes('xmlns="http://www.w3.org/2000/svg"'))
})

test('SVG href stripping tolerates case, whitespace and quoting variants', () => {
  const variants = [
    'href = "http://evil.example/a"',
    "href\t=\n'http://evil.example/a'",
    'HREF=http://evil.example/a',
    'xlink:HREF = "//evil.example/a"',
    'XLINK:href=\'https://evil.example/a\'',
    'href="https://evil.example/a"',
  ]
  for (const v of variants) {
    for (const sep of [' ', '\n', '/']) {
      const clean = sanitizeSvgMarkup(`<svg><image${sep}${v}/><use href = "#ok"/></svg>`)
      assert.ok(clean, v)
      assert.doesNotMatch(clean, /evil\.example/, JSON.stringify(sep + v))
      assert.match(clean, /href = "#ok"/)
    }
  }
})
