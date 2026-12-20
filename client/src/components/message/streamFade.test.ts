// smooth-stream fade-in: the live tail's new text is wrapped per frame in a span (CSS animates it once, on mount); old text is never re-wrapped.
//   node --test client/src/components/message/streamFade.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { newFadeState, fadePlugin, commitFade, SETTLE_MS } from './streamFade.ts'

type N = { type: string; tagName?: string; value?: string; properties?: any; children?: N[] }
const text = (value: string): N => ({ type: 'text', value })
const el = (tagName: string, children: N[]): N => ({ type: 'element', tagName, properties: {}, children })
const root = (children: N[]): N => ({ type: 'root', children })
const run = (st: ReturnType<typeof newFadeState>, tree: N) => (fadePlugin(st)()(tree as any), tree)
// the shape: text stays text, a fade span shows as [..]
const shape = (n: N): string => (n.type === 'text' ? n.value! : n.tagName === 'span' && n.properties?.className?.includes('sf') ? `[${n.children!.map(shape).join('')}]` : n.tagName ? `<${n.tagName}>${n.children!.map(shape).join('')}</${n.tagName}>` : n.children!.map(shape).join(''))

test('the first render is one fading span; the total is recorded', () => {
  const st = newFadeState()
  assert.equal(shape(run(st, root([el('p', [text('hello')])]))), '<p>[hello]</p>')
  assert.equal(st.total, 5)
})

test('each frame adds its own span; earlier spans keep their text exactly', () => {
  const st = newFadeState()
  run(st, root([el('p', [text('hello')])]))
  commitFade(st, 0)
  assert.equal(shape(run(st, root([el('p', [text('hello wor')])]))), '<p>[hello][ wor]</p>')
  commitFade(st, 16)
  assert.equal(shape(run(st, root([el('p', [text('hello world')])]))), '<p>[hello][ wor][ld]</p>')
})

test('text that settled long ago is plain: no span, so nothing re-animates and the DOM stays small', () => {
  const st = newFadeState()
  run(st, root([el('p', [text('hello')])]))
  commitFade(st, 0)
  run(st, root([el('p', [text('hello wor')])]))
  commitFade(st, 100)
  run(st, root([el('p', [text('hello world')])]))
  commitFade(st, SETTLE_MS + 50)
  assert.equal(shape(run(st, root([el('p', [text('hello world!!')])]))), '<p>hello[ wor][ld][!!]</p>')
})

test('offsets run across inline elements and a text node is split where a boundary falls inside it', () => {
  const st = newFadeState()
  run(st, root([el('p', [text('ab '), el('strong', [text('cd')])])]))
  commitFade(st, 0)
  assert.equal(shape(run(st, root([el('p', [text('ab '), el('strong', [text('cdef')])])]))), '<p>[ab ]<strong>[cd][ef]</strong></p>')
})

test('code blocks are left alone: no span inside <pre>, and its text is not counted', () => {
  const st = newFadeState()
  const tree = run(st, root([el('pre', [el('code', [text('const x = 1')])]), el('p', [text('after')])]))
  assert.equal(shape(tree), '<pre><code>const x = 1</code></pre><p>[after]</p>')
  assert.equal(st.total, 5)
})

test('text that shrinks (a held-back mark, a construct that closed) resets the boundaries instead of throwing', () => {
  const st = newFadeState()
  run(st, root([el('p', [text('hello world')])]))
  commitFade(st, 0)
  run(st, root([el('p', [text('hello world!')])]))
  commitFade(st, 10)
  assert.equal(shape(run(st, root([el('p', [text('hello')])]))), '<p>[hello]</p>')
  commitFade(st, 20)
  assert.equal(shape(run(st, root([el('p', [text('hello!')])]))), '<p>[hello][!]</p>')
})

test('the number of spans stays bounded by the settle window, not by the length of the block', () => {
  const st = newFadeState()
  let s = ''
  let n = 0
  for (let t = 0; t < 20000; t += 16) {
    s += 'word '
    const tree = run(st, root([el('p', [text(s)])]))
    commitFade(st, t)
    n = Math.max(n, tree.children![0]!.children!.length)
  }
  assert.ok(n <= Math.ceil(SETTLE_MS / 16) + 3, `max children ${n}`)
})
