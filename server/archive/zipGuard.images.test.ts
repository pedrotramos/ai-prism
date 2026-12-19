// Images nested in a zip reach the model (release 2.1.0, zip-nested-assets): any depth, labeled by path, capped, skips named.
//
//   node --test server/archive/zipGuard.images.test.ts
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { extractZip } from './zipGuard.ts'
import { ARCHIVE_LIMITS } from './limits.ts'
import { buildBundle } from './bundle.ts'
import { benignZip, craftZip } from '../../tests/helpers/zipcraft.mjs'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)])
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 3)])

type Over = Partial<{ -readonly [K in keyof typeof ARCHIVE_LIMITS]: (typeof ARCHIVE_LIMITS)[K] }>
const run = (buf: Buffer, over: Over = {}, withImages = true) =>
  extractZip(buf, { limits: { ...ARCHIVE_LIMITS, ...over } as typeof ARCHIVE_LIMITS, maxMembers: 50, textChars: 200_000, withImages })
const reason = (r: { skipped: Array<{ path: string; reason: string }> }, p: string) => r.skipped.find((s) => s.path === p)?.reason

const site = () => benignZip({
  'index.html': '<img src="assets/img/logo.png"><img src="assets/deep/a/b/chart.png">',
  'assets/img/logo.png': PNG,
  'assets/deep/a/b/chart.png': PNG,
  'assets/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>',
  '__MACOSX/assets/img/._logo.png': PNG,
  '.DS_Store': Buffer.from([0, 0, 0, 1]),
})

describe('nested images', () => {
  test('png at any depth become images labeled by their path; html and svg stay text', async () => {
    const r = await run(await site())
    assert.deepEqual(r.images!.map((i) => i.path).sort(), ['assets/deep/a/b/chart.png', 'assets/img/logo.png'])
    assert.ok(r.images!.every((i) => i.mime === 'image/png' && Buffer.from(i.data).equals(PNG)))
    assert.deepEqual(r.members.map((m) => m.path).sort(), ['assets/icon.svg', 'index.html'])
    assert.equal(reason(r, '__MACOSX/assets/img/._logo.png'), 'hidden')
    assert.equal(reason(r, '.DS_Store'), 'hidden')
  })
  test('without withImages (projects) an image is still unsupported_type', async () => {
    const r = await run(await site(), {}, false)
    assert.equal(r.images?.length ?? 0, 0)
    assert.equal(reason(r, 'assets/img/logo.png'), 'unsupported_type')
  })
  test('a zip of only images is not empty', async () => {
    const r = await run(await benignZip({ 'a/b/x.jpg': JPG }))
    assert.equal(r.images![0]!.mime, 'image/jpeg')
  })
  test('content that is not the image its extension says is skipped type_mismatch', async () => {
    const r = await run(await benignZip({ 'a.txt': 'x', 'fake.png': Buffer.from('not a png at all') }))
    assert.equal(r.images!.length, 0)
    assert.equal(reason(r, 'fake.png'), 'type_mismatch')
  })
  test('caps: count, size per image and total are named as skipped, never inflated past the cap', async () => {
    const zip = await benignZip({ 'a.txt': 'x', 'i1.png': PNG, 'i2.png': PNG, 'i3.png': PNG })
    const byCount = await run(zip, { maxImages: 2 })
    assert.equal(byCount.images!.length, 2)
    assert.equal(reason(byCount, 'i3.png'), 'image_over_count')
    const bySize = await run(zip, { maxImageBytes: 10 })
    assert.equal(bySize.images!.length, 0)
    assert.equal(reason(bySize, 'i1.png'), 'image_too_large')
    const byTotal = await run(zip, { maxImageTotalBytes: PNG.length * 2 })
    assert.equal(byTotal.images!.length, 2)
    assert.equal(reason(byTotal, 'i3.png'), 'image_over_budget')
  })
  test('traversal still refuses the whole archive', async () => {
    await assert.rejects(run(craftZip([{ name: '../evil.png', data: PNG }, { name: 'a.txt', data: 'x' }])), (e: { code?: string }) => e.code === 'zip_unsafe_path')
  })
})

describe('bundle text and manifest', () => {
  test('lists the images sent, in order, with the zip-relative path; manifest counts them as read', async () => {
    const r = await run(await site())
    const b = buildBundle('site.zip', r, { origin: 'zip', textChars: 200_000 })
    assert.match(b.text, /### Imagens de site\.zip/)
    assert.match(b.text, /1\. site\.zip\/assets\/deep\/a\/b\/chart\.png/)
    assert.match(b.text, /2\. site\.zip\/assets\/img\/logo\.png/)
    assert.equal(b.images.length, 2)
    assert.equal(b.manifest.read, 4)
    assert.deepEqual(b.manifest.images!.map((i) => i.path), ['assets/deep/a/b/chart.png', 'assets/img/logo.png'])
  })
  test('image skips are in the not-read list', async () => {
    const r = await run(await benignZip({ 'a.txt': 'x', 'i1.png': PNG, 'i2.png': PNG }), { maxImages: 1 })
    const b = buildBundle('z.zip', r, { origin: 'zip', textChars: 200_000 })
    assert.match(b.text, /i2\.png \(image_over_count\)/)
    assert.equal(b.manifest.skipped, 1)
  })
})
