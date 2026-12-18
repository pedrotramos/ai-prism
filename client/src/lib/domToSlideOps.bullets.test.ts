// A CSS list marker is not DOM text: the extractor must model it as bullet info on the item's text op, or the .pptx loses it.
// The DOM is faked (node:test has none); client/e2e covers the real browser.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractSlideOps } from './domToSlideOps.ts'

type Style = Record<string, string>
interface Fake {
  nodeType: 1
  tagName: string
  attrs: Record<string, string>
  style: Style
  marker?: Style
  childNodes: Array<Fake | { nodeType: 3; textContent: string }>
  children: Fake[]
  parentElement: Fake | null
  rect: { left: number; top: number; width: number; height: number }
}
const text = (t: string) => ({ nodeType: 3 as const, textContent: t })
const el = (tagName: string, rect: Fake['rect'], style: Style, kids: Array<Fake | string> = [], attrs: Record<string, string> = {}, marker?: Style): Fake => {
  const childNodes = kids.map((k) => (typeof k === 'string' ? text(k) : k))
  const f: Fake = {
    nodeType: 1, tagName, attrs, style, marker, childNodes,
    children: childNodes.filter((c): c is Fake => c.nodeType === 1), parentElement: null, rect,
  }
  for (const c of f.children) c.parentElement = f
  return Object.assign(f, {
    getBoundingClientRect: () => ({ ...f.rect, right: f.rect.left + f.rect.width, bottom: f.rect.top + f.rect.height }),
    getAttribute: (n: string) => f.attrs[n] ?? null,
    hasAttribute: (n: string) => n in f.attrs,
    closest: () => null,
  })
}
const BASE: Style = { display: 'block', opacity: '1', visibility: 'visible', backgroundColor: 'rgba(0, 0, 0, 0)', fontFamily: 'Arial', fontSize: '24px', fontWeight: '400', fontStyle: 'normal', color: 'rgb(20, 30, 40)', letterSpacing: 'normal', lineHeight: '30px', textAlign: 'left', textTransform: 'none', paddingLeft: '0px', paddingRight: '0px', paddingTop: '0px', paddingBottom: '0px', objectFit: 'fill', listStyleType: 'none', listStylePosition: 'outside' }
// the mixed-container path measures a direct text node with a Range: its rect is the owning item's first line
const rangeRect = { left: 140, top: 100, width: 60, height: 30, right: 200, bottom: 130 }
const win = {
  document: { createRange: () => ({ selectNode() {}, getBoundingClientRect: () => rangeRect }) },
  getComputedStyle: (e: Fake, pseudo?: string) => {
    const s = { ...BASE, ...(pseudo === '::marker' ? { ...e.style, ...(e.marker || {}) } : e.style) }
    return new Proxy({}, { get: (_t, k) => (k in s ? s[k as string] : '') })
  },
} as unknown as Window & typeof globalThis

const LI: Style = { display: 'list-item', listStyleType: 'disc' }
const li = (top: number, label: string, style: Style = {}, marker?: Style, attrs: Record<string, string> = {}, extra: Array<Fake | string> = []) =>
  el('LI', { left: 140, top, width: 600, height: 30 }, { ...LI, ...style }, [label, ...extra], attrs, marker)
const slideOf = (...kids: Fake[]) => el('SECTION', { left: 0, top: 0, width: 1280, height: 720 }, {}, kids) as unknown as Element
const textOps = (root: Element) => extractSlideOps(root, win).filter((o) => o.type === 'text') as unknown as Array<{ x: number; w: number; runs: Array<{ text: string; color: string }>; bullet?: Record<string, unknown> }>

test('a ul item becomes a text op carrying a native disc bullet; the box grows left over the marker gutter', () => {
  const ul = el('UL', { left: 100, top: 100, width: 700, height: 100 }, { paddingLeft: '40px' }, [li(100, 'um'), li(130, 'dois'), li(160, 'três')])
  const ops = textOps(slideOf(ul))
  assert.equal(ops.length, 3)
  for (const o of ops) {
    assert.equal(o.bullet?.kind, 'char')
    assert.equal(o.bullet?.char, '•')
    assert.equal(o.bullet?.level, 0)
  }
  const indent = ops[0]!.bullet!.indent as number
  assert.ok(indent > 0 && indent <= 40, `indent ${indent}`)
  assert.equal(ops[0]!.x, 140 - indent) // the text itself stays where the browser puts it
})

test('list-style none emits no bullet', () => {
  const ul = el('UL', { left: 100, top: 100, width: 700, height: 30 }, {}, [li(100, 'sem', { listStyleType: 'none' })])
  assert.equal(textOps(slideOf(ul))[0]!.bullet, undefined)
})

test('ol items carry the numbering style and each item its own start (start attr, value attr)', () => {
  const ol = el('OL', { left: 100, top: 100, width: 700, height: 100 }, { paddingLeft: '40px' }, [
    li(100, 'a', { listStyleType: 'decimal' }), li(130, 'b', { listStyleType: 'decimal' }), li(160, 'c', { listStyleType: 'decimal' }, undefined, { value: '9' }), li(190, 'd', { listStyleType: 'decimal' }),
  ], { start: '3' })
  const b = textOps(slideOf(ol)).map((o) => o.bullet!)
  assert.deepEqual(b.map((x) => [x.kind, x.style, x.start]), [['num', 'arabicPeriod', 3], ['num', 'arabicPeriod', 4], ['num', 'arabicPeriod', 9], ['num', 'arabicPeriod', 10]])
})

test('alpha and roman list styles map to the matching numbering scheme; circle and square to characters', () => {
  const mk = (t: string) => textOps(slideOf(el('OL', { left: 100, top: 100, width: 700, height: 30 }, {}, [li(100, 'x', { listStyleType: t })])))[0]!.bullet!
  assert.equal(mk('lower-alpha').style, 'alphaLcPeriod')
  assert.equal(mk('upper-alpha').style, 'alphaUcPeriod')
  assert.equal(mk('lower-roman').style, 'romanLcPeriod')
  assert.equal(mk('upper-roman').style, 'romanUcPeriod')
  assert.equal(mk('circle').char, '◦')
  assert.equal(mk('square').char, '▪')
  assert.equal(mk('"→ "').char, '→')
})

test('nested list: the inner item is level 1, and the outer item\'s own text keeps its bullet', () => {
  const inner = el('UL', { left: 180, top: 130, width: 600, height: 30 }, { paddingLeft: '40px' }, [li(130, 'filho')])
  inner.children[0]!.rect = { left: 220, top: 130, width: 560, height: 30 }
  const outer = li(100, 'pai', {}, undefined, {}, [inner])
  const ul = el('UL', { left: 100, top: 100, width: 700, height: 60 }, { paddingLeft: '40px' }, [outer])
  const ops = textOps(slideOf(ul))
  const byText = Object.fromEntries(ops.map((o) => [o.runs[0]!.text.trim(), o]))
  assert.equal(byText['filho']!.bullet?.level, 1)
  assert.equal(byText['pai']!.bullet?.level, 0)
})

test('the marker colour comes from ::marker computed style, else the item colour (never a DS-specific value)', () => {
  const tinted = li(100, 'cor', {}, { color: 'rgb(255, 0, 0)' })
  const plain = li(130, 'igual')
  const ops = textOps(slideOf(el('UL', { left: 100, top: 100, width: 700, height: 60 }, { paddingLeft: '40px' }, [tinted, plain])))
  assert.equal(ops[0]!.bullet!.color, 'FF0000')
  assert.equal(ops[1]!.bullet!.color, '141E28')
})

test('a non-list text leaf stays bullet-free', () => {
  const p = el('P', { left: 100, top: 100, width: 600, height: 30 }, {}, ['texto'])
  assert.equal(textOps(slideOf(p))[0]!.bullet, undefined)
})

test('an item whose text sits in an inline element and that also holds a nested list keeps its marker on that text', () => {
  const strong = el('STRONG', { left: 140, top: 100, width: 60, height: 30 }, { display: 'inline' }, ['pai'])
  const inner = el('UL', { left: 180, top: 130, width: 600, height: 30 }, { paddingLeft: '40px' }, [li(130, 'filho')])
  inner.children[0]!.rect = { left: 220, top: 130, width: 560, height: 30 }
  const outer = el('LI', { left: 140, top: 100, width: 640, height: 60 }, { ...LI }, [strong, inner])
  const ops = textOps(slideOf(el('UL', { left: 100, top: 100, width: 700, height: 60 }, { paddingLeft: '40px' }, [outer])))
  const byText = Object.fromEntries(ops.map((o) => [o.runs[0]!.text.trim(), o]))
  assert.equal(byText['pai']!.bullet?.level, 0)
  assert.equal(byText['filho']!.bullet?.level, 1)
  assert.equal(ops.filter((o) => o.bullet).length, 2) // one marker per item, never doubled
})

test('an item with no text at all (only a nested list) gives its marker to nobody else', () => {
  const inner = el('UL', { left: 180, top: 130, width: 600, height: 30 }, { paddingLeft: '40px' }, [li(130, 'filho')])
  inner.children[0]!.rect = { left: 220, top: 130, width: 560, height: 30 }
  const outer = el('LI', { left: 140, top: 100, width: 640, height: 60 }, { ...LI }, [inner])
  const ops = textOps(slideOf(el('UL', { left: 100, top: 100, width: 700, height: 60 }, { paddingLeft: '40px' }, [outer])))
  assert.equal(ops.length, 1)
  assert.equal(ops[0]!.bullet?.level, 1)
})
