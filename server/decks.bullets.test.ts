// The exported .pptx must carry native PowerPoint bullets for list-item text ops (a:buChar / a:buAutoNum with marL/indent),
// not raster and not plain text.
import test from 'node:test'
import assert from 'node:assert/strict'
import JSZip from 'jszip'
import { renderPptxFromOps } from './decks.ts'

const run = (text: string, color = '141E28') => ({ text, font: 'Arial', size: 13.5, color, bold: false, italic: false, tracking: 0 })
const op = (y: number, text: string, bullet?: Record<string, unknown>, color?: string) => ({ type: 'text', x: 100, y, w: 600, h: 30, runs: [run(text, color)], align: 'left' as const, valign: 'top' as const, lineHeight: 1.25, ...(bullet ? { bullet } : {}) })
const slideXml = async (ops: unknown[]) => {
  const buf = await renderPptxFromOps({ title: 't' }, [{ w: 1280, h: 720, ops: ops as never }])
  return (await JSZip.loadAsync(buf)).file('ppt/slides/slide1.xml')!.async('string')
}

test('a char bullet op writes a:buChar with a hanging marL/indent from the op indent', async () => {
  const xml = await slideXml([op(100, 'um', { kind: 'char', char: '•', color: '141E28', indent: 31, level: 0 })])
  assert.match(xml, /<a:buChar char="&#x2022;"\/>/)
  const m = /marL="(\d+)" indent="-(\d+)"/.exec(xml)
  assert.ok(m, 'marL/indent present')
  assert.equal(m![1], m![2])
  assert.ok(Number(m![1]) > 0)
})

test('a numbered bullet op writes a:buAutoNum with its type and startAt', async () => {
  const xml = await slideXml([op(100, 'a', { kind: 'num', style: 'alphaLcPeriod', start: 4, color: '141E28', indent: 31, level: 0 })])
  assert.match(xml, /<a:buAutoNum type="alphaLcPeriod" startAt="4"\/>/)
})

test('a marker colour that differs from the text colour writes a:buClr; the same colour writes none', async () => {
  const diff = await slideXml([op(100, 'x', { kind: 'char', char: '•', color: 'FF0000', indent: 20, level: 0 })])
  assert.match(diff, /<a:buClr><a:srgbClr val="FF0000"\/><\/a:buClr><a:buSzPct/)
  const same = await slideXml([op(100, 'x', { kind: 'char', char: '•', color: '141E28', indent: 20, level: 0 })])
  assert.ok(!same.includes('<a:buClr>'))
})

test('buClr lands on the right paragraph when bullet and plain ops are mixed', async () => {
  const xml = await slideXml([
    op(10, 'plain'),
    op(40, 'one', { kind: 'char', char: '•', color: 'FF0000', indent: 20, level: 0 }),
    op(70, 'two', { kind: 'char', char: '•', color: '141E28', indent: 20, level: 0 }),
    op(100, 'three', { kind: 'char', char: '•', color: '00FF00', indent: 20, level: 0 }),
  ])
  const clr = [...xml.matchAll(/<a:buClr><a:srgbClr val="([0-9A-F]{6})"\/><\/a:buClr>/g)].map((m) => m[1])
  assert.deepEqual(clr, ['FF0000', '00FF00'])
  assert.ok(xml.indexOf('FF0000') < xml.indexOf('>one<') && xml.indexOf('>three<') > xml.indexOf('00FF00'))
})

test('an op without bullet info keeps today\'s output (no bullet, a:buNone)', async () => {
  const xml = await slideXml([op(100, 'plain')])
  assert.ok(xml.includes('<a:buNone/>'))
  assert.ok(!xml.includes('a:buChar') && !xml.includes('a:buAutoNum'))
})

test('a bullet char outside the BMP-safe set falls back to the default dot instead of aborting the op', async () => {
  const xml = await slideXml([op(100, 'x', { kind: 'char', char: '😀', color: '141E28', indent: 20, level: 0 })])
  assert.match(xml, /<a:buChar char="&#x2022;"\/>|<a:buChar char="•"\/>/)
})
