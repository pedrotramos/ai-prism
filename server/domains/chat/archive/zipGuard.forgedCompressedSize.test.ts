// QA r1 regressions on PR #284 (blocking 1 and 2), kept as their own file:
//   1. a forged compressed size must not hide a high-ratio member (the ratio uses the bytes the
//      inflater really consumed, and overlapping/out-of-bounds local extents are refused);
//   2. a symlink-marked OOXML part must not skip the caps: the downstream parser (JSZip, mammoth)
//      ignores the unix mode and inflates it anyway.
//
//   node --test server/domains/chat/archive/zipGuard.forgedCompressedSize.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { ArchiveError, assertSafeOoxml, assertSafeZip, extractZip } from './zipGuard.ts'
import { ARCHIVE_LIMITS } from './limits.ts'
import { extractText } from '../files.ts'
import { craftZip } from '../../../../tests/helpers/zipcraft.mjs'

const MiB = 1024 * 1024
const isRefusal = (code: string) => (e: unknown) => e instanceof ArchiveError && e.code === code

test('rejects a high-ratio member using actual rather than declared compressed bytes (QA r1 #1)', async () => {
  const data = Buffer.alloc(10 * MiB)
  const deflated = zlib.deflateRawSync(data)
  assert.ok(deflated.length < 16 * 1024)
  const zip = craftZip([
    { name: 'bomb.bin', data, payload: deflated, forgedCompressedSize: 200 * 1024 },
    { name: 'padding.bin', data: Buffer.alloc(200 * 1024), method: 0 },
  ])
  await assert.rejects(assertSafeZip(zip), isRefusal('zip_bomb'))
})

test('the same forged compressed size is refused on the archive extractor and OOXML paths', async () => {
  const data = Buffer.alloc(10 * MiB)
  const zip = craftZip([
    { name: 'a.txt', data, payload: zlib.deflateRawSync(data), forgedCompressedSize: 200 * 1024 },
    { name: 'pad.txt', data: Buffer.alloc(200 * 1024), method: 0 },
  ])
  await assert.rejects(extractZip(zip, { limits: ARCHIVE_LIMITS, maxMembers: 5, textChars: 1000 }), isRefusal('zip_bomb'))
  await assert.rejects(assertSafeOoxml(zip, 'a.docx'), isRefusal('zip_bomb'))
})

test('a forged compressed size on the LAST entry (extent runs into the central directory) is refused', async () => {
  const data = Buffer.alloc(10 * MiB)
  const zip = craftZip([{ name: 'a.txt', data, payload: zlib.deflateRawSync(data), forgedCompressedSize: 400 * 1024 }])
  await assert.rejects(assertSafeZip(zip), (e: unknown) => e instanceof ArchiveError && ['zip_bomb', 'zip_invalid'].includes(e.code))
})

test('refuses a symlink-marked OOXML slide before the parser inflates it (QA r1 #2)', async () => {
  const xml = Buffer.from(`<a:p><a:t>${'x'.repeat(60 * MiB)}</a:t></a:p>`)
  const zip = craftZip([{ name: 'ppt/slides/slide1.xml', data: xml, symlink: true }])
  // adapted from QA's patch: its bare `await assertSafeOoxml(...)` expected a pass, which is the bug
  await assert.rejects(assertSafeOoxml(zip, 'a.pptx'), (e: unknown) => e instanceof ArchiveError)
  const result = await extractText('a.pptx', zip)
  assert.ok(result.startsWith('[Falha ao ler a.pptx:'), `OOXML parser returned ${result.length} characters`)
})

test('a small symlink-marked OOXML part is refused too (never parsed as a plain member)', async () => {
  const zip = craftZip([{ name: 'word/document.xml', data: '<w:t>x</w:t>', symlink: true }])
  await assert.rejects(assertSafeOoxml(zip, 'a.docx'), isRefusal('zip_unsafe_path'))
})

test('a non-regular (fifo) OOXML part is refused as well', async () => {
  const zip = craftZip([{ name: 'word/document.xml', data: Buffer.alloc(60 * MiB), mode: 0o010644 }])
  await assert.rejects(assertSafeOoxml(zip, 'a.docx'), (e: unknown) => e instanceof ArchiveError)
})

test('the archive extractor still SKIPS a symlink member (it never parses it)', async () => {
  const r = await extractZip(craftZip([{ name: 'l.txt', data: 'x', symlink: true }, { name: 'ok.txt', data: 'fine' }]), { limits: ARCHIVE_LIMITS, maxMembers: 5, textChars: 1000 })
  assert.deepEqual(r.skipped, [{ path: 'l.txt', reason: 'symlink' }])
})

test('an honest archive is unaffected: every compressed size matches its data', async () => {
  const zip = craftZip([{ name: 'a.txt', data: 'hello' }, { name: 'b.txt', data: Buffer.from('b'.repeat(5000)) }, { name: 'c.txt', data: 'stored', method: 0 }])
  await assertSafeZip(zip)
})
