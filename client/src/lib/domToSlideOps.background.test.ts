// The slide's page background is painted by the document (body/html), not by the <section>: the .pptx must take the first painted background walking up from
// the slide root, or a cream HTML page exports as white. The DOM is faked (node:test has none); the real export is covered by the P2 visual check.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractSlideOps } from './domToSlideOps.ts'

type Style = Record<string, string>
const CLEAR = 'rgba(0, 0, 0, 0)'
interface Fake { nodeType: 1; tagName: string; style: Style; children: Fake[]; childNodes: Fake[]; parentElement: Fake | null }
const el = (tagName: string, style: Style, kids: Fake[] = []): Fake => {
  const f = { nodeType: 1 as const, tagName, style, children: kids, childNodes: kids, parentElement: null as Fake | null }
  for (const k of kids) k.parentElement = f
  return Object.assign(f, {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720 }),
    getAttribute: () => null,
    hasAttribute: () => false,
    closest: () => null,
  })
}
const BASE: Style = { display: 'block', opacity: '1', visibility: 'visible', backgroundColor: CLEAR }
const win = {
  document: { createRange: () => ({ selectNode() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }) }) },
  getComputedStyle: (e: Fake) => {
    const s = { ...BASE, ...e.style }
    return new Proxy({}, { get: (_t, k) => (k in s ? s[k as string] : '') })
  },
} as unknown as Window & typeof globalThis

const page = (html: string, body: string, section: string) => {
  const sec = el('SECTION', { backgroundColor: section })
  el('HTML', { backgroundColor: html }, [el('BODY', { backgroundColor: body }, [sec])])
  return sec as unknown as Element
}
const bgFill = (root: Element) => {
  const first = extractSlideOps(root, win)[0] as unknown as { type: string; w: number; fill: string }
  assert.equal(first.type, 'rect')
  assert.equal(first.w, 1280)
  return first.fill
}

test('an opaque section background wins over the page', () => {
  assert.equal(bgFill(page('rgb(1, 1, 1)', 'rgb(2, 2, 2)', 'rgb(10, 20, 30)')), '0A141E')
})

test('a transparent section takes the body background (the cream page)', () => {
  assert.equal(bgFill(page(CLEAR, 'rgb(246, 242, 234)', CLEAR)), 'F6F2EA')
})

test('a transparent section and body take the html background', () => {
  assert.equal(bgFill(page('rgb(246, 242, 234)', CLEAR, CLEAR)), 'F6F2EA')
})

test('everything transparent keeps the white default', () => {
  assert.equal(bgFill(page(CLEAR, CLEAR, CLEAR)), 'FFFFFF')
})

test('a translucent section composites over the page behind it', () => {
  assert.equal(bgFill(page(CLEAR, 'rgb(200, 100, 0)', 'rgba(0, 0, 0, 0.5)')), '643200')
})
