// htmlToXhtml: the slide as XML that is safe inside an SVG foreignObject (design-charts §5.6).
//   node --test server/domains/artifacts/thumbnails/xhtml.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from 'htmlparser2'
import { htmlToXhtml } from './xhtml.ts'

/** Problems of `xml` as XML: a tag closed by implication (it was never closed or overlapped), a stray `&`, a raw `<` in text. */
const wellFormed = (xml: string) => {
  const errors: string[] = []
  const stack: string[] = []
  const p = new Parser(
    {
      onopentag: (n) => void stack.push(n),
      onclosetag: (n, implied) => {
        if (implied || stack.pop() !== n) errors.push(`unbalanced ${n}`)
      },
    },
    { xmlMode: true, recognizeCDATA: true }
  )
  // htmlparser2 reports a self-closed tag as implied: write it as an open and a close tag first
  p.write(xml.replace(/<([\w:-]+)((?:[^<>"']|"[^"]*"|'[^']*')*?)\/>/g, '<$1$2></$1>'))
  p.end()
  if (stack.length) errors.push(`unclosed ${stack.join(',')}`)
  const outsideCdata = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
  if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/i.test(outsideCdata)) errors.push('stray ampersand')
  return errors
}

test('void tags, unquoted attributes and stray ampersands become well-formed XML', () => {
  const out = htmlToXhtml('<section class=a><p>Tom & Jerry<br><img src="data:image/png;base64,AAAA" alt=x></p></section>')
  assert.deepEqual(wellFormed(out), [])
  assert.match(out, /<br\s*\/>/)
  assert.match(out, /&amp;/)
})

test('style goes in CDATA, so a > or & in CSS does not break the XML', () => {
  const out = htmlToXhtml('<section><style>.a > .b{content:"&"}</style><p class="a"><b class="b">x</b></p></section>')
  assert.deepEqual(wellFormed(out), [])
  assert.match(out, /<!\[CDATA\[/)
  assert.match(out, /\.a > \.b/)
})

test('no script, no on* handler, no javascript: URL survives', () => {
  const out = htmlToXhtml('<section onclick="x()"><script>alert(1)</script><a href="javascript:alert(1)" onmouseover="y()">go</a><iframe src="https://evil.test"></iframe></section>')
  assert.equal(/<script|onclick|onmouseover|javascript:|<iframe/i.test(out), false)
})

test('external URLs are dropped; data: URLs stay', () => {
  const out = htmlToXhtml('<section style="background:url(https://evil.test/a.png)"><img src="https://evil.test/x.png"><img src="data:image/png;base64,AAAA"><link rel=stylesheet href="https://evil.test/c.css"></section>')
  assert.equal(out.includes('evil.test'), false)
  assert.equal(out.includes('data:image/png;base64,AAAA'), true)
})

test('a style block cannot @import or point at a remote url()', () => {
  const out = htmlToXhtml('<section><style>@import url(https://evil.test/a.css);.x{background:url("//evil.test/b.png")}</style></section>')
  assert.equal(out.includes('evil.test'), false)
})

test('the CDATA terminator inside CSS cannot close the section early', () => {
  const out = htmlToXhtml('<section><style>.a{content:"]]>"}</style><p>after</p></section>')
  assert.deepEqual(wellFormed(out), [])
  assert.match(out, /after/)
})
