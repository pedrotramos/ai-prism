// P1 (design-deck-generation §14, row 6a): a one-sided CSS border (`border-top:2px solid accent`, a left accent bar) used to be exported as the
// whole rectangle's outline. A uniform border stays a rect `line`; any other border is one thin filled rect per painted side.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractSlideOps } from './domToSlideOps.ts'

type Style = Record<string, string>
interface Fake { nodeType: 1; tagName: string; style: Style; childNodes: Array<Fake | { nodeType: 3; textContent: string }>; children: Fake[]; parentElement: Fake | null; rect: { left: number; top: number; width: number; height: number } }
const el = (tagName: string, rect: Fake['rect'], style: Style, kids: Array<Fake | string> = []): Fake => {
  const childNodes = kids.map((k) => (typeof k === 'string' ? { nodeType: 3 as const, textContent: k } : k))
  const f: Fake = { nodeType: 1, tagName, style, childNodes, children: childNodes.filter((c): c is Fake => c.nodeType === 1), parentElement: null, rect }
  for (const c of f.children) c.parentElement = f
  return Object.assign(f, {
    getBoundingClientRect: () => ({ ...f.rect, right: f.rect.left + f.rect.width, bottom: f.rect.top + f.rect.height }),
    getAttribute: () => null, hasAttribute: () => false, closest: () => null,
  })
}
const BASE: Style = { display: 'block', opacity: '1', visibility: 'visible', backgroundColor: 'rgba(0, 0, 0, 0)', fontFamily: 'Arial', fontSize: '24px', fontWeight: '400', fontStyle: 'normal', color: 'rgb(20, 30, 40)', letterSpacing: 'normal', lineHeight: '30px', textAlign: 'left', textTransform: 'none', paddingLeft: '0px', paddingRight: '0px', paddingTop: '0px', paddingBottom: '0px', objectFit: 'fill', listStyleType: 'none', listStylePosition: 'outside', content: 'none', position: 'static', borderTopLeftRadius: '0px' }
const win = {
  document: { createRange: () => ({ selectNode() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }) }) },
  getComputedStyle: (e: Fake, pseudo?: string) => {
    const s: Style = pseudo ? { ...BASE } : { ...BASE, ...e.style }
    return new Proxy({}, { get: (_t, k) => (k in s ? s[k as string] : '') })
  },
} as unknown as Window & typeof globalThis
const slideOf = (...kids: Fake[]) => el('SECTION', { left: 0, top: 0, width: 1280, height: 720 }, {}, kids) as unknown as Element
const ops = (root: Element) => extractSlideOps(root, win) as unknown as Array<Record<string, any>>
// the extractor always paints the stage background first; only the element's own rects are under test
const rects = (o: Array<Record<string, any>>) => o.filter((x) => x.type === 'rect' && !(x.w === 1280 && x.h === 720))

const ACCENT = 'rgb(232, 71, 43)'
const side = (s: 'Top' | 'Right' | 'Bottom' | 'Left', w: string, color = ACCENT): Style => ({ [`border${s}Width`]: w, [`border${s}Color`]: color, [`border${s}Style`]: w === '0px' ? 'none' : 'solid' })
const none = (s: 'Top' | 'Right' | 'Bottom' | 'Left') => side(s, '0px', 'rgba(0, 0, 0, 0)')
const BOX = { left: 100, top: 100, width: 400, height: 120 }

test('a top-only rule becomes ONE thin filled rect and no outline', () => {
  const card = el('DIV', BOX, { ...side('Top', '2px'), ...none('Right'), ...none('Bottom'), ...none('Left') })
  const r = rects(ops(slideOf(card)))
  assert.equal(r.length, 1)
  assert.equal(r[0]!.fill, 'E8472B')
  assert.equal(r[0]!.line, null)
  assert.deepEqual([r[0]!.x, r[0]!.y, r[0]!.w, r[0]!.h], [100, 100, 400, 2])
})

test('a left-only accent bar is kept as a rect along the left edge', () => {
  const card = el('DIV', BOX, { ...none('Top'), ...none('Right'), ...none('Bottom'), ...side('Left', '4px', 'rgb(10, 20, 30)') })
  const r = rects(ops(slideOf(card)))
  assert.equal(r.length, 1)
  assert.equal(r[0]!.fill, '0A141E')
  assert.equal(r[0]!.line, null)
  assert.deepEqual([r[0]!.x, r[0]!.y, r[0]!.w, r[0]!.h], [100, 100, 4, 120])
})

test('bottom and right sides sit on the far edges of the box', () => {
  const card = el('DIV', BOX, { ...none('Top'), ...side('Right', '3px'), ...side('Bottom', '2px'), ...none('Left') })
  const r = rects(ops(slideOf(card)))
  assert.equal(r.length, 2)
  const bottom = r.find((x) => x.h === 2)!
  const right = r.find((x) => x.w === 3)!
  assert.deepEqual([bottom.x, bottom.y, bottom.w], [100, 218, 400])
  assert.deepEqual([right.x, right.y, right.h], [497, 100, 120])
})

test('a one-sided border on a filled card keeps the fill rect (no line) plus the side rect', () => {
  const card = el('DIV', BOX, { backgroundColor: 'rgb(250, 250, 250)', ...side('Top', '2px'), ...none('Right'), ...none('Bottom'), ...none('Left') })
  const r = rects(ops(slideOf(card)))
  assert.equal(r.length, 2)
  const fill = r.find((x) => x.fill === 'FAFAFA')!
  assert.equal(fill.line, null)
  assert.ok(r.some((x) => x.fill === 'E8472B' && x.h === 2))
})

test('a uniform border stays a single rect with an outline', () => {
  const card = el('DIV', BOX, { ...side('Top', '2px'), ...side('Right', '2px'), ...side('Bottom', '2px'), ...side('Left', '2px') })
  const r = rects(ops(slideOf(card)))
  assert.equal(r.length, 1)
  assert.equal(r[0]!.fill, null)
  assert.equal(r[0]!.line.color, 'E8472B')
  assert.ok(r[0]!.line.width > 0)
})

test('four painted sides of different widths or colours become four rects, no outline', () => {
  const card = el('DIV', BOX, { ...side('Top', '4px'), ...side('Right', '1px', 'rgb(0, 0, 0)'), ...side('Bottom', '1px', 'rgb(0, 0, 0)'), ...side('Left', '1px', 'rgb(0, 0, 0)') })
  const r = rects(ops(slideOf(card)))
  assert.equal(r.length, 4)
  assert.ok(r.every((x) => x.line === null))
})
