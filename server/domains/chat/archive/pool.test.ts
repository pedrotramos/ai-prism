// The extraction pool: a fresh worker_thread per job, resourceLimits, a hard
// timeout, 2 + queue 4. Asserts on states and counts, never on wall-time ratios.
//
//   node --test server/domains/chat/archive/pool.test.ts
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { ArchiveError } from './zipGuard.ts'
import { createPool, runExtraction } from './pool.ts'
import { benignZip } from '../../../../tests/helpers/zipcraft.mjs'

const fx = (n: string) => new URL(`./__fixtures__/${n}`, import.meta.url)
const job = (extra: Record<string, unknown> = {}) => ({ buf: Buffer.from('x'), maxMembers: 5, textChars: 1000, email: 'u@test.invalid', ...extra })
const code = (c: string) => (e: unknown) => e instanceof ArchiveError && e.code === c

describe('pool', () => {
  test('a fresh worker per job: two jobs run on two different threads', async () => {
    const pool = createPool({ workerUrl: fx('ok-worker.mjs'), workers: 1, queue: 2, timeoutMs: 10_000 })
    const a = (await pool.run(job())) as unknown as { threadId: number }
    const b = (await pool.run(job())) as unknown as { threadId: number }
    assert.notEqual(a.threadId, b.threadId)
    assert.deepEqual(pool.stats(), { running: 0, queued: 0 })
  })
  test('the input buffer is not shared with the worker (copied once)', async () => {
    const pool = createPool({ workerUrl: fx('ok-worker.mjs'), workers: 1, queue: 1, timeoutMs: 10_000 })
    const buf = Buffer.from('keep me')
    await pool.run(job({ buf }))
    assert.equal(buf.toString(), 'keep me')
    assert.equal(buf.length, 7)
  })
  test('timeout terminates the worker and maps to zip_timeout', async () => {
    const pool = createPool({ workerUrl: fx('spin-worker.mjs'), workers: 1, queue: 1, timeoutMs: 150 })
    await assert.rejects(pool.run(job()), code('zip_timeout'))
    assert.deepEqual(pool.stats(), { running: 0, queued: 0 })
  })
  test('worker out-of-memory maps to zip_bomb', async () => {
    const pool = createPool({ workerUrl: fx('oom-worker.mjs'), workers: 1, queue: 1, timeoutMs: 20_000, resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 4, stackSizeMb: 4 } })
    await assert.rejects(pool.run(job()), code('zip_bomb'))
    assert.deepEqual(pool.stats(), { running: 0, queued: 0 })
  })
  test('queue full answers zip_busy (503, Retry-After 5); queued jobs still run', async () => {
    const pool = createPool({ workerUrl: fx('ok-worker.mjs'), workers: 1, queue: 1, timeoutMs: 10_000 })
    const p1 = pool.run(job({ holdMs: 250 }))
    const p2 = pool.run(job({ holdMs: 10 }))
    assert.deepEqual(pool.stats(), { running: 1, queued: 1 })
    await assert.rejects(pool.run(job()), (e: unknown) => e instanceof ArchiveError && e.code === 'zip_busy' && e.status === 503 && e.retryAfter === 5)
    await Promise.all([p1, p2])
    assert.deepEqual(pool.stats(), { running: 0, queued: 0 })
  })
  test('2 workers + queue 4: the 7th concurrent job is refused', async () => {
    const pool = createPool({ workerUrl: fx('ok-worker.mjs'), workers: 2, queue: 4, timeoutMs: 10_000 })
    const ok = Array.from({ length: 6 }, () => pool.run(job({ holdMs: 200 })))
    assert.deepEqual(pool.stats(), { running: 2, queued: 4 })
    await assert.rejects(pool.run(job()), code('zip_busy'))
    await Promise.all(ok)
  })
  test('abort while running terminates the worker', async () => {
    const pool = createPool({ workerUrl: fx('spin-worker.mjs'), workers: 1, queue: 1, timeoutMs: 20_000 })
    const ac = new AbortController()
    const p = pool.run(job(), ac.signal)
    assert.equal(pool.stats().running, 1)
    ac.abort()
    await assert.rejects(p, code('zip_aborted'))
    assert.deepEqual(pool.stats(), { running: 0, queued: 0 })
  })
  test('abort while queued removes the job without starting it', async () => {
    const pool = createPool({ workerUrl: fx('ok-worker.mjs'), workers: 1, queue: 2, timeoutMs: 10_000 })
    const p1 = pool.run(job({ holdMs: 150 }))
    const ac = new AbortController()
    const p2 = pool.run(job(), ac.signal)
    assert.equal(pool.stats().queued, 1)
    ac.abort()
    await assert.rejects(p2, code('zip_aborted'))
    assert.equal(pool.stats().queued, 0)
    await p1
  })
  test('fails closed when the worker entry is missing', async () => {
    const pool = createPool({ workerUrl: fx('does-not-exist.mjs'), workers: 1, queue: 1, timeoutMs: 1000 })
    await assert.rejects(pool.run(job()), code('zip_unavailable'))
  })
  test('the real worker extracts a benign archive (resourceLimits applied)', async () => {
    const zip = await benignZip({ 'p/a.md': '# hi', 'p/b.csv': 'a,b\n1,2\n' })
    const r = await runExtraction({ buf: zip, maxMembers: 10, textChars: 10_000, email: 'u@test.invalid' })
    assert.deepEqual(r.members.map((m) => m.path), ['p/a.md', 'p/b.csv'])
  })
  test('the real worker maps a guard refusal to the same ArchiveError code', async () => {
    await assert.rejects(runExtraction({ buf: Buffer.from('not a zip'), maxMembers: 10, textChars: 1000, email: 'u@test.invalid' }), code('zip_invalid'))
  })
  test('ARCHIVE_IN_PROCESS=1 runs the guard in-process (tests and local dev only)', async () => {
    process.env.ARCHIVE_IN_PROCESS = '1'
    try {
      const r = await runExtraction({ buf: await benignZip({ 'a.txt': 'x' }), maxMembers: 1, textChars: 100, email: 'u@test.invalid' })
      assert.equal(r.members.length, 1)
    } finally {
      delete process.env.ARCHIVE_IN_PROCESS
    }
  })
})
