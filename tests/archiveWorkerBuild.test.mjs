// G-archive-worker: the production server build ships the archive worker as its own
// entry (server-dist/archive-worker.mjs) and it starts and extracts WITHOUT node_modules
// (the Apps runtime ships none). One extraction through the built bundle.
//
//   node --test tests/archiveWorkerBuild.test.mjs
//       builds into a temp folder (scripts/build-appkit.mjs)
//   ARCHIVE_WORKER_DIST=server-dist node --test tests/archiveWorkerBuild.test.mjs
//       checks an existing build instead
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { benignZip } from './helpers/zipcraft.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(path.join(tmpdir(), 'ai-prism-archive-worker-'))
let dist

before(async () => {
  if (process.env.ARCHIVE_WORKER_DIST) dist = path.resolve(ROOT, process.env.ARCHIVE_WORKER_DIST)
  else {
    const { buildServer } = await import('../scripts/build-appkit.mjs')
    dist = path.join(work, 'build')
    await buildServer({ outdir: dist })
  }
})
after(() => rmSync(work, { recursive: true, force: true }))

const MiB = 1024 * 1024
// the shape server/domains/chat/archive/limits.ts hands the worker
const LIMITS = {
  maxCompressedBytes: 50 * MiB, maxEntries: 1000, maxMembersRead: 50, maxEntryBytes: 20 * MiB, maxTotalBytes: 200 * MiB,
  maxRatio: 100, methods: [0, 8], maxPathChars: 512, maxDepth: 16, bundleTextChars: 200_000, timeoutMs: 30_000,
  workers: 2, queue: 4, workerOldGenMb: 256, workerYoungGenMb: 32,
}

function runBuilt(buf, limits = LIMITS) {
  const file = path.join(dist, 'archive-worker.mjs')
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length)
  return new Promise((resolve, reject) => {
    const w = new Worker(pathToFileURL(file), {
      workerData: { job: { buf: ab, maxMembers: 10, textChars: 10_000, email: 'u@test.invalid' }, limits },
      transferList: [ab],
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
    })
    w.once('message', (m) => resolve(m))
    w.once('error', reject)
  })
}

test('the build emits archive-worker.mjs, under the 10 MB Apps file limit', () => {
  const f = path.join(dist, 'archive-worker.mjs')
  assert.ok(existsSync(f), 'server-dist/archive-worker.mjs missing')
  assert.ok(statSync(f).size < 9_500_000)
})

test('the built worker extracts a benign archive', async () => {
  const m = await runBuilt(await benignZip({ 'p/a.md': '# built worker', 'p/b.csv': 'a,b\n1,2\n' }))
  assert.equal(m.ok, true, JSON.stringify(m))
  assert.deepEqual(m.result.members.map((x) => x.path), ['p/a.md', 'p/b.csv'])
  assert.match(m.result.members[0].text, /built worker/)
})

test('the built worker refuses a hostile archive with the guard code', async () => {
  const m = await runBuilt(Buffer.from('not a zip'))
  assert.equal(m.ok, false)
  assert.equal(m.code, 'zip_invalid')
})
