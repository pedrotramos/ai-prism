// A slide document never carries a custom property whose value fetches a foreign URL (QA r2): `--x:url(https://…)` is inert until some `var(--x)` elsewhere in the
// slide (or the DS) uses it, and then the browser fetches it with no click. The guard reads the CSS the way a browser does (escapes and comments decoded) and drops
// the declaration, wherever it is written: a <style> block, a style attribute, the DS stylesheet.
//   node --test shared/cssCustomPropGuard.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { stripRemoteCustomProps, stripRemoteCustomPropsCss, cssValueFetchesForeign, decodeCssEscapes } from './cssCustomPropGuard.ts'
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

// ---- r3: a style attribute in every form HTML allows (a real attribute tokenizer, not a quoted-only regex) -----------------------------------------------
const DECL = `--x:url(${U});color:red`
const FORMS: Record<string, string> = {
  'double quoted': `<section class="slide" style="${DECL}"><p>t</p></section>`,
  'single quoted': `<section class="slide" style='${DECL}'><p>t</p></section>`,
  'unquoted': `<section class=slide style=--x:url(${U});color:red><p>t</p></section>`,
  'unquoted, last attribute': `<section class=slide style=--x:url(${U})><p>t</p></section>`,
  'unquoted, then more attributes': `<section style=--x:url(${U}) class=slide><p>t</p></section>`,
  'upper case name': `<section STYLE="${DECL}"><p>t</p></section>`,
  'mixed case name': `<section StYlE='${DECL}'><p>t</p></section>`,
  'spaces around =': `<section style = "${DECL}"><p>t</p></section>`,
  'newline and tab around =': `<section style\n=\t'${DECL}'><p>t</p></section>`,
  'unquoted with spaces around =': `<section style =\n--x:url(${U})><p>t</p></section>`,
  'slash before the attribute': `<section class="slide"/style="${DECL}"><p>t</p></section>`,
  'self closing': `<img src="data:image/png;base64,AAAA" style="${DECL}"/>`,
  'on an svg element': `<svg style='${DECL}'><rect style="${DECL}"/></svg>`,
  'entity quotes in a quoted value': `<section style="--x:url(&quot;${U}&quot;);color:red"><p>t</p></section>`,
  'numeric entity in an unquoted value': `<section style=--x:url(&#x68;ttps://example.invalid/pixel)><p>t</p></section>`,
  'entity for the escape backslash': `<section style="--x:u&#92;72l(${U})"><p>t</p></section>`,
  'duplicate attribute': `<section style="color:blue" style="${DECL}"><p>t</p></section>`,
  'after another quoted attribute holding > and <': `<section title="a > b <i style=ok>" style="${DECL}"><p>t</p></section>`,
  'after an unquoted attribute': `<section id=a data-x=b style='${DECL}'><p>t</p></section>`,
  'inside a nested element': `<section><div><p style="${DECL}">t</p></div></section>`,
  'in a second element after text with a >': `<section><p>1 > 0</p><div style=--x:url(${U})>t</div></section>`,
}
for (const [name, html] of Object.entries(FORMS)) {
  test(`stripRemoteCustomProps: a style attribute is read in every HTML form (${name})`, () => {
    const out = stripRemoteCustomProps(html)
    assert.doesNotMatch(out, /example\.invalid/)
    assert.match(out, /<(section|img|svg|div|p)\b/, 'the element survives')
    if (!/duplicate/.test(name) && /color:red/.test(html)) assert.match(out, /color:red/, 'the other declarations stay')
    for (const version of [1, 2] as const) {
      for (const mode of ['view', 'live', 'edit', 'export', 'check'] as const) {
        assert.doesNotMatch(buildSlideDocument(html, null, { version, mode }), /example\.invalid/, `${version} ${mode}`)
      }
    }
  })
}

test('stripRemoteCustomProps: the attribute tokenizer leaves other attributes, text and legitimate styles alone', () => {
  const ok = [
    '<section class=slide style=color:red;--a:url(data:image/png;base64,AAAA)><p>t</p></section>',
    '<section data-style="--x:url(https://example.invalid/pixel)" title=\'style=--x:url(https://example.invalid/pixel)\'><p>style=--x:url(https://example.invalid/pixel)</p></section>',
    '<section class=slide><!-- a > b --><p style="color:red">t</p></section>',
    '<section style=\'color:red\'><p>a<b</p></section>',
  ]
  for (const html of ok) assert.equal(stripRemoteCustomProps(html), html, html)
})

test('stripRemoteCustomProps: an unquoted value ends where HTML ends it', () => {
  const out = stripRemoteCustomProps(`<p style=--x:url(${U}) data-keep=1 class=k>t</p>`)
  assert.doesNotMatch(out, /example\.invalid/)
  assert.match(out, /data-keep=1/)
  assert.match(out, /class=k/)
})

test('stripRemoteCustomProps: tokenizing is linear on hostile attribute soup', () => {
  const N = 20000
  for (const bad of ['<a style='.repeat(N), '<a style="'.repeat(N), '<a style=\''.repeat(N), '<a '.repeat(N), '<a/'.repeat(N), '<a style=--x:url('.repeat(N), `<p ${'x=1 '.repeat(N)}>`, '<'.repeat(N), '<a style="&lpar;&#x28;&bogus;&#'.repeat(N / 4), `<a style="${'&#x28;'.repeat(N)}">`, `<a style="--x:${'&lpar;'.repeat(N)}">`, `<a style="${'&'.repeat(N)}">`]) {
    const ops = { n: 0 }
    stripRemoteCustomProps(`<section>${bad}</section>`, ops)
    assert.ok(ops.n <= 8 * bad.length + 100, `${bad.slice(0, 12)}: ${ops.n} steps for ${bad.length} chars`)
  }
})

// ---- r4: HTML5 character references (named, legacy without a semicolon, numeric) decoded as the spec says; what cannot be decoded fails closed ----------------
import { decodeHTMLAttribute } from 'entities'

// Every named reference of the HTML spec whose value is one character CSS reads as syntax. The list is the whole table filtered for those characters (taken from the
// WHATWG entity table, python's html.entities.html5, 2231 entries: 10 names); the test below checks each against the decoder the guard uses.
const SYNTAX_CHARS = ['(', ')', ':', '/', '\\', ';', ',', "'", '"']
const NAMED: Array<[string, string]> = [
  ['QUOT', '"'], ['apos', "'"], ['bsol', '\\'], ['colon', ':'], ['comma', ','], ['lpar', '('], ['quot', '"'], ['rpar', ')'], ['semi', ';'], ['sol', '/'],
]

test('every named reference of the table that decodes to a CSS syntax character is in the fixture, and the decoder agrees', () => {
  for (const [n, c] of NAMED) assert.equal(decodeHTMLAttribute(`&${n};`), c, n)
  assert.equal(new Set(NAMED.map(([, c]) => c)).size, SYNTAX_CHARS.length)
})

test('the table covers every syntax character through at least one named reference', () => {
  for (const c of SYNTAX_CHARS) assert.ok(NAMED.some(([, d]) => d === c), `no named reference for ${c}`)
})

const FORMS_OF = (decl: string): Record<string, string> => ({
  'double quoted': `<section style="${decl}"></section>`,
  'single quoted': `<section style='${decl}'></section>`,
  'unquoted': `<section style=${decl.replace(/ /g, '')}></section>`,
  'upper case name': `<section STYLE="${decl}"></section>`,
  'spaces around =': `<section style = "${decl}"></section>`,
})

// the foreign URL written with one syntax character spelled as a named reference, in every attribute form, in v1 and v2
const hostile = (name: string, ch: string): string[] => {
  const e = `&${name};`
  const lpar = ch === '(' ? e : '('
  const rpar = ch === ')' ? e : ')'
  const colon = ch === ':' ? e : ':'
  const sol = ch === '/' ? e : '/'
  const out = [`--x:url${lpar}https${colon}${sol}${sol}example.invalid/pixel${rpar}`]
  if (ch === '"' || ch === "'") out.push(`--x:url(${e}${U}${e})`)
  if (ch === '\\') out.push(`--x:u${e}72l(${U})`)
  if (ch === ',') out.push(`--x:image-set(&quot;${U}&quot;${e}1x)`)
  if (ch === ';') out.push(`--x:url(${U}${e})`)
  return out
}
for (const [name, ch] of NAMED) {
  for (const decl of hostile(name, ch)) {
    for (const [form, html] of Object.entries(FORMS_OF(decl + ';color:red'))) {
      test(`stripRemoteCustomProps: &${name}; (${JSON.stringify(ch)}) in a style attribute, ${form}: ${decl.slice(0, 48)}`, () => {
        assert.match(decodeHTMLAttribute(decl), /example\.invalid/, 'the fixture really spells the remote URL')
        assert.doesNotMatch(stripRemoteCustomProps(html), /example\.invalid/)
        for (const version of [1, 2] as const) assert.doesNotMatch(buildSlideDocument(html, null, { version, mode: 'view' }), /example\.invalid/, `v${version}`)
      })
    }
  }
}

test('named references that decode to url( and its colon and slashes: the QA r4 case, every form, v1 and v2', () => {
  for (const decl of ['--remote:url&lpar;https&colon;//example.invalid/pixel&rpar;;background-image:var&lpar;--remote&rpar;', '--remote:url&lpar;https&colon;&sol;&sol;example.invalid/pixel&rpar;', '--remote&colon;url&lpar;https&colon;//example.invalid/pixel&rpar;']) {
    for (const [form, html] of Object.entries(FORMS_OF(decl))) {
      for (const version of [1, 2] as const) {
        for (const mode of ['view', 'live', 'edit', 'export', 'check'] as const) {
          assert.doesNotMatch(buildSlideDocument(html, null, { version, mode }), /example\.invalid/, `${form} v${version} ${mode}: ${decl}`)
        }
      }
    }
  }
})

test('legacy references without a semicolon decode in an attribute as the spec says (and the ones followed by = or a letter do not)', () => {
  // `&lt` + `;`-less before a non-alphanumeric is a reference; `&ampx` is not (attribute context)
  const out = stripRemoteCustomProps(`<p style="--x:url&lpar;${U}&rpar;"></p>`)
  assert.doesNotMatch(out, /example\.invalid/)
  assert.equal(stripRemoteCustomProps('<p style="color:red;--a:&ampx=1"></p>'), '<p style="color:red;--a:&ampx=1"></p>', 'a benign style with a non-reference stays byte for byte')
})

test('numeric references: decimal, hex, any case, leading zeros, no semicolon, and their edge cases', () => {
  const cases = [
    `--x:u&#114;l&#40;${U}&#41;`,
    `--x:u&#x72;l&#X28;${U}&#x29;`,
    `--x:u&#0000114;l&#x000028;${U}&#x29`, // leading zeros, no semicolon on the last
    `--x:url&#40${U}&#41`, // no semicolons
    `--x:url&#x28;&#104;ttps&#58;//example.invalid/pixel&#x29;`,
    `--x:u&#x5c;72l(${U})`, // a backslash escape spelled through a reference
    `--x:u&#92;000072l(${U})`,
  ]
  for (const decl of cases) {
    for (const [form, html] of Object.entries(FORMS_OF(decl + ';color:red'))) {
      assert.doesNotMatch(stripRemoteCustomProps(html), /example\.invalid|&#x?[0-9a-f]+;?l?/i, `${form}: ${decl}`)
      assert.doesNotMatch(buildSlideDocument(html, null, { version: 1, mode: 'view' }), /example\.invalid/, `${form}: ${decl}`)
    }
  }
})

test('fail closed: a style value that still holds a reference after decoding loses that declaration; benign styles stay unchanged', () => {
  const bad = [
    `--x:url(${U})&bogus;`,
    `--x:&nosuchname;url(${U})`,
    `--x:url(${U})&#xZZ;`,
    `--x:url(${U})&#;`,
    `--x:url(${U})&#xD800;`, // a surrogate: decodes to U+FFFD, still not what was written
    `--x:url(${U})&#x110000;`,
    `--x:url(${U})&#0;`,
    `--x:&&lpar;url(${U})`,
  ]
  for (const decl of bad) {
    const out = stripRemoteCustomProps(`<section style="${decl};color:red"></section>`)
    assert.doesNotMatch(out, /example\.invalid/, decl)
  }
  // an undecodable reference in a custom property is not a reason to keep the declaration, in a property that is not custom nothing changes
  assert.equal(stripRemoteCustomProps('<section style="color:red;font-family:&quot;A &amp; B&quot;"></section>'), '<section style="color:red;font-family:&quot;A &amp; B&quot;"></section>')
  assert.equal(stripRemoteCustomProps('<section style="--a:1;--b:&bogus;"></section>'), '<section ></section>', 'a style attribute that holds a reference that does not decode is dropped whole (D124)')
  assert.equal(stripRemoteCustomProps('<section style="color:red;content:&bogus;"></section>'), '<section ></section>', 'any undecodable reference drops the whole attribute, plain property or not (D124)')
})

test('the decoder is the HTML spec\'s: the same text the browser decodes (cross-checked against the entities package, attribute mode)', () => {
  for (const raw of ['&lpar;', '&LPAR;', '&amp', '&ampx', '&amp=', '&ampx=1', '&lt', '&lt;', '&#40', '&#x28', '&#X28;', '&#0;', '&#x80;', '&#x9f;', '&#xFFFFFFFF;', '&NotANamedOne;']) {
    const out = stripRemoteCustomProps(`<p style="--x:url${raw}${U}"></p>`)
    // whatever the decoder makes of it, the guard and the decoder agree: if the decoded text is a url() of the remote host the declaration is gone
    const decoded = decodeHTMLAttribute(`--x:url${raw}${U}`)
    if (/url\(https/i.test(decoded)) assert.doesNotMatch(out, /example\.invalid/, raw)
  }
})

// ---- r5 (D124): no substitute-and-restore. A C0 control character or an undecodable reference drops the WHOLE style attribute; in a <style> block the whole block's CSS ----
import { readFileSync } from 'node:fs'

const CONTROLS: Record<string, string> = {
  'raw U+0001': '\u0001',
  'raw U+0000': '\u0000',
  'raw U+001F': '\u001f',
  'raw U+0008': '\u0008',
  'raw U+000B': '\u000b',
  'raw DEL': '\u007f',
  'numeric &#1;': '&#1;',
  'numeric &#x1;': '&#x1;',
  'numeric without semicolon &#1': '&#1',
  'numeric &#127; (DEL)': '&#127;',
  'numeric &#0;': '&#0;',
}
const PAYLOAD = '--payload:url(https://payload.invalid/pixel);background-image:var(--payload)'
for (const [cn, ctl] of Object.entries(CONTROLS)) {
  for (const [form, tpl] of Object.entries({
    'double quoted': (d: string) => `<section style="${d}"><p>t</p></section>`,
    'single quoted': (d: string) => `<section style='${d}'><p>t</p></section>`,
    'unquoted': (d: string) => `<section style=${d.replace(/ /g, '')}><p>t</p></section>`,
    'upper case name': (d: string) => `<SECTION STYLE="${d}"><p>t</p></SECTION>`,
    'spaces around =': (d: string) => `<section style = "${d}"><p>t</p></section>`,
  })) {
    test(`stripRemoteCustomProps: a style attribute with ${cn} is dropped whole (${form})`, () => {
      const html = tpl(`color:red;--seed:url(${U})${ctl}0${ctl};${PAYLOAD}`)
      const out = stripRemoteCustomProps(html)
      assert.doesNotMatch(out, /style\s*=/i, 'the attribute is gone, nothing of it is rewritten')
      assert.doesNotMatch(out, /payload\.invalid|example\.invalid|--payload/)
      assert.match(out, /<p>t<\/p>/, 'the element and its content stay')
      for (const version of [1, 2] as const) assert.doesNotMatch(buildSlideDocument(html, null, { version, mode: 'view' }), /payload\.invalid|--payload/)
    })
  }
}

test('stripRemoteCustomProps: the QA r5 case (marker text plus an undecodable reference) leaves no style attribute', () => {
  const m = '\u00010\u0001'
  const out = stripRemoteCustomProps(`<section style="--seed:url(${U});color:red&bogus;${m}${PAYLOAD}"></section>`)
  assert.doesNotMatch(out, /style|payload|seed/)
})

test('control characters spelled as a CSS escape (\\1, \\000001 , \\0) fail closed in an attribute and in a <style> block', () => {
  for (const esc of [String.raw`\1 `, String.raw`\1`, String.raw`\000001 `, String.raw`\01 `, String.raw`\1f `, String.raw`\7f `, String.raw`\0 `, String.raw`\0`]) {
    const attr = stripRemoteCustomProps(`<section style="--a:x${esc}y;--b:url(${U});color:red"></section>`)
    assert.doesNotMatch(attr, /style=|example\.invalid/, JSON.stringify(esc))
    const block = stripRemoteCustomProps(`<section><style>.k{--a:x${esc}y;color:red}.z{--b:url(${U})}</style><p>t</p></section>`)
    assert.doesNotMatch(block, /color:red|example\.invalid|--a/, `${JSON.stringify(esc)}: the block's CSS is dropped whole`)
    assert.match(block, /<style><\/style>|<style>\s*<\/style>/, 'the element stays, empty')
    assert.match(block, /<p>t<\/p>/)
  }
})

test('control characters in a <style> block: the whole block is dropped (a declaration-level cut would need the boundaries a control character can hide); other blocks stay', () => {
  const html = `<section><style>.a{color:red}</style><style>.b{--x:1;\u0001--y:2}</style><p>t</p></section>`
  const out = stripRemoteCustomProps(html)
  assert.match(out, /<style>\.a\{color:red\}<\/style>/)
  assert.doesNotMatch(out, /--x|--y|\.b/)
  assert.match(out, /<style><\/style>/)
  assert.equal(stripRemoteCustomPropsCss('.k{color:red\u0001}'), '')
  assert.equal(stripRemoteCustomPropsCss('.k{color:red}'), '.k{color:red}')
})

test('benign values stay byte for byte: tab, LF, CR and FF are allowed, so are references that decode, in an attribute and a block', () => {
  for (const html of [
    '<section style="color:red;\n  background:blue;\t--a:1;\r\n--b:2;\f"><p>t</p></section>',
    '<section style="font-family:&quot;A &amp; B&quot;;content:&#x27;x&#x27;"><p>t</p></section>',
    '<section style="--a:&#9;1;--b:&#10;2;--c:&#12;3;--d:&#13;4"><p>t</p></section>',
    '<section><style>.k{color:red;\n\t--a:1}</style></section>',
  ]) assert.equal(stripRemoteCustomProps(html), html)
})

test('an undecodable reference in any form drops the attribute: &name; not in the table, &#; &#xZZ;, and none of them is restored', () => {
  for (const bad of ['&bogus;', '&nosuchname;', '&#;', '&#xZZ;', '&#x;', '&amp;lpar;', '&&lpar;&bogus;']) {
    const out = stripRemoteCustomProps(`<section style="color:red;${bad};--x:url(${U})"></section>`)
    assert.doesNotMatch(out, /style=|example\.invalid|bogus/, bad)
  }
  assert.equal(stripRemoteCustomProps('<section style="color:red;--a:1&ampx=1"></section>'), '<section style="color:red;--a:1&ampx=1"></section>', '&ampx=1 is plain text in an attribute: benign, unchanged')
})

test('there is no substitute-and-restore code path left in the guard module', () => {
  const src = readFileSync(new URL('./cssCustomPropGuard.ts', import.meta.url), 'utf8')
  for (const gone of [/REF_MARK/, /RESIDUAL_REF\s*=\s*\/.*\/g\b.*\n[\s\S]*replace\(RESIDUAL_REF/, /\\u0001/, /refs\.push/, /refs\[/, /marked\b/, /placeholder/i, /restore/i]) {
    assert.doesNotMatch(src.replace(/\/\/.*$/gm, ''), gone, String(gone))
  }
  assert.doesNotMatch(src.replace(/\/\/.*$/gm, ''), /\.replace\(\s*\/\\u0001/)
})

test('stripRemoteCustomProps: control characters and references stay linear (step count)', () => {
  const N = 20000
  for (const bad of [`<a style="${'\u0001'.repeat(N)}">`, `<a style="${'&#1;'.repeat(N)}">`, `<a style="${'&bogus;'.repeat(N / 4)}">`, `<style>${'\\1 '.repeat(N)}</style>`, `<style>${'\u0001'.repeat(N)}</style>`, '<a style="\u0001'.repeat(N / 4)]) {
    const ops = { n: 0 }
    stripRemoteCustomProps(`<section>${bad}</section>`, ops)
    assert.ok(ops.n <= 8 * bad.length + 100, `${bad.slice(0, 12)}: ${ops.n} steps for ${bad.length} chars`)
  }
})

// ---- r6: the escape scanner follows the spec bound (1-6 hex digits, one optional whitespace), so a 7th hex character is a literal; and the token style is guarded whole ----
import { hasControlChars } from './cssCustomPropGuard.ts'

// after the escape: another hex digit, a non-hex character, each kind of whitespace, the end of the text
const AFTER: Record<string, string> = { 'a hex digit': 'a', 'another hex digit': 'F', 'a digit': '7', 'a non-hex letter': 'g', 'a quote': "'", 'a semicolon': ';', 'a space': ' ', 'a tab': '\t', 'a newline': '\n', 'CRLF': '\r\n', 'a form feed': '\f', 'EOF': '' }
for (let digits = 1; digits <= 6; digits++) {
  for (const [an, after] of Object.entries(AFTER)) {
    // the escape of U+0000 padded to `digits` digits, and of U+0001 (a control the decoder keeps as is)
    for (const [cp, name] of [['0', 'NUL'], ['1', 'U+0001']] as const) {
      const esc = `\\${cp.padStart(digits, '0')}${after}`
      test(`hasControlChars: ${name} escaped with ${digits} digit(s) followed by ${an}`, () => {
        // a hex digit after fewer than 6 digits is part of the number (`\0a` is LF, `\1a` is U+001A: still a control, `\01F` is U+001F: control)
        const value = parseInt(cp.padStart(digits, '0') + (digits < 6 && /^[0-9a-f]$/i.test(after) ? after : ''), 16)
        const control = value <= 8 || value === 11 || (value >= 14 && value <= 31) || value === 127
        assert.equal(hasControlChars(`.k{color:red${esc}}`), control, JSON.stringify(esc))
        const attr = stripRemoteCustomProps(`<section style="color:red${esc};--p:url(${U})"></section>`)
        assert.equal(/style=/.test(attr), !control, JSON.stringify(esc)) // the attribute goes whole when a control is present; otherwise only the remote declaration goes
        assert.doesNotMatch(attr, /example\.invalid/)
        assert.equal(stripRemoteCustomPropsCss(`.k{color:red${esc}}`) === '', control, JSON.stringify(esc))
      })
    }
  }
}

test('escape boundaries: six hex digits is the bound, a 7th hex character is a literal (\\000000a is NUL then "a"; \\00000a is LF)', () => {
  assert.equal(hasControlChars(String.raw`\000000a`), true, 'NUL, then a literal a')
  assert.equal(hasControlChars(String.raw`\0000000`), true, 'NUL, then a literal 0')
  assert.equal(hasControlChars(String.raw`\00000a`), false, 'U+000A is LF, allowed')
  assert.equal(hasControlChars(String.raw`\00000a `), false)
  assert.equal(hasControlChars(String.raw`\000001a`), true, 'U+0001, then a literal a')
  assert.equal(hasControlChars(String.raw`\\0`), false, 'an escaped backslash then a 0 is plain text')
  assert.equal(hasControlChars(String.raw`\\000000a`), false)
  assert.equal(hasControlChars(String.raw`\41 b`), false, 'a plain escape (A)')
})

test('the token style is guarded whole: a control character in its @font-face prefix empties it, as in its :root tail', () => {
  for (const [name, tpl] of Object.entries({
    'family with a raw control': { primaryColor: '#123456', fontAssets: [font('Evil\u0001Face')] },
    'family with an escaped NUL before hex': { primaryColor: '#123456', fontAssets: [font(String.raw`Evil\000000a`)] },
    'data url with a control': { primaryColor: '#123456', fontAssets: [font('Ok', 'data:font/woff2;base64,AA\u0002AA')] },
    'control in the :root tail': { primaryColor: '#123456', palette: [{ varName: '--a', value: '#abcdef\u0001' }] },
  })) {
    const doc = buildSlideDocument('<section class="slide"></section>', tpl, { version: 2, mode: 'view' })
    const tokens = /<style data-ds-tokens>([\s\S]*?)<\/style>/.exec(doc)![1]!
    assert.equal(tokens, '', name)
    assert.doesNotMatch(doc, /\u0001|\u0002/, name)
  }
  const ok = buildSlideDocument('<section class="slide"></section>', { primaryColor: '#123456', fontAssets: [font('Fine Face')] }, { version: 2, mode: 'view' })
  assert.match(ok, /@font-face\{font-family:'Fine Face';[^}]*data:font\/woff2;base64,AAAA/)
  assert.match(ok, /--primary:#123456/)
  function font(family: string, dataUrl = 'data:font/woff2;base64,AAAA') {
    return { family, dataUrl }
  }
})

// ---- an escaped NUL inside a comment is inert (QA r7 on #319): the comment rules are the tokenizer's (an escape or a string hides a `/*`; an unterminated comment runs to the end) ----
test('hasControlChars: an escaped NUL inside a CSS comment is harmless, anywhere else it still fails closed', () => {
  for (const css of [String.raw`/* \000000a */ .k{color:red}`, String.raw`.k{color:red /* \0 */}`, String.raw`/* \0`, String.raw`/**/ /* \0 */ /* \000000 */`]) {
    assert.equal(hasControlChars(css), false, css)
    assert.equal(stripRemoteCustomPropsCss(css), css, `kept whole: ${css}`)
  }
  for (const css of [String.raw`.k{color:red\0 }`, String.raw`/* x */ .k{color:red\000000a}`, String.raw`.k{content:"/*" \0 "*/"}`, String.raw`.k{content:"\0"}`, String.raw`\/* \0 */`, String.raw`/* x */\0`, String.raw`/* \0 */ .k{a:\0}`, '/* x */ .k{a:b\u0000}', '/* x */ .k{a:b}/* \u0000 */']) {
    assert.equal(hasControlChars(css), true, css)
    assert.equal(stripRemoteCustomPropsCss(css), '', `dropped whole: ${css}`)
  }
})

test('stripRemoteCustomProps: comments with escapes stay linear (step count)', () => {
  const N = 20000
  for (const bad of [`<style>${String.raw`/*\0*/`.repeat(N)}</style>`, `<style>${'/*'.repeat(N)}</style>`, `<style>${String.raw`/*\0`.repeat(N)}</style>`, `<style>${'"/*'.repeat(N)}</style>`]) {
    const ops = { n: 0 }
    stripRemoteCustomProps(`<section>${bad}</section>`, ops)
    assert.ok(ops.n <= 8 * bad.length + 100, `${bad.slice(0, 12)}: ${ops.n} steps for ${bad.length} chars`)
  }
})
