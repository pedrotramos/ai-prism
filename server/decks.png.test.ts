// The exported .pptx must carry bytes that match the declared type: a .png part is a PNG, never SVG text (decks.ts PNG fallback).
import test from 'node:test'
import assert from 'node:assert/strict'
import JSZip from 'jszip'
import { renderPptxFromOps } from './decks.ts'

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><circle cx="20" cy="20" r="16" fill="#ff3621"/></svg>'
const svgUrl = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64')

test('an inline-SVG image op never leaves SVG bytes in a .png part', async () => {
  const buf = await renderPptxFromOps({ title: 't' }, [{ w: 1280, h: 720, ops: [{ type: 'image', x: 10, y: 10, w: 80, h: 80, dataUrl: svgUrl }] }])
  const zip = await JSZip.loadAsync(buf)
  const media = Object.keys(zip.files).filter((n) => n.startsWith('ppt/media/') && !zip.files[n]!.dir)
  assert.ok(media.some((n) => /\.png$/i.test(n)) && media.some((n) => /\.svg$/i.test(n)), `parts: ${media}`)
  for (const name of media) {
    const bytes = await zip.file(name)!.async('nodebuffer')
    if (/\.png$/i.test(name)) assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], `${name} is not a PNG`)
    if (/\.svg$/i.test(name)) assert.match(bytes.toString('utf8', 0, 400), /<svg/i, `${name} is not SVG`)
  }
})
