// A refusal carries the bytes the guard really inflated before it refused (0 for header-only refusals), across the
// worker boundary, and the chat route charges max(observed, uploaded) of them to the hourly quota (B31-2 r2, D94).
//
//   node --test server/domains/chat/archive/refusalCharge.test.ts
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { craftZip, benignZip } from '../../../../tests/helpers/zipcraft.mjs'
import { ARCHIVE_LIMITS, MiB } from './limits.ts'
import { ArchiveError, extractZip } from './zipGuard.ts'
import { createPool, runExtraction } from './pool.ts'
import { createArchiveQuota } from '../../../middleware/rateLimit.ts'
import { refusalCharge } from '../turn.ts'

const opts = { limits: ARCHIVE_LIMITS, maxMembers: 50, textChars: 200_000 }
const refusalOf = async (run: () => Promise<unknown>): Promise<ArchiveError> => {
  try {
    await run()
  } catch (e) {
    assert.ok(e instanceof ArchiveError, `an ArchiveError, got ${String(e)}`)
    return e
  }
  throw new Error('expected a refusal')
}
// compressible (small upload), inflates fully, then its headers claim one byte more: refused AFTER inflating 1 MiB
const malformedAfterInflate = () => craftZip([{ name: 'payload.txt', data: Buffer.alloc(MiB, 0x78), forgedUncompressedSize: MiB + 1 }])

describe('ArchiveError.inflatedBytes', () => {
  test('malformed after inflation: zip_invalid carries the 1 MiB it inflated', async () => {
    const e = await refusalOf(() => extractZip(malformedAfterInflate(), opts))
    assert.equal(e.code, 'zip_invalid')
    assert.equal(e.inflatedBytes, MiB)
  })
  test('a bomb carries what it inflated before the stream was cut (more than 0, less than the whole member)', async () => {
    const e = await refusalOf(() => extractZip(craftZip([{ name: 'bomb.txt', data: Buffer.alloc(15 * MiB, 0x78) }]), opts))
    assert.equal(e.code, 'zip_bomb')
    assert.ok(e.inflatedBytes > MiB && e.inflatedBytes < 15 * MiB, `inflatedBytes=${e.inflatedBytes}`)
  })
  test('header-only refusals inflated nothing', async () => {
    const cases = [
      craftZip([{ name: 'a.txt', data: 'x', encrypted: true }]),
      craftZip([{ name: '../x.txt', data: 'x' }]),
      craftZip([{ name: 'a.txt', data: 'x', method: 12 }]),
      Buffer.from('not a zip at all'),
    ]
    for (const z of cases) assert.equal((await refusalOf(() => extractZip(z, opts))).inflatedBytes, 0)
  })
  test('the real worker carries the observed bytes across the boundary', async () => {
    const e = await refusalOf(() => runExtraction({ buf: malformedAfterInflate(), maxMembers: 50, textChars: 200_000, email: 'u@test.invalid' }))
    assert.equal(e.code, 'zip_invalid')
    assert.equal(e.inflatedBytes, MiB)
  })
  test('the in-process path carries them too', async () => {
    process.env.ARCHIVE_IN_PROCESS = '1'
    try {
      const e = await refusalOf(() => runExtraction({ buf: malformedAfterInflate(), maxMembers: 50, textChars: 200_000, email: 'u@test.invalid' }))
      assert.equal(e.inflatedBytes, MiB)
    } finally {
      delete process.env.ARCHIVE_IN_PROCESS
    }
  })
})

describe('refusalCharge', () => {
  const err = (code: ArchiveError['code'], inflatedBytes: number) => Object.assign(new ArchiveError(code), { inflatedBytes })
  test('max(observed inflated bytes, uploaded size); nothing for busy / unavailable', () => {
    assert.equal(refusalCharge(err('zip_invalid', MiB), 14_408), MiB)
    assert.equal(refusalCharge(err('zip_encrypted', 0), 500), 500)
    assert.equal(refusalCharge(err('zip_bomb', 50 * MiB), 1000), 50 * MiB)
    assert.equal(refusalCharge(err('zip_busy', 0), 500), 0)
    assert.equal(refusalCharge(err('zip_unavailable', 0), 500), 0)
  })
  test('a malformed-after-inflation archive uses up an hourly quota the compressed size would not; one honest bad zip does not lock the next attempt', async () => {
    const zip = malformedAfterInflate()
    const e = await refusalOf(() => extractZip(zip, opts))
    const quota = createArchiveQuota({ env: { RATE_LIMIT_ARCHIVE_INFLATED_PER_HOUR: String(512 * 1024) } })
    const first = quota.begin('u')
    assert.ok(first.ok)
    if (first.ok) first.finish(refusalCharge(e, zip.length), { refused: true })
    const second = quota.begin('u')
    assert.equal(second.ok, false)
    if (!second.ok) assert.equal(second.reason, 'bytes')

    const honest = createArchiveQuota({ env: {} })
    const bad = honest.begin('v')
    assert.ok(bad.ok)
    const enc = await refusalOf(() => extractZip(craftZip([{ name: 'a.txt', data: 'x', encrypted: true }]), opts))
    if (bad.ok) bad.finish(refusalCharge(enc, 120), { refused: true })
    assert.equal(honest.begin('v').ok, true, 'the next valid attempt is allowed')
    assert.ok((await benignZip({ 'a.md': 'x' })).length > 0)
  })
})

describe('every refusal raised after inflation began carries the scan total', () => {
  const data = Buffer.alloc(700 * 1024, 0x78)
  const fx = (n: string) => new URL(`./__fixtures__/${n}`, import.meta.url)
  const rows: Array<[string, () => Promise<unknown>, ArchiveError['code']]> = [
    ['zip_empty: nothing readable after the whole archive was inflated', () => extractZip(craftZip([{ name: 'payload.pdf', data }]), opts), 'zip_empty'],
    ['zip_invalid: the real size differs from the header', () => extractZip(craftZip([{ name: 'a.txt', data, forgedUncompressedSize: data.length + 1 }]), opts), 'zip_invalid'],
    ['zip_bomb: ratio over the cap', () => extractZip(craftZip([{ name: 'b.txt', data: Buffer.alloc(15 * MiB, 0x78) }]), opts), 'zip_bomb'],
    ['zip_invalid: the text extractor throws on an inflated member', () => extractZip(craftZip([{ name: 'a.txt', data }]), { ...opts, extract: async () => { throw new Error('boom') } }), 'zip_invalid'],
    ['a guard refusal raised while reading an inflated member (the OOXML guard)', () => extractZip(craftZip([{ name: 'a.txt', data }]), { ...opts, extract: async () => { throw new ArchiveError('zip_bomb', 'nested') } }), 'zip_bomb'],
  ]
  for (const [label, run, expected] of rows) {
    test(label, async () => {
      const e = await refusalOf(run)
      assert.equal(e.code, expected)
      assert.ok(e.inflatedBytes >= data.length, `inflatedBytes=${e.inflatedBytes}`)
    })
  }
  test('zip_empty through the real worker and the in-process path', async () => {
    const job = { buf: craftZip([{ name: 'payload.pdf', data }]), maxMembers: 50, textChars: 200_000, email: 'u@test.invalid' }
    assert.equal((await refusalOf(() => runExtraction(job))).inflatedBytes, data.length)
    process.env.ARCHIVE_IN_PROCESS = '1'
    try {
      assert.equal((await refusalOf(() => runExtraction(job))).inflatedBytes, data.length)
    } finally {
      delete process.env.ARCHIVE_IN_PROCESS
    }
  })
  test('a fractional worker byte count is malformed and charged the per-archive cap', async () => {
    const pool = createPool({ workerUrl: fx('nocount-worker.mjs'), workers: 1, queue: 1, timeoutMs: 5000 })
    const e = await refusalOf(() => pool.run({ buf: Buffer.from('x'), maxMembers: 1, textChars: 1, email: 'u@test.invalid', junk: 0.5 } as never))
    assert.equal(e.inflatedBytes, ARCHIVE_LIMITS.maxTotalBytes)
  })
  test('a worker reply with a missing, negative or non-numeric count is unknown work: the per-archive cap', async () => {
    for (const junk of [undefined, -5, 'many', null, Number.NaN]) {
      const pool = createPool({ workerUrl: fx('nocount-worker.mjs'), workers: 1, queue: 1, timeoutMs: 5000 })
      const e = await refusalOf(() => pool.run({ buf: Buffer.from('x'), maxMembers: 1, textChars: 1, email: 'u@test.invalid', ...(junk === undefined ? {} : { junk }) } as never))
      assert.equal(e.inflatedBytes, ARCHIVE_LIMITS.maxTotalBytes, `junk=${String(junk)}`)
    }
  })
})
