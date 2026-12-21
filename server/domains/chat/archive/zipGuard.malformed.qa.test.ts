import test from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import JSZip from 'jszip'
import { ArchiveError, assertSafeOoxml, assertSafeZip } from './zipGuard.ts'
import { craftZip } from '../../../../tests/helpers/zipcraft.mjs'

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
