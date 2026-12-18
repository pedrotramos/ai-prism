// deriveDsStylesheet (design-slides §4.6): the DS's own slide CSS, made safe to load under every slide.
import test from 'node:test'
import assert from 'node:assert/strict'
import { deriveDsStylesheet, attachDsStylesheet, DS_CSS_MAX_BYTES } from './dsStylesheet.ts'

const card = (group: string, css: string, attrs = '', title = 't') => ({ group, title, html: `<html><head><style${attrs}>${css}</style></head><body><section>x</section></body></html>` })

test('only the style blocks of Slides and Templates cards feed the stylesheet', () => {
  const out = deriveDsStylesheet([
    card('Slides', '.card{padding:8px}'),
    card('Templates', '.card{padding:8px}'),
    card('Colors', '.swatch{width:40px}'),
  ])
  assert.match(out.css, /\.card\{padding:8px\}/)
  assert.doesNotMatch(out.css, /swatch/)
})

test('a marked block beats an authored variant of the same selector, whatever the card count', () => {
  const out = deriveDsStylesheet([
    card('Slides', '.eyebrow{letter-spacing:.16em}', ' data-ds-href="colors_and_type.css"'),
    card('Slides', '.eyebrow{letter-spacing:.5em}'),
    card('Slides', '.eyebrow{letter-spacing:.5em}'),
  ])
  assert.match(out.css, /\.eyebrow\{letter-spacing:\.16em\}/)
  assert.doesNotMatch(out.css, /\.5em/)
})

test('a rule unique to one specimen is kept: its class is part of the DS vocabulary (a timeline line, a cover mark)', () => {
  const shared = '.card{padding:8px;border-radius:12px}'
  const out = deriveDsStylesheet([card('Slides', `${shared}.tl::before{content:"";position:absolute;height:3px}`), card('Slides', `${shared}.mark{width:9px}`)])
  assert.match(out.css, /\.tl::before\{content:"";position:absolute;height:3px\}/)
  assert.match(out.css, /\.mark\{width:9px\}/)
  assert.equal(out.css.split('.card{').length, 2, 'the shared rule is written once')
})

test('two variants of one selector: the one most specimens agree on wins', () => {
  const out = deriveDsStylesheet([card('Slides', '.title{font-size:56px}'), card('Slides', '.title{font-size:44px}'), card('Slides', '.title{font-size:44px}')])
  assert.match(out.css, /\.title\{font-size:44px\}/)
  assert.doesNotMatch(out.css, /56px/)
})

test('page-level rules (html, body, deck-stage) are dropped; :root tokens and component rules stay', () => {
  const css = 'html,body{margin:0;width:10px}deck-stage:not(:defined){visibility:hidden}body{background:#000}:root{--ink:#123}.card{padding:8px}body .note{color:red}'
  const out = deriveDsStylesheet([card('Slides', css)])
  assert.doesNotMatch(out.css, /(^|\})\s*(html|body)\s*[,{]/)
  assert.doesNotMatch(out.css, /deck-stage/)
  assert.match(out.css, /:root\{--ink:#123\}/)
  assert.match(out.css, /\.card\{padding:8px\}/)
  assert.match(out.css, /body \.note\{color:red\}/)
})

test('a bare section rule keeps look but loses geometry; an inner .slide container keeps its layout', () => {
  const css = 'section{font-family:serif;color:#222;background:#fafafa;position:absolute;inset:0;width:900px;height:100px;transform:scale(2);top:5px}.slide{padding:72px;position:absolute;inset:0;display:flex}'
  const out = deriveDsStylesheet([card('Slides', css)])
  assert.match(out.css, /section\{font-family:serif;color:#222;background:#fafafa\}/)
  assert.match(out.css, /\.slide\{padding:72px;position:absolute;inset:0;display:flex\}/) // a DS's full-bleed inner container: the stage is protected by the layer, not by editing it
  assert.doesNotMatch(out.css.replace(/\.slide\{[^}]*\}/, ''), /inset|width:900|height:100|scale\(2\)|position:absolute|top:5px/)
})

test('animation and transition are removed from a section (stage) rule: they would override the stage geometry', () => {
  const out = deriveDsStylesheet([card('Slides', 'section{color:#222;animation:grow 1s forwards;transition:width 1s;animation-name:x}@keyframes grow{to{width:2px}}')])
  assert.match(out.css, /section\{color:#222\}/)
  assert.doesNotMatch(out.css, /animation:grow|transition|animation-name/)
})

test('a body-authored design system: the body surface (padding, colour, font, background) becomes the section\'s, body geometry is dropped', () => {
  const css = 'body{margin:0;width:1280px;height:720px;overflow:hidden;position:relative;padding:72px 88px;box-sizing:border-box;color:#112233;background:#eef;font-family:Georgia}.k{color:red}'
  const out = deriveDsStylesheet([card('Slides', css)])
  assert.match(out.css, /section\{padding:72px 88px;box-sizing:border-box;color:#112233;background:#eef;font-family:Georgia\}/)
  assert.doesNotMatch(out.css, /width:1280|height:720|overflow|margin:0|position:relative/)
  assert.match(out.css, /\.k\{color:red\}/)
})

test('html,body rules convert too, and a later section rule of the DS still wins over the converted backdrop', () => {
  const out = deriveDsStylesheet([card('Slides', 'section{background:#fafafa}html,body{margin:0;background:#0e1a1f}')])
  const css = out.css
  assert.ok(css.includes('#0e1a1f'), css)
  assert.ok(css.indexOf('#0e1a1f') < css.indexOf('#fafafa'), css) // the backdrop is emitted first, so the DS's own section rule wins at equal specificity
})

test('descendant body selectors are left alone (the doc still has a body)', () => {
  const out = deriveDsStylesheet([card('Slides', 'body .note{color:red}body > h1{margin:0}')])
  assert.match(out.css, /body \.note\{color:red\}/)
})

test('!important on a geometry property is removed everywhere (it would beat the unlayered stage rules)', () => {
  const out = deriveDsStylesheet([card('Slides', '*{height:1px!important;color:red!important}.x{width:5px !important}')])
  assert.doesNotMatch(out.css, /height:1px\s*!important|width:5px\s*!important/)
  assert.match(out.css, /color:red\s*!important/)
})

test('pseudo-element rules survive (bullets and accents are drawn with them)', () => {
  const out = deriveDsStylesheet([card('Slides', 'ul.bullets li::before{content:"";position:absolute;left:0;top:9px;width:9px;height:9px;background:var(--ink)}')])
  assert.match(out.css, /li::before\{content:"";position:absolute;left:0;top:9px;width:9px;height:9px;background:var\(--ink\)\}/)
})

test('at-rules: media blocks are walked, @import and remote @font-face are dropped, @keyframes kept', () => {
  const css = '@import url(https://evil.example/x.css);@font-face{font-family:X;src:url(https://evil.example/x.woff2)}@keyframes k{from{opacity:0}to{opacity:1}}@media print{html{width:1px}.p{color:red}}'
  const out = deriveDsStylesheet([card('Slides', css)])
  assert.doesNotMatch(out.css, /@import|evil\.example/)
  assert.match(out.css, /@keyframes k/)
  assert.match(out.css, /@media print\{\.p\{color:red\}\}/)
})

test('only data: urls survive; a closing style tag cannot escape the element', () => {
  const css = '.a{background:url(https://x.example/a.png)}.b{background:url(data:image/png;base64,AAAA)}.c::after{content:"</style><script>1</script>"}'
  const out = deriveDsStylesheet([card('Slides', css)])
  assert.doesNotMatch(out.css, /x\.example/)
  assert.match(out.css, /url\(data:image\/png;base64,AAAA\)/)
  assert.doesNotMatch(out.css, /<\/style/i)
})

test('the hash is stable for the same input, differs for another, and bytes is the css length', () => {
  const a = deriveDsStylesheet([card('Slides', '.a{color:red}')])
  const b = deriveDsStylesheet([card('Slides', '.a{color:red}')])
  const c = deriveDsStylesheet([card('Slides', '.a{color:blue}')])
  assert.equal(a.hash, b.hash)
  assert.notEqual(a.hash, c.hash)
  assert.equal(a.bytes, Buffer.byteLength(a.css))
})

test('over the 256 KB cap the least-shared rules go first and the result fits', () => {
  assert.equal(DS_CSS_MAX_BYTES, 256 * 1024)
  const shared = '.keep{color:red}'
  const cards = [0, 1, 2].map((i) => card('Slides', `${shared}${Array.from({ length: 6000 }, (_, k) => `.u${i}x${k}{margin:${k}px;padding:${k}px;color:#${(100000 + k).toString().slice(0, 6)}}`).join('')}`))
  const out = deriveDsStylesheet(cards)
  assert.ok(out.bytes <= DS_CSS_MAX_BYTES, `bytes ${out.bytes}`)
  assert.match(out.css, /\.keep\{color:red\}/)
})

test('no cards or no style gives an empty stylesheet', () => {
  assert.deepEqual({ ...deriveDsStylesheet([]), css: '' }, { css: '', hash: deriveDsStylesheet([]).hash, bytes: 0, blocks: 0 })
  assert.equal(deriveDsStylesheet([{ group: 'Slides', html: '<p>no style</p>' }]).css, '')
})

test('attachDsStylesheet puts dsCss and dsCssHash on a template that has cards, and none when there is no css', () => {
  const t = attachDsStylesheet({ id: '7', dsCards: [card('Slides', '.card{padding:8px}')] })
  assert.match(String(t.dsCss), /\.card/)
  assert.equal(typeof t.dsCssHash, 'string')
  const none = attachDsStylesheet({ id: '8', dsCards: [] })
  assert.equal(none.dsCss, null)
  assert.equal(none.dsCssHash, null)
})

test('the derivation is memoized per (id, cards): a second call reuses the work', () => {
  const cards = [card('Slides', '.m{color:red}')]
  const a = attachDsStylesheet({ id: 'memo', dsCards: cards })
  const b = attachDsStylesheet({ id: 'memo', dsCards: cards })
  assert.equal(a.dsCss, b.dsCss)
  assert.equal(a.dsCssHash, b.dsCssHash)
})

test('a list row carries dsCssHash only: the stylesheet, the style blocks and the cards stay out of the summary', async () => {
  const { withDsCssHash } = await import('./dsStylesheet.ts')
  const row = { id: '7', name: 'DS', dsStyleCards: [card('Slides', '.card{color:#123456}')] }
  const out = withDsCssHash(row, row) as Record<string, unknown>
  assert.equal(typeof out.dsCssHash, 'string')
  assert.equal(out.dsCssHash, attachDsStylesheet({ id: '7', dsCards: row.dsStyleCards }).dsCssHash) // the same hash the selected template carries
  for (const k of ['dsCss', 'dsStyleCards', 'dsCards']) assert.equal(out[k], undefined, k)
  assert.equal(out.name, 'DS')
  assert.equal((withDsCssHash({ id: '8' }, { id: '8' }) as Record<string, unknown>).dsCssHash, null) // no slide css: null
})

test('inside one card the cascade merges the shared sheet and the card\'s own block for one selector; across cards one effective variant wins whole', () => {
  const page = (own: string) => ({ group: 'Slides', html: `<style data-ds-href="tokens.css">body{font-family:Georgia;color:#112233}.kicker{font-size:18px}</style><style>${own}</style><section>x</section>` })
  const out = deriveDsStylesheet([page('body{padding:72px 88px;box-sizing:border-box}.kicker{color:teal}'), { group: 'Templates', html: page('body{padding:88px;background:#2B2D6E}.kicker{color:blue;margin-top:120px}').html }])
  // the Slides specimen's effective rule, shared sheet + own block: no padding/background/margin-top of the Templates specimen leaks in
  assert.match(out.css, /section\{font-family:Georgia;color:#112233;padding:72px 88px;box-sizing:border-box\}/)
  assert.match(out.css, /\.kicker\{font-size:18px;color:teal\}/)
  assert.doesNotMatch(out.css, /margin-top:120px|#2B2D6E|padding:88px/)
})

test('a conflict between a Slides specimen and a Templates specimen goes to the Slides specimen, whatever the card order', () => {
  const a = deriveDsStylesheet([card('Templates', 'body{padding:88px}'), card('Slides', 'body{padding:72px 88px}')])
  const b = deriveDsStylesheet([card('Slides', 'body{padding:72px 88px}'), card('Templates', 'body{padding:88px}')])
  assert.match(a.css, /padding:72px 88px/)
  assert.match(b.css, /padding:72px 88px/)
})

test('a selector list is split per selector: one effective variant wins whole for each, and no other specimen\'s list rides along', () => {
  const out = deriveDsStylesheet([
    card('Slides', '.shared,.other{color:red;padding:10px}'),
    card('Slides', '.shared{color:blue}'),
  ])
  // .shared: the variants are {red,10px} (1 specimen) and {blue} (1 specimen): the first seen wins whole, so .shared never gets blue + 10px
  const sharedRules = out.css.match(/[^{}]*\.shared[^{}]*\{[^}]*\}/g) || []
  assert.equal(sharedRules.length, 1, out.css)
  assert.match(out.css, /\.shared,\.other\{color:red;padding:10px\}/) // identical neighbours are written as a list again
  assert.doesNotMatch(out.css, /blue/)
})

test('a selector that two specimens write the same way is one rule, wherever each wrote it in a list', () => {
  const out = deriveDsStylesheet([card('Slides', '.a,.b{margin:4px}'), card('Slides', '.b,.c{margin:4px}')])
  assert.equal((out.css.match(/margin:4px/g) || []).length, 1, out.css)
  for (const sel of ['.a', '.b', '.c']) assert.ok(out.css.includes(sel), sel)
})

test('equal-specificity selectors keep the order the specimen wrote them in', () => {
  const out = deriveDsStylesheet([card('Slides', '.x{color:red}.y{color:blue}')])
  assert.ok(out.css.indexOf('.x{') < out.css.indexOf('.y{'), out.css)
})

test('an at-rule context is part of the slot: the same selector in @media and outside it are two rules', () => {
  const out = deriveDsStylesheet([card('Slides', '.a{color:red}@media print{.a{color:blue}}')])
  assert.match(out.css, /\.a\{color:red\}/)
  assert.match(out.css, /@media print\{\.a\{color:blue\}\}/)
})
