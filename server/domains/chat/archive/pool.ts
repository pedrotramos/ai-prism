// The extraction pool (design B.4 "Worker and pool"): a FRESH worker_thread per job under
// V8 resourceLimits and a hard timeout; `workers` run at once and `queue` wait; past that
// the answer is zip_busy (503 + Retry-After 5). Fails closed when the worker entry is
// missing. ARCHIVE_IN_PROCESS=1 (tests and local dev without a build) runs the guard in the
// calling thread instead.
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { ResourceLimits } from 'node:worker_threads'
import { ARCHIVE_LIMITS } from './limits.ts'
import type { ArchiveLimits } from './limits.ts'
import { ArchiveError, extractZip } from './zipGuard.ts'
import type { ArchiveRefusal, ExtractResult } from './zipGuard.ts'

export interface ExtractJob {
  buf: Buffer
  maxMembers: number
  textChars: number
  /** Chat: return the images inside the archive too (vision input). */
  withImages?: boolean
  /** The owner: carried for logging and per-user accounting by the caller. */
  email: string
}

export interface PoolOpts {
  workerUrl: URL | null
  workers: number
  queue: number
  timeoutMs: number
  resourceLimits?: ResourceLimits
  limits?: ArchiveLimits
}

interface Waiting {
  job: ExtractJob
  signal?: AbortSignal
  resolve: (r: ExtractResult) => void
  reject: (e: unknown) => void
  onAbort?: () => void
}

export function createPool(opts: PoolOpts) {
  const limits = opts.limits ?? ARCHIVE_LIMITS
  const resourceLimits: ResourceLimits = opts.resourceLimits ?? {
    maxOldGenerationSizeMb: limits.workerOldGenMb,
    maxYoungGenerationSizeMb: limits.workerYoungGenMb,
    stackSizeMb: 4,
  }
  let running = 0
  const waiting: Waiting[] = []

  const workerAvailable = () => {
    if (!opts.workerUrl) return false
    try { return existsSync(fileURLToPath(opts.workerUrl)) } catch { return false }
  }

  function start(w: Waiting): void {
    running++
    // the buffer is copied once into a transferable ArrayBuffer: the caller keeps its own
    const ab = w.job.buf.buffer.slice(w.job.buf.byteOffset, w.job.buf.byteOffset + w.job.buf.byteLength) as ArrayBuffer
    const { buf: _buf, ...rest } = w.job
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const worker = new Worker(opts.workerUrl!, { workerData: { job: { ...rest, buf: ab }, limits }, transferList: [ab], resourceLimits })
    const settle = (fn: () => void, terminate: boolean) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (w.onAbort) w.signal?.removeEventListener('abort', w.onAbort)
      const done = () => {
        running--
        fn()
        drain()
      }
      if (terminate) void worker.terminate().then(done, done)
      else done()
    }
    timer = setTimeout(() => settle(() => w.reject(new ArchiveError('zip_timeout', undefined, { inflatedBytes: limits.maxTotalBytes })), true), opts.timeoutMs)
    timer.unref?.()
    w.onAbort = () => settle(() => w.reject(new ArchiveError('zip_aborted', undefined, { inflatedBytes: limits.maxTotalBytes })), true)
    if (w.signal) {
      if (w.signal.aborted) w.onAbort()
      else w.signal.addEventListener('abort', w.onAbort, { once: true })
    }
    worker.once('message', (m: { ok: boolean; result?: ExtractResult; code?: ArchiveRefusal; message?: string; skipped?: ArchiveError['skipped']; inflatedBytes?: number }) => {
      if (m.ok) settle(() => w.resolve(m.result as ExtractResult), true)
      else settle(() => w.reject(new ArchiveError(m.code ?? 'zip_invalid', m.message?.replace(/^zip_[a-z_]+: ?/, ''), { ...(m.skipped ? { skipped: m.skipped } : {}), inflatedBytes: Number.isInteger(m.inflatedBytes) && (m.inflatedBytes as number) >= 0 ? (m.inflatedBytes as number) : limits.maxTotalBytes })), true) // a reply without a valid count is unknown work: the cap
    })
    worker.once('error', (e: Error & { code?: string }) => {
      if (e.code === 'ERR_WORKER_OUT_OF_MEMORY') settle(() => w.reject(new ArchiveError('zip_bomb', 'worker out of memory', { inflatedBytes: limits.maxTotalBytes })), true)
      else settle(() => w.reject(new ArchiveError('zip_invalid', `worker failed: ${String(e.message).slice(0, 160)}`, { inflatedBytes: limits.maxTotalBytes })), true)
    })
    worker.once('exit', () => settle(() => w.reject(new ArchiveError('zip_invalid', 'worker exited without a result', { inflatedBytes: limits.maxTotalBytes })), false))
  }

  function drain(): void {
    while (running < opts.workers && waiting.length) start(waiting.shift()!)
  }

  return {
    run(job: ExtractJob, signal?: AbortSignal): Promise<ExtractResult> {
      if (!workerAvailable()) return Promise.reject(new ArchiveError('zip_unavailable', 'archive worker entry missing'))
      if (signal?.aborted) return Promise.reject(new ArchiveError('zip_aborted'))
      if (running >= opts.workers && waiting.length >= opts.queue) {
        return Promise.reject(new ArchiveError('zip_busy', undefined, { status: 503, retryAfter: 5 }))
      }
      return new Promise<ExtractResult>((resolve, reject) => {
        const w: Waiting = { job, signal, resolve, reject }
        if (running < opts.workers) return start(w)
        w.onAbort = () => {
          const i = waiting.indexOf(w)
          if (i >= 0) waiting.splice(i, 1)
          reject(new ArchiveError('zip_aborted'))
        }
        signal?.addEventListener('abort', w.onAbort, { once: true })
        waiting.push(w)
      })
    },
    stats: () => ({ running, queued: waiting.length }),
  }
}

/** Built bundle: `archive-worker.mjs` beside the chunk; dev (type stripping): `worker.ts` beside this file. */
export function defaultWorkerUrl(): URL | null {
  if (process.env.ARCHIVE_WORKER_PATH) return pathToFileURL(path.resolve(process.env.ARCHIVE_WORKER_PATH))
  let dir: string | null = null
  if (typeof __dirname === 'string') dir = __dirname
  else if (typeof import.meta?.url === 'string') dir = path.dirname(fileURLToPath(import.meta.url))
  if (!dir) return null
  for (const f of ['archive-worker.mjs', 'worker.ts']) {
    const p = path.join(dir, f)
    if (existsSync(p)) return pathToFileURL(p)
  }
  return null
}

let shared: ReturnType<typeof createPool> | null = null

/** One extraction through the shared per-instance pool (2 + queue 4). */
export async function runExtraction(job: ExtractJob, signal?: AbortSignal): Promise<ExtractResult> {
  if (process.env.ARCHIVE_IN_PROCESS === '1') {
    return extractZip(job.buf, { limits: ARCHIVE_LIMITS, maxMembers: job.maxMembers, textChars: job.textChars, withImages: job.withImages, signal })
  }
  shared ??= createPool({ workerUrl: defaultWorkerUrl(), workers: ARCHIVE_LIMITS.workers, queue: ARCHIVE_LIMITS.queue, timeoutMs: ARCHIVE_LIMITS.timeoutMs })
  return shared.run(job, signal)
}

/** False when the worker entry is missing: archive uploads must stay off (fail closed). */
export function archiveWorkerAvailable(): boolean {
  return process.env.ARCHIVE_IN_PROCESS === '1' || defaultWorkerUrl() !== null
}
