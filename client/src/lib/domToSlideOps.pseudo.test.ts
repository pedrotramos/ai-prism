// ::before / ::after: a DS draws bullets, rules and arrows with pseudo-elements, which are not DOM nodes. The extractor reads their computed
// style: a painted box becomes a rect op, a text marker on a list item becomes the item's native bullet (hanging indent kept), a text arrow a text op.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractSlideOps } from './domToSlideOps.ts'

type Style = Record<string, string>
interface Fake { nodeType: 1; tagName: string; style: Style; pseudo: Record<string, Style>; childNodes: Array<Fake | { nodeType: 3; textContent: string }>; children: Fake[]; parentElement: Fake | null; rect: { left: number; top: number; width: number; height: number } }
const text = (t: string) => ({ nodeType: 3 as const, textContent: t })
const el = (tagName: string, rect: Fake['rect'], style: Style, kids: Array<Fake | string> = [], pseudo: Fake['pseudo'] = {}): Fake => {
  const childNodes = kids.map((k) => (typeof k === 'string' ? text(k) : k))
  const f: Fake = { nodeType: 1, tagName, style, pseudo, childNodes, children: childNodes.filter((c): c is Fake => c.nodeType === 1), parentElement: null, rect }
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
    const s: Style = pseudo && e.pseudo[pseudo] ? { ...BASE, position: 'absolute', ...e.pseudo[pseudo] } : pseudo ? { ...BASE } : { ...BASE, ...e.style }
    return new Proxy({}, { get: (_t, k) => (k in s ? s[k as string] : '') })
  },
} as unknown as Window & typeof globalThis
const slideOf = (...kids: Fake[]) => el('SECTION', { left: 0, top: 0, width: 1280, height: 720 }, {}, kids) as unknown as Element
const ops = (root: Element) => extractSlideOps(root, win) as unknown as Array<Record<string, any>>

// the reference pattern: ul.bullets li{position:relative;padding-left:24px} li::before{content:"";position:absolute;left:0;top:9px;width:9px;height:9px;border-radius:2px;background:#e8472b}
test('a ::before dot with a background becomes a rect op at its absolute position inside the containing li', () => {
  const li = el('LI', { left: 140, top: 200, width: 600, height: 30 }, { position: 'relative', paddingLeft: '24px' }, ['uma frase'],
    { '::before': { content: '""', left: '0px', top: '9px', width: '9px', height: '9px', borderTopLeftRadius: '2px', backgroundColor: 'rgb(232, 71, 43)' } })
  const rect = ops(slideOf(li)).find((o) => o.type === 'rect' && o.w === 9)
  assert.ok(rect, 'rect op for the dot')
  assert.equal(rect!.x, 140)
  assert.equal(rect!.y, 209)
  assert.equal(rect!.h, 9)
  assert.equal(rect!.fill, 'E8472B')
  assert.equal(rect!.radius, 2)
})

test('the ::before rect is painted before the element\'s text (it sits under it) and ::after after', () => {
  const li = el('LI', { left: 140, top: 200, width: 600, height: 30 }, { position: 'relative' }, ['txt'],
    { '::before': { content: '""', left: '0px', top: '0px', width: '4px', height: '4px', backgroundColor: 'rgb(1, 2, 3)' }, '::after': { content: '""', right: '0px', top: '0px', width: '5px', height: '5px', backgroundColor: 'rgb(9, 8, 7)' } })
  const o = ops(slideOf(li))
  const b = o.findIndex((x) => x.type === 'rect' && x.w === 4)
  const t = o.findIndex((x) => x.type === 'text')
  const a = o.findIndex((x) => x.type === 'rect' && x.w === 5)
  assert.ok(b >= 0 && t >= 0 && a >= 0)
  assert.ok(b < t && t < a, `${b} ${t} ${a}`)
  assert.equal(o[a]!.x, 140 + 600 - 5)
})

test('a rule drawn with ::before spanning left:0/right:0 is a full-width rect', () => {
  const d = el('DIV', { left: 100, top: 300, width: 800, height: 30 }, { position: 'relative' }, [],
    { '::before': { content: '""', left: '0px', right: '0px', top: '13px', height: '2px', width: '800px', backgroundColor: 'rgb(200, 200, 200)' } })
  const rect = ops(slideOf(d)).find((o) => o.type === 'rect' && o.h === 2)
  assert.ok(rect)
  assert.equal(rect!.w, 800)
  assert.equal(rect!.h, 2)
  assert.equal(rect!.y, 313)
})

test('a text marker ::before on a list item is the item\'s native bullet, hanging by the gutter', () => {
  const li = el('LI', { left: 140, top: 100, width: 600, height: 30 }, { display: 'list-item', listStyleType: 'none', position: 'relative', paddingLeft: '28px' }, ['texto longo'],
    { '::before': { content: '"•"', left: '0px', top: '0px', width: 'auto', height: 'auto', color: 'rgb(232, 71, 43)' } })
  const t = ops(slideOf(li)).find((o) => o.type === 'text')
  assert.ok(t?.bullet, 'bullet on the text op')
  assert.equal(t!.bullet.kind, 'char')
  assert.equal(t!.bullet.char, '•')
  assert.equal(t!.bullet.color, 'E8472B')
  assert.equal(t!.bullet.indent, 28)
  assert.ok(!ops(slideOf(li)).some((o) => o.type === 'text' && o.runs?.some((r: any) => r.text === '•')), 'the marker is not duplicated as text')
})

test('an inline text ::after (an arrow) becomes a trailing run on the element\'s text', () => {
  const d = el('DIV', { left: 100, top: 300, width: 300, height: 30 }, { display: 'block' }, ['Passo'], { '::after': { content: '"→"', position: 'static', display: 'inline', color: 'rgb(232, 71, 43)' } })
  const t = ops(slideOf(d)).find((o) => o.type === 'text')
  assert.ok(t)
  assert.equal(t!.runs.map((r: any) => r.text).join(''), 'Passo→')
  assert.equal(t!.runs.at(-1).color, 'E8472B')
})

test('content:none, an unpainted box, or display:none pseudo-elements add nothing', () => {
  const li = el('LI', { left: 140, top: 200, width: 600, height: 30 }, { position: 'relative' }, ['x'],
    { '::before': { content: 'none', width: '9px', height: '9px', backgroundColor: 'rgb(1, 2, 3)' }, '::after': { content: '""', width: '9px', height: '9px', display: 'none', backgroundColor: 'rgb(1, 2, 3)' } })
  assert.deepEqual(ops(slideOf(li)).filter((o) => o.type === 'rect' && o.w !== 1280), []) // only the slide's own background rect
})
