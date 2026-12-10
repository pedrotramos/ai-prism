// A slide document never carries a custom property whose value fetches a foreign URL (QA r2): `--x:url(https://…)` is inert until some `var(--x)` elsewhere in the
// slide (or the DS) uses it, and then the browser fetches it with no click. The guard reads the CSS the way a browser does (escapes and comments decoded) and drops
// the declaration, wherever it is written: a <style> block, a style attribute, the DS stylesheet.
//   node --test shared/cssCustomPropGuard.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { stripRemoteCustomProps, cssValueFetchesForeign, decodeCssEscapes } from './cssCustomPropGuard.ts'
import { buildSlideDocument } from './slideDocument.ts'

const U = 'https://example.invalid/pixel'
const sty = (css: string) => `<section class="slide"><style>${css}</style><p>t</p></section>`
const attr = (css: string) => `<section class="slide" style="${css}"><p>t</p></section>`

// every spelling of a custom property carrying a foreign fetch
const VALUES: Record<string, string> = {
  plain: `url(${U})`,
  quoted: `url("${U}")`,
  'single quoted, spaces': `url( '${U}' )`,
  uppercase: `URL(${U})`,
  'escaped function name': String.raw`u\72l(${U})`,
  'escaped, trailing space': String.raw`u\72 l(${U})`,
  'escaped, 6 digits': String.raw`u\000072l(${U})`,
  'escaped argument': String.raw`url(\68ttps://example.invalid/pixel)`,
  'image-set': `image-set("${U}" 1x)`,
  'image-set, escaped': String.raw`\69mage-set("${U}" 1x)`,
  'webkit image-set': `-webkit-image-set("${U}" 1x)`,
  'nested in a gradient': `linear-gradient(red, url(${U}))`,
  'nested in a var fallback': `var(--y, u\\72l(${U}))`,
  'after a data url': `url(data:image/png;base64,AAAA), url(${U})`,
  'protocol relative': 'url(//example.invalid/pixel)',
  'http': 'url(http://example.invalid/pixel)',
}
// every spelling of the property name
const NAMES: Record<string, string> = {
  plain: '--x',
  uppercase: '--X',
  'first dash escaped': String.raw`\2d-x`,
  'both dashes escaped': String.raw`\2d\2d x`,
  'both dashes escaped, 6 digits': String.raw`\00002d\00002d x`,
  'escaped letter': String.raw`--\78`,
}

for (const [vn, value] of Object.entries(VALUES)) {
  test(`stripRemoteCustomProps: a <style> custom property is dropped (${vn})`, () => {
    const out = stripRemoteCustomProps(sty(`:root{--x:${value};color:red}`))
    assert.doesNotMatch(out, /example\.invalid/)
    assert.match(out, /color:red/, 'the other declarations stay')
  })
  test(`stripRemoteCustomProps: a style attribute custom property is dropped (${vn})`, () => {
    const out = stripRemoteCustomProps(attr(`--x:${value.replace(/"/g, '&quot;')};color:red`))
    assert.doesNotMatch(out, /example\.invalid/)
    assert.match(out, /color:red/)
  })
  test(`the slide document drops it in view and live, v1 and v2 (${vn})`, () => {
    for (const version of [1, 2] as const) {
      for (const mode of ['view', 'live', 'edit', 'export', 'check'] as const) {
        const doc = buildSlideDocument(sty(`:root{--x:${value}}.a{background:var(--x)}`), null, { version, mode })
        assert.doesNotMatch(doc, /example\.invalid/, `${version} ${mode}`)
      }
    }
  })
}
for (const [nn, name] of Object.entries(NAMES)) {
  test(`stripRemoteCustomProps: the property name is read decoded (${nn})`, () => {
    const out = stripRemoteCustomProps(sty(`:root{${name}:url(${U});color:red}`))
    assert.doesNotMatch(out, /example\.invalid/)
    assert.match(out, /color:red/)
    assert.doesNotMatch(stripRemoteCustomProps(attr(`${name}:url(${U})`)), /example\.invalid/)
  })
}

test('stripRemoteCustomProps: inside at-rules, after comments, in a second block, and with several declarations', () => {
  const css = `@media (min-width:1px){:root{/* c */--a:1;--b : url( ${U} ) ;--c:2}} @supports (x:y){.k{--d:url(${U})}} /* --e:url(${U}) */ .z{--f:url("data:image/png;base64,AAAA")}`
  const out = stripRemoteCustomProps(sty(css))
  assert.doesNotMatch(out.replace(/\/\*[\s\S]*?\*\//g, ''), /example\.invalid/)
  for (const keep of ['--a:1', '--c:2', 'data:image/png;base64,AAAA']) assert.ok(out.includes(keep), keep)
  const two = stripRemoteCustomProps(`<style>:root{--x:url(${U})}</style><section><style>.a{--y:url(${U})}</style></section>`)
  assert.doesNotMatch(two, /example\.invalid/)
})

test('stripRemoteCustomProps: @property initial-value is a custom property default too', () => {
  const out = stripRemoteCustomProps(sty(`@property --x{syntax:"<image>";inherits:false;initial-value:url(${U})}`))
  assert.doesNotMatch(out, /example\.invalid/)
})

test('stripRemoteCustomProps: an entity-encoded style attribute is read decoded', () => {
  assert.doesNotMatch(stripRemoteCustomProps(`<section style="--x:url(&quot;${U}&quot;);color:red"></section>`), /example\.invalid/)
  assert.doesNotMatch(stripRemoteCustomProps(`<section style='--x:url(&#34;${U}&#34;)'></section>`), /example\.invalid/)
  assert.doesNotMatch(stripRemoteCustomProps(`<section style="--x:u&#x5c;72l(${U})"></section>`), /example\.invalid/)
})

test('stripRemoteCustomProps: what is legitimate stays byte for byte (and the same string comes back)', () => {
  const ok = [
    sty(':root{--a:#fff;--b:calc(1px + 2vw);--c:url(data:image/png;base64,AAAA);--d:"https://text.example/not-a-url";--e:var(--a)}.k{background:var(--c)}'),
    attr('--a:red;--b:url(data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)'),
    sty('.k{background:url(#frag);color:red}'),
    '<section><p>--x:url(https://example.invalid/pixel) is text</p></section>',
  ]
  for (const html of ok) assert.equal(stripRemoteCustomProps(html), html)
  const doc = buildSlideDocument(ok[0], null, { version: 2, mode: 'view' })
  assert.ok(doc.includes('--c:url(data:image/png;base64,AAAA)'))
})

test('stripRemoteCustomProps: a non-custom property is not this guard\'s business (the deck sanitizer owns it)', () => {
  const html = sty(`.k{background:url(${U})}`)
  assert.equal(stripRemoteCustomProps(html), html)
})

test('stripRemoteCustomProps: the DS stylesheet and the token style go through it too', () => {
  const doc = buildSlideDocument('<section class="slide"></section>', { primaryColor: '#123456', dsCss: `:root{--bg:url(${U})}.a{background:var(--bg)}`, dsCssHash: 'h' }, { version: 2, mode: 'view' })
  assert.doesNotMatch(doc, /example\.invalid/)
  assert.match(doc, /\.a\{background:var\(--bg\)\}/)
})

test('cssValueFetchesForeign / decodeCssEscapes', () => {
  assert.equal(cssValueFetchesForeign(`url(${U})`), true)
  assert.equal(cssValueFetchesForeign(String.raw`U\52 L(${U})`), true)
  assert.equal(cssValueFetchesForeign('url(data:image/png;base64,AAAA)'), false)
  assert.equal(cssValueFetchesForeign('#fff'), false)
  assert.equal(decodeCssEscapes(String.raw`\2d\2d x/**/y`), '--xy')
})

test('stripRemoteCustomProps: linear work on hostile input', () => {
  const N = 20000
  for (const bad of ['--x:'.repeat(N), '\\'.repeat(N), 'url('.repeat(N), '/*'.repeat(N), ';'.repeat(N), '{'.repeat(N)]) {
    const t0 = Date.now()
    stripRemoteCustomProps(sty(bad))
    assert.ok(Date.now() - t0 < 1500, `${bad.slice(0, 6)}: ${Date.now() - t0} ms`)
  }
})
