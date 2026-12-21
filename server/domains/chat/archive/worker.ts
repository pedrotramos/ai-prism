// Worker entry: one archive, one fresh worker_thread (no state shared between users'
// archives). Runs the guard AND the member text extraction here, so the inflated bytes
// never reach the main thread: the reply holds the text, the manifest and (chat only) the
// accepted images, capped per archive (ARCHIVE_MAX_IMAGES / _IMAGE_BYTES / _IMAGE_TOTAL_BYTES).
// Built as its own entry (`server-dist/archive-worker.mjs`, scripts/build-appkit.mjs).
import { parentPort, workerData } from 'node:worker_threads'
import { ArchiveError, extractZip } from './zipGuard.ts'
import type { ArchiveLimits } from './limits.ts'

interface WorkerJob { buf: ArrayBuffer; maxMembers: number; textChars: number; withImages?: boolean }

async function main(): Promise<void> {
  const { job, limits } = workerData as { job: WorkerJob; limits: ArchiveLimits }
  try {
    const result = await extractZip(Buffer.from(job.buf), { limits, maxMembers: job.maxMembers, textChars: job.textChars, withImages: job.withImages })
    parentPort!.postMessage({ ok: true, result })
  } catch (e) {
    if (e instanceof ArchiveError) parentPort!.postMessage({ ok: false, code: e.code, message: e.message, skipped: e.skipped, inflatedBytes: e.inflatedBytes })
    else parentPort!.postMessage({ ok: false, code: 'zip_invalid', message: String((e as Error)?.message ?? e).slice(0, 200), inflatedBytes: limits.maxTotalBytes }) // unknown work: the cap
  }
}

void main()
