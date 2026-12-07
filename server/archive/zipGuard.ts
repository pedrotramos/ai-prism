// The archive guard (design B.4 "The guard"): one yauzl-based reader that counts REAL
// inflated bytes, used for user ZIPs (`extractZip`), for every OOXML document before
// mammoth / xlsx / the pptx reader (`assertSafeOoxml`, finding E1) and for the skills
// upload (`readZipEntryText`, finding E2). Nothing ever touches the filesystem, so a
// symlink or a traversal name cannot write anywhere; hostile names are refused or
// skipped before they reach the model or the UI.
//
// Refuse vs skip (ADR-31.3): traversal, absolute paths, control characters, encryption,
// unsupported methods, entry count and bomb signals refuse the WHOLE archive
// (`ArchiveError`); hidden/ignored/secret-like files, symlinks, nested archives,
// unsupported types, mismatches, oversize and over-budget members are skipped and listed.
import * as yauzl from 'yauzl'
import { ARCHIVE_LIMITS, MiB, OOXML_LIMITS } from './limits.ts'
import type { ArchiveLimits, OoxmlLimits } from './limits.ts'
import { DOCUMENT_EXTENSIONS, classifyPath, looksBinary, magicMatches, normalizePath, extOf } from './memberPolicy.ts'

export type ArchiveRefusal =
  | 'zip_invalid'
  | 'zip_encrypted'
  | 'zip_unsafe_path'
  | 'zip_too_many_entries'
  | 'zip_bomb'
  | 'zip_unsupported'
  | 'zip_too_large'
  | 'zip_timeout'
  | 'zip_empty'
  // pool-level: the worker pool is full (503 + Retry-After), the worker entry is missing
  // (fail closed), or the request closed while the job was queued or running
  | 'zip_busy'
  | 'zip_unavailable'
  | 'zip_aborted'

export type SkipReason =
  | 'hidden' | 'ignored_dir' | 'symlink' | 'not_regular' | 'nested_archive' | 'unsupported_type'
  | 'type_mismatch' | 'binary' | 'too_large' | 'bad_path' | 'duplicate' | 'over_count' | 'over_text_budget' | 'secret_like'

export interface SkippedMember { path: string; reason: SkipReason }

export class ArchiveError extends Error {
  code: ArchiveRefusal
  /** HTTP status the route should answer (503 for zip_busy). */
  status?: number
  retryAfter?: number
  /** `not_a_zip` when the bytes carry no end-of-central-directory record at all. */
  detail?: string
  /** What was skipped before the refusal (zip_empty), for the user-facing explanation. */
  skipped?: SkippedMember[]
  constructor(code: ArchiveRefusal, message?: string, extra: { status?: number; retryAfter?: number; detail?: string; skipped?: SkippedMember[] } = {}) {
    super(message ? `${code}: ${message}` : code)
    this.name = 'ArchiveError'
    this.code = code
    if (extra.status !== undefined) this.status = extra.status
    if (extra.retryAfter !== undefined) this.retryAfter = extra.retryAfter
    if (extra.detail !== undefined) this.detail = extra.detail
    if (extra.skipped !== undefined) this.skipped = extra.skipped
  }
}

export interface ExtractedMember { path: string; ext: string; bytes: number; text: string; truncated: boolean }
export interface ExtractResult { members: ExtractedMember[]; skipped: SkippedMember[]; inflatedBytes: number; entries: number }

type ScanLimits = Pick<ArchiveLimits | OoxmlLimits, 'maxEntries' | 'maxEntryBytes' | 'maxTotalBytes' | 'maxRatio' | 'methods'>

export interface EntryInfo {
  /** yauzl-validated name, backslashes already turned into `/`. */
  fileName: string
  /** NFC-normalized path without `./` and empty segments. */
  path: string
  compressedSize: number
  declaredSize: number
}

/** A sink for one entry's inflated bytes. `done` may throw an ArchiveError (it refuses the archive). */
interface Reader {
  chunk(c: Buffer): void
  done(totalBytes: number): void | Promise<void>
}
type Visit = (info: EntryInfo) => Reader | null | undefined

function mapError(e: unknown): ArchiveError {
  if (e instanceof ArchiveError) return e
  const m = String((e as { message?: unknown })?.message ?? e)
  if (/absolute path|invalid relative path|invalid characters in fileName/i.test(m)) return new ArchiveError('zip_unsafe_path', 'unsafe entry name')
  if (/encryption|encrypted/i.test(m)) return new ArchiveError('zip_encrypted')
  if (/too many bytes/i.test(m)) return new ArchiveError('zip_bomb', 'an entry inflates beyond its declared size')
  if (/end of central directory record signature not found/i.test(m)) return new ArchiveError('zip_invalid', 'not a zip file', { detail: 'not_a_zip' })
  if (/unsupported compression method/i.test(m)) return new ArchiveError('zip_unsupported', m)
  return new ArchiveError('zip_invalid', m.slice(0, 200))
}

const S_IFMT = 0o170000
const S_IFREG = 0o100000
const S_IFDIR = 0o040000
const S_IFLNK = 0o120000

/**
 * Walks every central-directory record (all of them: one malicious name taints the archive),
 * applies the archive-wide refusals, and streams the entries `visit` asks for through a
 * byte counter (real bytes, never the declared sizes).
 */
function scan(buf: Buffer, lim: ScanLimits, visit: Visit, signal?: AbortSignal, onSkip?: (info: EntryInfo, reason: SkipReason) => void): Promise<{ entries: number; inflatedBytes: number }> {
  return new Promise((resolve, reject) => {
    let finished = false
    let zipfile: yauzl.ZipFile | null = null
    let stream: NodeJS.ReadableStream | null = null
    let total = 0
    const onAbort = () => fail(new ArchiveError('zip_aborted'))
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
      try { (stream as { destroy?: () => void } | null)?.destroy?.() } catch { /* already closed */ }
      try { zipfile?.close() } catch { /* already closed */ }
    }
    const fail = (e: unknown) => {
      if (finished) return
      finished = true
      cleanup()
      reject(mapError(e))
    }
    if (signal?.aborted) return fail(new ArchiveError('zip_aborted'))
    signal?.addEventListener('abort', onAbort, { once: true })

    yauzl.fromBuffer(buf, { lazyEntries: true, decodeStrings: true, validateEntrySizes: true, strictFileNames: false }, (err, zf) => {
      if (err || !zf) return fail(err ?? new Error('zip_invalid'))
      zipfile = zf
      if (zf.entryCount > lim.maxEntries) return fail(new ArchiveError('zip_too_many_entries', `${zf.entryCount} entries`))
      zf.on('error', fail)
      zf.on('end', () => {
        if (finished) return
        finished = true
        signal?.removeEventListener('abort', onAbort)
        resolve({ entries: zf.entryCount, inflatedBytes: total })
      })
      zf.on('entry', (entry: yauzl.Entry) => {
        if (finished) return
        handle(entry).catch(fail)
      })
      const next = () => { if (!finished) zf.readEntry() }

      const handle = async (entry: yauzl.Entry): Promise<void> => {
        if (/[\u0000-\u001f\u007f]/.test(entry.fileName)) throw new ArchiveError('zip_unsafe_path', 'control character in an entry name')
        if (entry.isEncrypted()) throw new ArchiveError('zip_encrypted')
        if (!lim.methods.includes(entry.compressionMethod)) throw new ArchiveError('zip_unsupported', `method ${entry.compressionMethod}`)
        const isDir = entry.fileName.endsWith('/')
        if (isDir) return next()
        const path = normalizePath(entry.fileName)
        if (path === null || path === '') throw new ArchiveError('zip_unsafe_path', 'bad entry name')
        const unix = entry.versionMadeBy >> 8 === 3
        const mode = unix ? (entry.externalFileAttributes >>> 16) & 0xffff : 0
        const type = mode & S_IFMT
        const info: EntryInfo = { fileName: entry.fileName, path, compressedSize: entry.compressedSize, declaredSize: entry.uncompressedSize }
        let reader: Reader | null | undefined
        if (unix && type === S_IFLNK) onSkip?.(info, 'symlink')
        else if (unix && type !== 0 && type !== S_IFREG && type !== S_IFDIR) onSkip?.(info, 'not_regular')
        else reader = visit(info)
        if (!reader) return next()
        if (entry.uncompressedSize > lim.maxEntryBytes) throw new ArchiveError('zip_bomb', 'an entry declares more than the per-entry cap')
        await new Promise<void>((res, rej) => {
          zf.openReadStream(entry, (e, s) => {
            if (e || !s) return rej(e ?? new Error('zip_invalid'))
            stream = s
            let n = 0
            s.on('data', (c: Buffer) => {
              n += c.length
              total += c.length
              if (n > lim.maxEntryBytes || total > lim.maxTotalBytes || (n > MiB && n > entry.compressedSize * lim.maxRatio)) {
                s.destroy()
                return rej(new ArchiveError('zip_bomb', 'inflated size, total or ratio over the cap'))
              }
              reader!.chunk(c)
            })
            s.on('error', rej)
            s.on('end', () => Promise.resolve(reader!.done(n)).then(() => res(), rej))
          })
        })
        stream = null
        next()
      }
      next()
    })
  })
}

function toBuffer(parts: Buffer[]): Buffer {
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts)
}

export interface ExtractOpts {
  limits: ArchiveLimits
  maxMembers: number
  textChars: number
  signal?: AbortSignal
}

type ExtractText = (filename: string, buffer: Buffer, opts?: { guarded?: boolean }) => Promise<string>

/**
 * Opens an archive and reads its members' text (rules 1-7 of the design). The text is
 * produced here, so inflated bytes never leave the worker.
 */
export async function extractZip(buf: Buffer, opts: ExtractOpts & { extract?: ExtractText }): Promise<ExtractResult> {
  const { limits, maxMembers, textChars, signal } = opts
  if (buf.length > limits.maxCompressedBytes) throw new ArchiveError('zip_too_large')
  const files = opts.extract ? null : await import('../files.ts')
  const extract: ExtractText = opts.extract ?? files!.extractText
  const perFileCap = files?.MAX_CHARS_PER_FILE ?? 50_000

  const members: ExtractedMember[] = []
  const skipped: SkippedMember[] = []
  const seen = new Set<string>()
  let chars = 0
  const skip = (path: string, reason: SkipReason) => { skipped.push({ path, reason }) }
  const drop = (path: string, reason: SkipReason): null => { skip(path, reason); return null }
  {
    const visit: Visit = (info) => {
      const { path } = info
      const reason = classifyPath(path, limits)
      if (reason) return drop(path, reason)
      const key = path.toLowerCase()
      if (seen.has(key)) return drop(path, 'duplicate')
      seen.add(key)
      if (members.length >= maxMembers) return drop(path, 'over_count')
      if (chars >= textChars) return drop(path, 'over_text_budget')
      if (info.declaredSize > limits.maxEntryBytes) return drop(path, 'too_large')
      const parts: Buffer[] = []
      return {
        chunk: (c) => { parts.push(c) },
        done: async (n) => {
          const data = n === 0 ? Buffer.alloc(0) : toBuffer(parts)
          const ext = extOf(path)
          if (!magicMatches(ext, data.subarray(0, 8))) return skip(path, 'type_mismatch')
          const isDoc = DOCUMENT_EXTENSIONS.includes(ext)
          if (!isDoc && looksBinary(data)) return skip(path, 'binary')
          if (ext === 'docx' || ext === 'pptx' || ext === 'xlsx') await assertSafeOoxml(data, path)
          let text = await extract(path, data, { guarded: true })
          let truncated = text.length > perFileCap
          const room = textChars - chars
          if (text.length > room) { text = text.slice(0, room); truncated = true }
          chars += text.length
          members.push({ path, ext, bytes: n, text, truncated })
        },
      }
    }
    const { entries, inflatedBytes } = await scan(buf, limits, visit, signal, (info, reason) => skip(info.path, reason))
    if (members.length === 0) throw new ArchiveError('zip_empty', undefined, { skipped })
    return { members, skipped, inflatedBytes, entries }
  }
}

/** Counts real bytes, entries and ratios and keeps nothing. Throws ArchiveError. */
export async function assertSafeZip(buf: Buffer, lim: ScanLimits = ARCHIVE_LIMITS, signal?: AbortSignal): Promise<void> {
  await scan(buf, lim, () => ({ chunk() {}, done() {} }), signal)
}

/**
 * The guard in front of mammoth, xlsx and the pptx reader. A buffer with no zip structure at
 * all passes: the real parser reports it exactly as it does today.
 */
export async function assertSafeOoxml(buf: Buffer, _name: string, lim: ScanLimits = OOXML_LIMITS): Promise<void> {
  try {
    await assertSafeZip(buf, lim)
  } catch (e) {
    if (e instanceof ArchiveError && e.code === 'zip_invalid' && e.detail === 'not_a_zip') return
    throw e
  }
}

/** The first entry whose name matches, as UTF-8 text, after the whole archive passed the guard. null when none matches. */
export async function readZipEntryText(buf: Buffer, match: (path: string) => boolean, lim: ScanLimits = ARCHIVE_LIMITS, signal?: AbortSignal): Promise<string | null> {
  let found: Buffer | null = null
  await scan(buf, lim, (info) => {
    if (found || !match(info.path)) return { chunk() {}, done() {} }
    const parts: Buffer[] = []
    return {
      chunk: (c) => { parts.push(c) },
      done: () => { found = Buffer.concat(parts) },
    }
  }, signal)
  return found === null ? null : (found as Buffer).toString('utf8')
}
