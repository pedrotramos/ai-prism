// Images nested in a zip reach the model (release 2.1.0, zip-nested-assets): any depth, labeled by path, capped, skips named.
//
//   node --test server/domains/chat/archive/zipGuard.images.test.ts
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { extractZip } from './zipGuard.ts'
import { ARCHIVE_LIMITS } from './limits.ts'
import { buildBundle } from './bundle.ts'
import crypto from 'node:crypto'
import { benignZip, craftZip } from '../../../../tests/helpers/zipcraft.mjs'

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
    assert.match(b.text, /i2\.png \(Imagens demais neste ZIP/)
    assert.equal(b.manifest.skipped, 1)
  })
})

// Boundaries of each production cap (defaults, no override). Incompressible bytes in STORED entries: the ratio guard is not what is under test.
describe('image cap boundaries (production defaults)', () => {
  const MiB = 1024 * 1024
  const png = (size: number) => Buffer.concat([PNG.subarray(0, 8), crypto.randomBytes(size - 8)])
  const store = (files: Record<string, Buffer>) => benignZip(files, { compression: 'STORE' })
  const runDefault = (buf: Buffer) => extractZip(buf, { limits: ARCHIVE_LIMITS, maxMembers: 50, textChars: 200_000, withImages: true })

  test('count: 10 images are read, the 11th is image_over_count', async () => {
    const files: Record<string, Buffer> = {}
    for (let i = 1; i <= 11; i++) files[`i${String(i).padStart(2, '0')}.png`] = png(64)
    const r = await runDefault(await store(files))
    assert.equal(r.images!.length, 10)
    assert.equal(reason(r, 'i11.png'), 'image_over_count')
  })
  test('per image: exactly 5 MiB is read, 5 MiB + 1 is image_too_large', async () => {
    const r = await runDefault(await store({ 'ok.png': png(5 * MiB), 'big.png': png(5 * MiB + 1) }))
    assert.deepEqual(r.images!.map((i) => i.path), ['ok.png'])
    assert.equal(r.images![0]!.bytes, 5 * MiB)
    assert.equal(reason(r, 'big.png'), 'image_too_large')
  })
  test('per zip: exactly 20 MiB of images is read, one more byte is image_over_budget', async () => {
    const exact = await runDefault(await store({ 'a.png': png(5 * MiB), 'b.png': png(5 * MiB), 'c.png': png(5 * MiB), 'd.png': png(5 * MiB) }))
    assert.equal(exact.images!.length, 4)
    assert.deepEqual(exact.skipped, [])
    const over = await runDefault(await store({ 'a.png': png(5 * MiB), 'b.png': png(5 * MiB), 'c.png': png(5 * MiB), 'd.png': png(5 * MiB - 1), 'e.png': png(9), 'f.png': png(8) }))
    assert.equal(over.images!.length, 4, '20 MiB - 1 + 9 bytes goes past the budget')
    assert.equal(reason(over, 'e.png'), 'image_over_budget')
    assert.equal(reason(over, 'f.png'), 'image_over_budget')
  })
  test('per zip: the budget edge itself (limit override): total == limit is read, limit - 1 skips the last', async () => {
    const zip = await store({ 'a.png': png(40), 'b.png': png(40) })
    assert.equal((await run(zip, { maxImageTotalBytes: 80 })).images!.length, 2)
    const r = await run(zip, { maxImageTotalBytes: 79 })
    assert.equal(r.images!.length, 1)
    assert.equal(reason(r, 'b.png'), 'image_over_budget')
  })
  test('a renamed non-image does not hold budget: a valid image after it is still read', async () => {
    const r = await run(await store({ 'a-fake.png': Buffer.alloc(80, 3), 'z-real.png': png(40) }), { maxImageTotalBytes: 80 })
    assert.deepEqual(r.images!.map((i) => i.path), ['z-real.png'])
    assert.equal(reason(r, 'a-fake.png'), 'type_mismatch')
  })
})

describe('localized, human skip reasons for the model', () => {
  test('pt/en/es text, never a raw code; a model without vision lists the images as not read', async () => {
    const r = await run(await benignZip({ 'a.txt': 'x', 'i1.png': PNG, 'i2.png': PNG }), { maxImages: 1 })
    const code = /\((?:image_over_count|model_no_vision|unsupported_type)\)/
    for (const [lang, want] of [['pt', 'Imagens demais'], ['en', 'Too many images'], ['es', 'Demasiadas imágenes']] as const) {
      const b = buildBundle('z.zip', r, { origin: 'zip', textChars: 1000, lang })
      assert.ok(b.text.includes(want), `${lang}: ${b.text}`)
      assert.doesNotMatch(b.text, code)
    }
    const nv = buildBundle('z.zip', r, { origin: 'zip', textChars: 1000, lang: 'en', acceptImages: false })
    assert.equal(nv.images.length, 0)
    assert.match(nv.text, /i1\.png \(The selected model does not accept images\)/)
    assert.match(nv.text, /### Not read \(2\)/)
    assert.equal(nv.manifest.read, 1)
    assert.equal(nv.manifest.images, undefined)
  })
})
