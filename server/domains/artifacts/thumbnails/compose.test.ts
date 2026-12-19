// Composing a thumbnail for each kind (design-charts §5.6): a 640x360 SVG, no script, no external URL, the theme's tokens and never a fixed brand.
//   node --test server/domains/artifacts/thumbnails/compose.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { composeThumbnail, MAX_THUMB_BYTES } from './compose.ts'
import { THUMB_H, THUMB_W } from '../../../../shared/thumbnails.ts'

const TPL = { primaryColor: '#123456', secondaryColor: '#345678', accentColor: '#c0392b', backgroundColor: '#ffffff', headingFont: 'Fraunces', palette: [{ varName: '--ink', value: '#222222' }], fontAssets: [{ family: 'Fraunces', dataUrl: `data:font/woff2;base64,${'A'.repeat(4000)}`, weight: 400 }] }
const SLIDE = '<section class="slide" style="background:var(--background);color:var(--ink)"><h1 style="color:var(--primary)">Receita 2026</h1><p>Texto &amp; mais</p></section>'
const frame = (svg: string) => svg.match(/^<svg\b[^>]*>/)?.[0] ?? ''

test('deck: a 640x360 SVG whose foreignObject carries the slide at 1280x720 with the DS tokens', () => {
  const svg = composeThumbnail({ kind: 'deck', title: 'Q3', slide: SLIDE }, TPL)
  assert.ok(svg)
  const open = frame(svg)
  assert.match(open, new RegExp(`width="${THUMB_W}"`))
  assert.match(open, new RegExp(`height="${THUMB_H}"`))
  assert.match(open, /viewBox="0 0 1280 720"/)
  assert.match(svg, /<foreignObject[^>]*width="1280"[^>]*height="720"/)
  assert.match(svg, /xmlns="http:\/\/www\.w3\.org\/1999\/xhtml"/)
  assert.match(svg, /--primary:#123456/)
  assert.match(svg, /Receita 2026/)
})

test('deck: no webfonts in the card (fontAssets stay out)', () => {
  const svg = composeThumbnail({ kind: 'deck', title: 'Q3', slide: SLIDE }, TPL) as string
  assert.equal(svg.includes('@font-face'), false)
  assert.equal(svg.includes('data:font'), false)
})

test('deck: the slide is sanitized again (script, handlers, remote URLs)', () => {
  const evil = '<section onclick="x()"><script>alert(1)</script><img src="https://evil.test/a.png"><p style="background:url(https://evil.test/b.png)">hi</p></section>'
  const svg = composeThumbnail({ kind: 'deck', title: 'T', slide: evil }, null) as string
  assert.ok(svg)
  assert.equal(/<script|onclick|evil\.test/i.test(svg), false)
})

test('deck: a DS asset id resolves to the template art, only the id is stored', () => {
  const tpl = { ...TPL, iconAssets: [{ id: 'logo_a', dataUrl: 'data:image/png;base64,QUJD' }] }
  const svg = composeThumbnail({ kind: 'deck', title: 'T', slide: '<section><img data-ds-asset-id="logo_a"></section>' }, tpl) as string
  assert.ok(svg.includes('data:image/png;base64,QUJD'))
})

test('deck: no slide, or an empty one, is nothing to draw (null, the route answers 204)', () => {
  assert.equal(composeThumbnail({ kind: 'deck', title: 'T', slide: null }, TPL), null)
  assert.equal(composeThumbnail({ kind: 'deck', title: 'T', slide: '   ' }, TPL), null)
})

test('deck: over the cap the data-URL images become neutral boxes; still over, null', () => {
  // the slide itself is capped at 60,000 characters by the sanitizer, so the bytes come from what the server resolves: a DS asset is a data URL of any size
  const big = `data:image/png;base64,${'A'.repeat(MAX_THUMB_BYTES)}`
  const tpl = { ...TPL, iconAssets: [{ id: 'huge', dataUrl: big }] }
  const slide = '<section><p>keep this text</p><img data-ds-asset-id="huge" width="200" height="100" alt="x"></section>'
  const svg = composeThumbnail({ kind: 'deck', title: 'T', slide }, tpl) as string
  assert.ok(svg, 'the images are replaced, the slide fits')
  assert.ok(Buffer.byteLength(svg) <= MAX_THUMB_BYTES)
  assert.match(svg, /keep this text/)
  assert.equal(svg.includes('AAAAAAAA'), false)
  // tokens alone over the cap: nothing can be dropped to fit, so there is no thumbnail
  const tokens = { ...TPL, palette: [{ varName: '--x', value: 'a'.repeat(MAX_THUMB_BYTES + 10) }] }
  assert.equal(composeThumbnail({ kind: 'deck', title: 'T', slide: SLIDE }, tokens), null)
})

test('spreadsheet: plain SVG (no foreignObject), the first table 8 rows by 6 columns, header in the theme color, text escaped', () => {
  const rows = Array.from({ length: 20 }, (_, i) => [`R${i}`, i, i * 2, i * 3, i * 4, i * 5, 'EXTRA'])
  const spec = { sheets: [{ name: 'S', blocks: [{ kind: 'title', text: 'Orçamento' }, { kind: 'table', columns: ['a<b', 'B', 'C', 'D', 'E', 'F', 'G'].map((header) => ({ header })), rows }] }] }
  const svg = composeThumbnail({ kind: 'spreadsheet', title: 'Orçamento', spec }, TPL) as string
  assert.ok(svg)
  assert.equal(svg.includes('foreignObject'), false)
  assert.match(frame(svg), /width="640"[^>]*height="360"|height="360"[^>]*width="640"/)
  assert.match(svg, /a&lt;b/)
  assert.equal(svg.includes('a<b'), false)
  assert.match(svg, /R7/)
  assert.equal(svg.includes('R8'), false, 'the ninth row is not drawn')
  assert.equal(svg.includes('EXTRA'), false, 'the seventh column is not drawn')
  assert.match(svg.toLowerCase(), /#c0392b/, 'the header wears the theme accent')
})

test('spreadsheet: no table, or no sheet, still draws a frame; a hostile cell is text', () => {
  const svg = composeThumbnail({ kind: 'spreadsheet', title: 'X', spec: { sheets: [{ name: 'S', blocks: [{ kind: 'table', columns: [{ header: 'h' }], rows: [['<script>alert(1)</script>']] }] }] } }, null) as string
  assert.equal(svg.includes('<script'), false)
  assert.equal(composeThumbnail({ kind: 'spreadsheet', title: 'X', spec: { sheets: [] } }, null), null)
  assert.equal(composeThumbnail({ kind: 'spreadsheet', title: 'X', spec: null }, null), null)
})

test('spreadsheet: a long cell is cut by a character budget', () => {
  const spec = { sheets: [{ name: 'S', blocks: [{ kind: 'table', columns: [{ header: 'h' }], rows: [['x'.repeat(500)]] }] }] }
  const svg = composeThumbnail({ kind: 'spreadsheet', title: 'X', spec }, null) as string
  assert.equal(svg.includes('x'.repeat(100)), false)
})

test('document: the title, then about 8 lines of body with the markdown stripped', () => {
  const md = '# Plano anual\n\nUm **parágrafo** com [link](https://example.test) e `código`.\n\n## Metas\n\n- primeira\n- segunda\n\n' + 'linha\n\n'.repeat(30)
  const svg = composeThumbnail({ kind: 'document', title: 'Plano', markdown: md }, TPL) as string
  assert.ok(svg)
  assert.equal(svg.includes('foreignObject'), false)
  assert.match(svg, /Plano anual/)
  assert.match(svg, /parágrafo/)
  assert.equal(/\*\*|\]\(|`/.test(svg), false, 'markdown syntax is gone')
  assert.ok((svg.match(/<text\b/g) ?? []).length <= 14, 'a bounded number of lines')
})

test('document: empty markdown is nothing to draw; a script in the text is only text', () => {
  assert.equal(composeThumbnail({ kind: 'document', title: '', markdown: '  \n' }, null), null)
  const svg = composeThumbnail({ kind: 'document', title: 'T', markdown: '<script>alert(1)</script> texto' }, null) as string
  assert.equal(svg.includes('<script'), false)
})

test('the output never carries an on* handler, an external URL or a script, for any kind', () => {
  const kinds = [
    { kind: 'deck' as const, title: 'T', slide: '<section><a href="https://evil.test">x</a></section>' },
    { kind: 'spreadsheet' as const, title: 'T', spec: { sheets: [{ name: 'S', blocks: [{ kind: 'table', columns: [{ header: 'https://evil.test' }], rows: [] }] }] } },
    { kind: 'document' as const, title: 'T', markdown: '[x](https://evil.test)' },
  ]
  for (const k of kinds) {
    const svg = composeThumbnail(k, TPL)
    if (svg) assert.equal(/<script|\son\w+=|href="https?:|src="https?:|url\(https?:/i.test(svg), false, k.kind)
  }
})
