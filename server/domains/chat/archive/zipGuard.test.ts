// The archive guard, one test per row of the attack table (design B.5), built
// with tests/helpers/zipcraft.mjs (no binary fixtures committed).
//
//   node --test server/domains/chat/archive/zipGuard.test.ts
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { ArchiveError, assertSafeOoxml, assertSafeZip, extractZip, readZipEntryText } from './zipGuard.ts'
import { ARCHIVE_LIMITS, OOXML_LIMITS, archiveLimits } from './limits.ts'
import { benignZip, bombZip, craftZip } from '../../../../tests/helpers/zipcraft.mjs'
import JSZip from 'jszip'
const MiB = 1024 * 1024

type Over = Partial<{ -readonly [K in keyof typeof ARCHIVE_LIMITS]: (typeof ARCHIVE_LIMITS)[K] }>
function run(buf: Buffer, over: Over = {}, o: { maxMembers?: number; textChars?: number } = {}) {
  return extractZip(buf, { limits: { ...ARCHIVE_LIMITS, ...over } as typeof ARCHIVE_LIMITS, maxMembers: o.maxMembers ?? 50, textChars: o.textChars ?? 200_000 })
}
async function refused(p: Promise<unknown>, code: string) {
  await assert.rejects(p, (e: unknown) => e instanceof ArchiveError && e.code === code, `expected refusal ${code}`)
}
const skippedReason = (r: { skipped: Array<{ path: string; reason: string }> }, path: string) => r.skipped.find((s) => s.path === path)?.reason

describe('limits', () => {
  test('defaults match the design', () => {
    assert.equal(ARCHIVE_LIMITS.maxCompressedBytes, 50 * MiB)
    assert.equal(ARCHIVE_LIMITS.maxEntries, 1000)
    assert.equal(ARCHIVE_LIMITS.maxEntryBytes, 20 * MiB)
    assert.equal(ARCHIVE_LIMITS.maxTotalBytes, 200 * MiB)
    assert.equal(ARCHIVE_LIMITS.maxRatio, 100)
    assert.deepEqual([...ARCHIVE_LIMITS.methods], [0, 8])
    assert.equal(ARCHIVE_LIMITS.timeoutMs, 30_000)
    assert.equal(ARCHIVE_LIMITS.workers, 2)
    assert.equal(ARCHIVE_LIMITS.queue, 4)
    assert.equal(ARCHIVE_LIMITS.workerOldGenMb, 256)
    assert.equal(ARCHIVE_LIMITS.bundleTextChars, 200_000)
    assert.equal(OOXML_LIMITS.maxEntries, 5000)
    assert.equal(OOXML_LIMITS.maxTotalBytes, 150 * MiB)
    assert.equal(OOXML_LIMITS.maxRatio, 200)
  })
  test('env overrides, junk and non-positive values fall back to the default', () => {
    const l = archiveLimits({ ARCHIVE_MAX_ENTRIES: '10', ARCHIVE_TIMEOUT_MS: 'abc', ARCHIVE_WORKERS: '-1', ARCHIVE_MAX_RATIO: '5' })
    assert.equal(l.maxEntries, 10)
    assert.equal(l.maxRatio, 5)
    assert.equal(l.timeoutMs, 30_000)
    assert.equal(l.workers, 2)
  })
})

describe('benign archives', () => {
  test('a mixed folder: members, skips and order', async () => {
    const zip = await benignZip({
      'proj/readme.md': '# Hello',
      'proj/src/app.py': 'print("x")\n',
      'proj/data.csv': 'a,b\n1,2\n',
      'proj/.hidden/x.txt': 'no',
      'proj/node_modules/lib/index.js': 'no',
      'proj/logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      'proj/inner.zip': Buffer.from('PK\x03\x04'),
    })
    const r = await run(zip)
    assert.deepEqual(r.members.map((m) => m.path), ['proj/readme.md', 'proj/src/app.py', 'proj/data.csv'])
    assert.match(r.members[0]!.text, /# Hello/)
    assert.equal(r.members[0]!.ext, 'md')
    assert.equal(skippedReason(r, 'proj/.hidden/x.txt'), 'hidden')
    assert.equal(skippedReason(r, 'proj/node_modules/lib/index.js'), 'ignored_dir')
    assert.equal(skippedReason(r, 'proj/logo.png'), 'unsupported_type')
    assert.equal(skippedReason(r, 'proj/inner.zip'), 'nested_archive')
    assert.ok(r.inflatedBytes > 0)
    assert.ok(r.entries >= 7)
  })
  test('stored (method 0) members work too', async () => {
    const r = await run(craftZip([{ name: 'a.txt', data: 'stored text', method: 0 }]))
    assert.equal(r.members[0]!.text, 'stored text')
  })
  test('directories are only path context', async () => {
    const r = await run(craftZip([{ name: 'd', directory: true }, { name: 'd/a.txt', data: 'x' }]))
    assert.deepEqual(r.members.map((m) => m.path), ['d/a.txt'])
    assert.deepEqual(r.skipped, [])
  })
  test('zip_empty when nothing is readable (and the skipped list rides on the error)', async () => {
    const zip = await benignZip({ 'a.png': Buffer.from([1, 2, 3]) })
    await assert.rejects(run(zip), (e: unknown) => e instanceof ArchiveError && e.code === 'zip_empty' && e.skipped?.[0]?.reason === 'unsupported_type')
    await refused(run(craftZip([])), 'zip_empty')
  })
  test('over_count: members past maxMembers are skipped, not inflated', async () => {
    const zip = await benignZip({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' })
    const r = await run(zip, {}, { maxMembers: 2 })
    assert.deepEqual(r.members.map((m) => m.path), ['a.txt', 'b.txt'])
    assert.equal(skippedReason(r, 'c.txt'), 'over_count')
  })
  test('over_text_budget: a member past the running text budget is skipped and named', async () => {
    const zip = await benignZip({ 'a.txt': 'x'.repeat(100), 'b.txt': 'y'.repeat(100), 'c.txt': 'z'.repeat(100) })
    const r = await run(zip, {}, { textChars: 150 })
    assert.equal(r.members.length, 2)
    assert.ok(r.members[1]!.truncated)
    assert.ok(r.members.reduce((n, m) => n + m.text.length, 0) <= 150 + 10)
    assert.equal(skippedReason(r, 'c.txt'), 'over_text_budget')
  })
  test('a member text is capped at the per-file limit by extractText', async () => {
    const r = await run(craftZip([{ name: 'big.txt', data: 'a'.repeat(120_000) }]))
    assert.ok(r.members[0]!.truncated)
    assert.ok(r.members[0]!.text.length < 120_000)
  })
})

describe('B.5 attack table', () => {
  test('classic bomb: high-ratio DEFLATE member is refused (ratio)', async () => {
    await refused(run(bombZip(10 * MiB)), 'zip_bomb')
  })
  test('bomb whose declared size is above the per-member cap is skipped without inflating', async () => {
    const r = await run(craftZip([{ name: 'ok.txt', data: 'hi' }, { name: 'big.txt', data: Buffer.alloc(64 * MiB) }]))
    assert.equal(skippedReason(r, 'big.txt'), 'too_large')
    assert.deepEqual(r.members.map((m) => m.path), ['ok.txt'])
  })
  test('header lying about the size (declares 1 KiB, inflates far more) is refused', async () => {
    const zip = craftZip([{ name: 'lie.txt', data: Buffer.alloc(16 * MiB), forgedUncompressedSize: 1024 }])
    await assert.rejects(run(zip), (e: unknown) => e instanceof ArchiveError && (e.code === 'zip_bomb' || e.code === 'zip_invalid'))
  })
  test('real bytes over the per-member cap mid-inflate refuse the archive (low-ratio data, forged header)', async () => {
    const data = crypto.randomBytes(600 * 1024)
    const zip = craftZip([{ name: 'r.bin.txt', data, method: 0, forgedUncompressedSize: 1000 }])
    await assert.rejects(run(zip, { maxEntryBytes: 512 * 1024 }), (e: unknown) => e instanceof ArchiveError && (e.code === 'zip_bomb' || e.code === 'zip_invalid'))
  })
  test('total real bytes over the archive cap are refused (members individually fine)', async () => {
    const parts = Array.from({ length: 6 }, (_, i) => ({ name: `m${i}.txt`, data: Buffer.from(crypto.randomBytes(200 * 1024).toString('base64')), method: 0 as const }))
    await refused(run(craftZip(parts), { maxTotalBytes: 1 * MiB, maxEntryBytes: 600 * 1024 }, { textChars: 10_000_000 }), 'zip_bomb')
  })
  test('overlapping-entry bomb: many central records pointing at one local header', async () => {
    const zip = craftZip([{ name: 'a.txt', data: crypto.randomBytes(120 * 1024).toString('base64') , method: 0 }], { overlap: 40 })
    await refused(run(zip, { maxTotalBytes: 1 * MiB }, { maxMembers: 1000, textChars: 10_000_000 }), 'zip_bomb')
  })
  test('too many entries (tiny zip with thousands of empty entries) is refused before reading', async () => {
    const entries = Array.from({ length: 2000 }, (_, i) => ({ name: `e${i}.txt`, data: '' }))
    await refused(run(craftZip(entries)), 'zip_too_many_entries')
    // 60k records: still a fast refusal on the count alone
    const many = Array.from({ length: 60_000 }, (_, i) => ({ name: `d/${i}`, data: '', method: 0 as const }))
    await refused(run(craftZip(many)), 'zip_too_many_entries')
  })
  for (const name of ['../../etc/passwd', '..\\x.txt', '/etc/x.txt', 'C:/x.txt', 'a/../../b.txt']) {
    test(`unsafe path ${JSON.stringify(name)} refuses the whole archive`, async () => {
      await refused(run(craftZip([{ name: 'ok.txt', data: 'fine' }, { name, data: 'x' }])), 'zip_unsafe_path')
    })
  }
  test('NUL or control characters in a name are refused', async () => {
    await refused(run(craftZip([{ name: 'a\u0000b.txt', data: 'x' }])), 'zip_unsafe_path')
    await refused(run(craftZip([{ name: 'a\u001bb.txt', data: 'x' }])), 'zip_unsafe_path')
  })
  // ADR-31.3: a control or direction-spoofing character in a name refuses the whole archive, whichever class it belongs to
  const UNSAFE_NAME_CHARS: Array<[string, string]> = [
    ['C0 (NUL)', '\u0000'], ['C0 (ESC)', '\u001b'], ['DEL', '\u007f'],
    ['C1 (NEL)', '\u0085'], ['C1 (first)', '\u0080'], ['C1 (last)', '\u009f'],
    ['line separator', '\u2028'], ['paragraph separator', '\u2029'],
    ['zero-width space', '\u200b'], ['ZWNJ', '\u200c'], ['ZWJ', '\u200d'], ['LRM', '\u200e'], ['RLM', '\u200f'], ['BOM / ZWNBSP', '\ufeff'], ['soft hyphen', '\u00ad'],
    ['bidi embedding/override', '\u202e'], ['bidi LRE', '\u202a'], ['bidi isolate', '\u2066'], ['bidi PDI', '\u2069'],
  ]
  for (const [label, ch] of UNSAFE_NAME_CHARS) {
    test(`${label} (U+${ch.codePointAt(0)!.toString(16).padStart(4, '0')}) in a name refuses the whole archive`, async () => {
      await refused(run(craftZip([{ name: 'ok.txt', data: 'fine' }, { name: `a${ch}b.txt`, data: 'x' }])), 'zip_unsafe_path')
    })
  }
  test('ordinary non-ASCII names (accents, CJK, emoji, NBSP) are still read', async () => {
    const r = await run(craftZip([{ name: 'rela\u00e7\u00e3o/\u6587\u4ef6 \ud83d\ude00.txt', data: 'ok' }, { name: 'a\u00a0b.txt', data: 'ok' }]))
    assert.equal(r.members.length, 2)
  })
  test('symlink entry (mode 0120777) is skipped, never resolved', async () => {
    const r = await run(craftZip([{ name: 'link.txt', data: '/etc/passwd', symlink: true }, { name: 'ok.txt', data: 'fine' }]))
    assert.equal(skippedReason(r, 'link.txt'), 'symlink')
    assert.deepEqual(r.members.map((m) => m.path), ['ok.txt'])
  })
  test('a non-regular entry (fifo) is skipped as not_regular', async () => {
    const r = await run(craftZip([{ name: 'pipe.txt', data: '', mode: 0o010644 }, { name: 'ok.txt', data: 'fine' }]))
    assert.equal(skippedReason(r, 'pipe.txt'), 'not_regular')
  })
  test('encrypted entry (flag bit 0) is refused', async () => {
    await refused(run(craftZip([{ name: 'e.txt', data: 'secret', encrypted: true }])), 'zip_encrypted')
  })
  for (const method of [12, 14, 9]) {
    test(`compression method ${method} (bzip2/lzma/deflate64) is refused`, async () => {
      await refused(run(craftZip([{ name: 'a.txt', data: 'x', method, payload: Buffer.from('xx') }])), 'zip_unsupported')
    })
  }
  test('nested zip is skipped, never expanded', async () => {
    const inner = await benignZip({ 'a.txt': 'inner' })
    const r = await run(craftZip([{ name: 'inner.zip', data: inner }, { name: 'ok.txt', data: 'x' }]))
    assert.equal(skippedReason(r, 'inner.zip'), 'nested_archive')
    for (const ext of ['jar', 'war', 'apk', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst']) {
      const q = await run(craftZip([{ name: `x.${ext}`, data: 'x' }, { name: 'ok.txt', data: 'x' }]))
      assert.equal(skippedReason(q, `x.${ext}`), 'nested_archive', ext)
    }
  })
  test('type mismatch: a .pdf that is not %PDF, docx without PK', async () => {
    const r = await run(craftZip([{ name: 'fake.pdf', data: 'just text' }, { name: 'fake.docx', data: 'not a zip' }, { name: 'ok.txt', data: 'x' }]))
    assert.equal(skippedReason(r, 'fake.pdf'), 'type_mismatch')
    assert.equal(skippedReason(r, 'fake.docx'), 'type_mismatch')
  })
  test('binary content under a text extension is skipped', async () => {
    const r = await run(craftZip([{ name: 'b.txt', data: Buffer.from([0x61, 0x00, 0x62, 0x63]) }, { name: 'ok.txt', data: 'x' }]))
    assert.equal(skippedReason(r, 'b.txt'), 'binary')
  })
  test('secret-like files are skipped and never read', async () => {
    const names = ['.env', '.env.production', 'id_rsa', 'id_rsa.pub', 'server.pem', 'k.key', 'a.p12', 'a.pfx', 'a.jks', 'a.kdbx', '.npmrc', '.netrc', 'credentials.json', 'credentials-prod.json']
    const r = await run(craftZip([...names.map((n) => ({ name: `cfg/${n}`, data: 'TOP-SECRET' })), { name: 'ok.txt', data: 'x' }]))
    for (const n of names) assert.equal(skippedReason(r, `cfg/${n}`), 'secret_like', n)
    assert.ok(!r.members.some((m) => m.text.includes('TOP-SECRET')))
  })
  test('duplicates differing by case: the first one wins', async () => {
    const r = await run(craftZip([{ name: 'A.txt', data: 'first' }, { name: 'a.txt', data: 'second' }]))
    assert.deepEqual(r.members.map((m) => m.text), ['first'])
    assert.equal(skippedReason(r, 'a.txt'), 'duplicate')
  })
  test('path too long or too deep is skipped as bad_path', async () => {
    const deep = Array.from({ length: 20 }, () => 'd').join('/') + '/a.txt'
    const long = 'x'.repeat(600) + '.txt'
    const r = await run(craftZip([{ name: deep, data: 'x' }, { name: long, data: 'x' }, { name: 'ok.txt', data: 'x' }]))
    assert.equal(skippedReason(r, deep), 'bad_path')
    assert.equal(skippedReason(r, long), 'bad_path')
  })
  test('garbage that is not a zip is zip_invalid', async () => {
    await refused(run(Buffer.from('definitely not a zip file')), 'zip_invalid')
  })
  test('a lone EOCD of an empty zip is zip_empty, not a crash', async () => {
    await refused(run(Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)])), 'zip_empty')
  })
  test('an aborted signal stops the extraction', async () => {
    const ac = new AbortController()
    ac.abort()
    const zip = await benignZip({ 'a.txt': 'x' })
    await assert.rejects(extractZip(zip, { limits: ARCHIVE_LIMITS, maxMembers: 5, textChars: 1000, signal: ac.signal }), (e: unknown) => e instanceof ArchiveError && e.code === 'zip_aborted')
  })
})

describe('OOXML guard (E1)', () => {
  test('a benign zip passes and keeps nothing', async () => {
    assert.equal(await assertSafeOoxml(await benignZip({ 'word/document.xml': '<x/>' }), 'a.docx'), undefined)
  })
  test('a bomb inside a docx/xlsx/pptx is refused with zip_bomb', async () => {
    const zip = craftZip([{ name: '[Content_Types].xml', data: '<x/>' }, { name: 'word/media/big.xml', data: Buffer.alloc(16 * MiB) }])
    for (const f of ['a.docx', 'a.xlsx', 'a.pptx']) await refused(assertSafeOoxml(zip, f), 'zip_bomb')
  })
  test('real decks with large media pass: the OOXML caps are looser than the archive caps', async () => {
    const media = crypto.randomBytes(3 * MiB)
    await assertSafeOoxml(craftZip([{ name: 'ppt/media/image1.bin', data: media, method: 0 }, { name: 'ppt/slides/slide1.xml', data: '<a/>' }]), 'a.pptx')
  })
  test('the OOXML limits apply (entries, total)', async () => {
    const entries = Array.from({ length: 30 }, (_, i) => ({ name: `p/${i}.xml`, data: '<a/>' }))
    await refused(assertSafeOoxml(craftZip(entries), 'a.docx', { ...OOXML_LIMITS, maxEntries: 10 }), 'zip_too_many_entries')
    const big = craftZip([{ name: 'a.xml', data: crypto.randomBytes(300 * 1024), method: 0 }, { name: 'b.xml', data: crypto.randomBytes(300 * 1024), method: 0 }])
    await refused(assertSafeOoxml(big, 'a.docx', { ...OOXML_LIMITS, maxTotalBytes: 400 * 1024 }), 'zip_bomb')
  })
  test('a buffer that is not a zip at all passes silently (the real parser reports it)', async () => {
    assert.equal(await assertSafeOoxml(Buffer.from('plain text pretending to be a docx'), 'a.docx'), undefined)
  })
  test('lying header is refused and an unsupported method is zip_unsupported', async () => {
    await assert.rejects(assertSafeOoxml(craftZip([{ name: 'a.xml', data: Buffer.alloc(20 * MiB), forgedUncompressedSize: 100 }]), 'a.docx'), (e: unknown) => e instanceof ArchiveError)
    await refused(assertSafeOoxml(craftZip([{ name: 'a.xml', data: 'x', method: 12, payload: Buffer.from('x') }]), 'a.docx'), 'zip_unsupported')
  })
})

describe('skills upload guard (E2)', () => {
  test('readZipEntryText returns the matching entry', async () => {
    const zip = await benignZip({ 'pack/SKILL.md': '---\nname: x\n---\nbody', 'pack/other.txt': 'o' })
    assert.equal(await readZipEntryText(zip, (p) => /(^|\/)SKILL\.md$/i.test(p), ARCHIVE_LIMITS), '---\nname: x\n---\nbody')
  })
  test('null when no entry matches', async () => {
    assert.equal(await readZipEntryText(await benignZip({ 'a.txt': 'x' }), (p) => p === 'SKILL.md', ARCHIVE_LIMITS), null)
  })
  test('a bomb next to a SKILL.md is refused before anything is read', async () => {
    const zip = craftZip([{ name: 'SKILL.md', data: 'ok' }, { name: 'pad.bin', data: Buffer.alloc(16 * MiB) }])
    await refused(readZipEntryText(zip, (p) => p === 'SKILL.md', ARCHIVE_LIMITS), 'zip_bomb')
  })
  test('a bombed SKILL.md itself is refused (real bytes over the cap)', async () => {
    const zip = craftZip([{ name: 'SKILL.md', data: Buffer.alloc(8 * MiB) }])
    await refused(readZipEntryText(zip, (p) => p === 'SKILL.md', ARCHIVE_LIMITS), 'zip_bomb')
  })
  test('assertSafeZip refuses traversal names', async () => {
    await refused(assertSafeZip(craftZip([{ name: '../x.md', data: 'x' }]), ARCHIVE_LIMITS), 'zip_unsafe_path')
  })
})

test('zlib sanity: the bomb helper really is a high-ratio payload', () => {
  const z = bombZip(10 * MiB)
  assert.ok(z.length < 100 * 1024)
  assert.ok(zlib.deflateRawSync(Buffer.alloc(1024)).length < 100)
})

// --- merged from zipGuard.malformed.qa.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('malformed.qa', () => {
function insertAt(buffer: Buffer, offset: number, bytes: Buffer): Buffer {
  return Buffer.concat([buffer.subarray(0, offset), bytes, buffer.subarray(offset)])
}

function withDataDescriptor(zip: Buffer): Buffer {
  const eocd = zip.length - 22
  const cdOffset = zip.readUInt32LE(eocd + 16)
  const crc = zip.readUInt32LE(14)
  const compressedSize = zip.readUInt32LE(18)
  const uncompressedSize = zip.readUInt32LE(22)
  const descriptor = Buffer.alloc(16)
  descriptor.writeUInt32LE(0x08074b50, 0)
  descriptor.writeUInt32LE(crc, 4)
  descriptor.writeUInt32LE(compressedSize, 8)
  descriptor.writeUInt32LE(uncompressedSize, 12)

  const output = insertAt(zip, cdOffset, descriptor)
  output.writeUInt16LE(output.readUInt16LE(6) | 0x8, 6)
  output.writeUInt32LE(0, 14)
  output.writeUInt32LE(0, 18)
  output.writeUInt32LE(0, 22)
  const shiftedCdOffset = cdOffset + descriptor.length
  output.writeUInt16LE(output.readUInt16LE(shiftedCdOffset + 8) | 0x8, shiftedCdOffset + 8)
  output.writeUInt32LE(shiftedCdOffset, output.length - 22 + 16)
  return output
}

function withZip64Sizes(zip: Buffer): Buffer {
  const originalEocd = zip.length - 22
  const originalCdOffset = zip.readUInt32LE(originalEocd + 16)
  const originalCdSize = zip.readUInt32LE(originalEocd + 12)
  const uncompressedSize = zip.readUInt32LE(22)
  const compressedSize = zip.readUInt32LE(18)
  const localNameLength = zip.readUInt16LE(26)
  const centralNameLength = zip.readUInt16LE(originalCdOffset + 28)
  const zip64Extra = Buffer.alloc(20)
  zip64Extra.writeUInt16LE(0x0001, 0)
  zip64Extra.writeUInt16LE(16, 2)
  zip64Extra.writeBigUInt64LE(BigInt(uncompressedSize), 4)
  zip64Extra.writeBigUInt64LE(BigInt(compressedSize), 12)

  let output = insertAt(zip, 30 + localNameLength, zip64Extra)
  output.writeUInt16LE(45, 4)
  output.writeUInt16LE(20, 28)
  output.writeUInt32LE(0xffffffff, 18)
  output.writeUInt32LE(0xffffffff, 22)

  const centralOffset = originalCdOffset + zip64Extra.length
  output = insertAt(output, centralOffset + 46 + centralNameLength, zip64Extra)
  output.writeUInt16LE(45, centralOffset + 6)
  output.writeUInt32LE(0xffffffff, centralOffset + 20)
  output.writeUInt32LE(0xffffffff, centralOffset + 24)
  output.writeUInt16LE(20, centralOffset + 30)

  const eocd = output.length - 22
  output.writeUInt32LE(originalCdSize + zip64Extra.length, eocd + 12)
  output.writeUInt32LE(originalCdOffset + zip64Extra.length, eocd + 16)
  return output
}

function withLargeLocalExtra(zip: Buffer, extraLength: number): Buffer {
  const originalEocd = zip.length - 22
  const originalCdOffset = zip.readUInt32LE(originalEocd + 16)
  const firstNameLength = zip.readUInt16LE(26)
  const extra = Buffer.alloc(extraLength)
  extra.writeUInt16LE(0xcafe, 0)
  extra.writeUInt16LE(extraLength - 4, 2)

  const output = insertAt(zip, 30 + firstNameLength, extra)
  output.writeUInt16LE(extraLength, 28)
  const shiftedCdOffset = originalCdOffset + extraLength
  let centralOffset = shiftedCdOffset
  for (let index = 0; index < 2; index++) {
    const nameLength = output.readUInt16LE(centralOffset + 28)
    const extraFieldLength = output.readUInt16LE(centralOffset + 30)
    const commentLength = output.readUInt16LE(centralOffset + 32)
    if (index === 1) output.writeUInt32LE(output.readUInt32LE(centralOffset + 42) + extraLength, centralOffset + 42)
    centralOffset += 46 + nameLength + extraFieldLength + commentLength
  }
  output.writeUInt32LE(shiftedCdOffset, output.length - 22 + 16)
  return output
}

const isArchiveError = (error: unknown) => error instanceof ArchiveError
const guardOutcomes = (zip: Buffer) => Promise.all([
  assertSafeZip(zip).then(() => 'accepted', (error: unknown) => `refused:${error instanceof ArchiveError ? error.code : 'unknown'}`),
  assertSafeOoxml(zip, 'a.docx').then(() => 'accepted', (error: unknown) => `refused:${error instanceof ArchiveError ? error.code : 'unknown'}`),
])

test('accepts a valid entry using a data descriptor', async () => {
  await assertSafeZip(withDataDescriptor(craftZip([{ name: 'a.txt', data: 'descriptor payload' }])))
})

test('accepts ZIP64 per-entry size fields', async () => {
  await assertSafeZip(withZip64Sizes(craftZip([{ name: 'a.txt', data: 'zip64 payload' }])))
})

test('rejects a high-ratio entry with a non-overlapping padded range using consumed DEFLATE bytes', async () => {
  const data = Buffer.alloc(10 * 1024 * 1024)
  const deflated = zlib.deflateRawSync(data)
  const declaredCompressedSize = 200 * 1024
  const payload = Buffer.concat([deflated, Buffer.alloc(declaredCompressedSize - deflated.length)])
  const zip = craftZip([{ name: 'bomb.bin', data, payload, forgedCompressedSize: declaredCompressedSize }])
  await assert.rejects(assertSafeZip(zip), (error: unknown) => error instanceof ArchiveError && error.code === 'zip_bomb')
})

test('rejects stored entries whose declared uncompressed size differs from their data', async () => {
  const zip = craftZip([{ name: 'stored.bin', data: 'payload', method: 0, forgedUncompressedSize: 1 }])
  await assert.rejects(assertSafeZip(zip), isArchiveError)
})

test('rejects symlink-marked OOXML parts with zip_unsafe_path', async () => {
  const zip = craftZip([{ name: 'word/document.xml', data: '<w:t>x</w:t>', symlink: true }])
  await assert.rejects(assertSafeOoxml(zip, 'a.docx'), (error: unknown) => error instanceof ArchiveError && error.code === 'zip_unsafe_path')
})

// QA r2 recorded this as accepted (a parser differential: JSZip reads the local name). Refused since r3.
test('refuses a local and central filename mismatch (parser differential)', async () => {
  const zip = craftZip([{ name: 'safe.txt', data: 'payload', method: 0 }])
  Buffer.from('../x.txt').copy(zip, 30)
  const parsed = await JSZip.loadAsync(zip)
  assert.deepEqual(Object.keys(parsed.files), ['x.txt'])
  await assert.rejects(assertSafeZip(zip), (e: unknown) => e instanceof ArchiveError && e.code === 'zip_unsafe_path')
  await assert.rejects(assertSafeOoxml(zip, 'a.docx'), (e: unknown) => e instanceof ArchiveError && e.code === 'zip_unsafe_path')
})

test('rejects an entry range overlapping the next local entry through a local extra field', async () => {
  const extraLength = 60 * 1024
  const entries = [
    { name: 'a.bin', data: Buffer.alloc(10 * 1024), method: 0 as const, forgedCompressedSize: extraLength, forgedUncompressedSize: extraLength },
    { name: 'b.bin', data: Buffer.alloc(extraLength), method: 0 as const },
  ]
  const zip = withLargeLocalExtra(craftZip(entries), extraLength)
  assert.deepEqual(await guardOutcomes(zip), ['refused:zip_bomb', 'refused:zip_bomb'])
})
})
