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
import zlib from 'node:zlib'
import { ARCHIVE_LIMITS, MiB, OOXML_LIMITS } from './limits.ts'
import type { ArchiveLimits, OoxmlLimits } from './limits.ts'
import { DOCUMENT_EXTENSIONS, classifyPath, imageMimeOf, looksBinary, magicMatches, normalizePath, extOf, UNSAFE_NAME_CHARS } from './memberPolicy.ts'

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
  | 'image_over_count' | 'image_too_large' | 'image_over_budget' | 'model_no_vision'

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
  /** Bytes the guard actually inflated before it refused (0 for a refusal decided from the headers alone). Charged to the quota. */
  inflatedBytes = 0
  constructor(code: ArchiveRefusal, message?: string, extra: { status?: number; retryAfter?: number; detail?: string; skipped?: SkippedMember[]; inflatedBytes?: number } = {}) {
    super(message ? `${code}: ${message}` : code)
    this.name = 'ArchiveError'
    this.code = code
    if (extra.status !== undefined) this.status = extra.status
    if (extra.retryAfter !== undefined) this.retryAfter = extra.retryAfter
    if (extra.detail !== undefined) this.detail = extra.detail
    if (extra.skipped !== undefined) this.skipped = extra.skipped
    if (extra.inflatedBytes !== undefined) this.inflatedBytes = extra.inflatedBytes
  }
}

export interface ExtractedMember { path: string; ext: string; bytes: number; text: string; truncated: boolean }
/** An image member (chat only): the bytes go to the model as vision input, labeled with `path`. */
export interface ExtractedImage { path: string; mime: string; bytes: number; data: Uint8Array }
export interface ExtractResult { members: ExtractedMember[]; skipped: SkippedMember[]; inflatedBytes: number; entries: number; images?: ExtractedImage[] }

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
/**
 * Pass 1, before any byte is inflated: the local-file extents the central directory declares
 * (offset .. the real data start from the local header, 30 + name + extra, plus the declared compressed size) must not overlap each other nor run into the central directory. A forged compressed
 * size is how one entry borrows another's bytes (or padding) to hide its real ratio; honest
 * archives, with or without local extra fields, never trip this. Local and central names must match.
 */
function preflight(buf: Buffer, lim: ScanLimits, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (e?: unknown) => {
      if (done) return
      done = true
      signal?.removeEventListener('abort', onAbort)
      try { zf?.close() } catch { /* already closed */ }
      if (e) reject(mapError(e))
      else resolve()
    }
    const onAbort = () => finish(new ArchiveError('zip_aborted'))
    let zf: yauzl.ZipFile | null = null
    if (signal?.aborted) return finish(new ArchiveError('zip_aborted'))
    signal?.addEventListener('abort', onAbort, { once: true })
    yauzl.fromBuffer(buf, { lazyEntries: true, decodeStrings: false, validateEntrySizes: true, strictFileNames: false }, (err, z) => {
      if (err || !z) return finish(err ?? new Error('zip_invalid'))
      zf = z
      if (z.entryCount > lim.maxEntries) return finish(new ArchiveError('zip_too_many_entries', `${z.entryCount} entries`))
      const cdOffset = (z as unknown as { readEntryCursor: number }).readEntryCursor
      const extents: Array<{ start: number; end: number }> = []
      z.on('error', finish)
      z.on('entry', (e: yauzl.Entry) => {
        // the REAL data start: yauzl reads data after the local header's own name and extra field,
        // which may differ from the central directory's lengths
        const o = e.relativeOffsetOfLocalHeader
        if (o + 30 > buf.length || buf.readUInt32LE(o) !== 0x04034b50) return finish(new ArchiveError('zip_invalid', 'bad local file header'))
        const nameLen = buf.readUInt16LE(o + 26)
        const extraLen = buf.readUInt16LE(o + 28)
        const central = e.fileName as unknown as Buffer // decodeStrings: false
        // a local name that differs from the central one is a parser differential (JSZip reads the local one)
        if (nameLen !== central.length || !buf.subarray(o + 30, o + 30 + nameLen).equals(central)) return finish(new ArchiveError('zip_unsafe_path', 'local and central names differ'))
        extents.push({ start: o, end: o + 30 + nameLen + extraLen + e.compressedSize })
        z.readEntry()
      })
      z.on('end', () => {
        extents.sort((a, b) => a.start - b.start || a.end - b.end)
        for (let i = 0; i < extents.length; i++) {
          const x = extents[i]!
          const nextStart = i + 1 < extents.length ? extents[i + 1]!.start : cdOffset
          if (x.end > nextStart) return finish(new ArchiveError('zip_bomb', 'overlapping or out-of-bounds entry data'))
        }
        finish()
      })
      z.readEntry()
    })
  })
}

async function scan(buf: Buffer, lim: ScanLimits, visit: Visit, signal?: AbortSignal, onSkip?: (info: EntryInfo, reason: SkipReason) => void): Promise<{ entries: number; inflatedBytes: number }> {
  await preflight(buf, lim, signal)
  return scanEntries(buf, lim, visit, signal, onSkip)
}

/**
 * `onSkip` set: a symlink or special entry is skipped and reported (the extractor never parses it).
 * `onSkip` unset: it is REFUSED (zip_unsafe_path), because the caller hands the buffer to a parser
 * (mammoth, SheetJS, JSZip) that ignores the unix mode and would inflate that part uncounted.
 */
function scanEntries(buf: Buffer, lim: ScanLimits, visit: Visit, signal?: AbortSignal, onSkip?: (info: EntryInfo, reason: SkipReason) => void): Promise<{ entries: number; inflatedBytes: number }> {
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
      const err = mapError(e)
      err.inflatedBytes = Math.max(err.inflatedBytes, total) // what this scan really inflated before refusing
      reject(err)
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
        if (UNSAFE_NAME_CHARS.test(entry.fileName)) throw new ArchiveError('zip_unsafe_path', 'control or direction character in an entry name')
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
        const special = unix && (type === S_IFLNK || (type !== 0 && type !== S_IFREG && type !== S_IFDIR))
        if (special && !onSkip) throw new ArchiveError('zip_unsafe_path', 'symlink or special entry')
        if (special) onSkip!(info, type === S_IFLNK ? 'symlink' : 'not_regular')
        else reader = visit(info)
        if (!reader) return next()
        if (entry.uncompressedSize > lim.maxEntryBytes) throw new ArchiveError('zip_bomb', 'an entry declares more than the per-entry cap')
        await new Promise<void>((res, rej) => {
          // Compressed entries are read RAW and inflated here, so the ratio uses the bytes the
          // inflater really consumed, never the (forgeable) compressed size in the headers.
          const deflated = entry.compressionMethod === 8
          zf.openReadStream(entry, deflated ? { decompress: false } : {}, (e, raw) => {
            if (e || !raw) return rej(e ?? new Error('zip_invalid'))
            const inflater = deflated ? zlib.createInflateRaw() : null
            const s: NodeJS.ReadableStream & { destroy(): void } = inflater ?? raw
            const stop = () => { raw.destroy(); inflater?.destroy() }
            stream = { destroy: stop } as unknown as NodeJS.ReadableStream
            if (inflater) {
              raw.on('error', rej)
              raw.pipe(inflater)
            }
            let n = 0
            s.on('data', (c: Buffer) => {
              n += c.length
              total += c.length
              // early exit on the declared size (honest archives), the final check below uses real bytes
              if (n > lim.maxEntryBytes || total > lim.maxTotalBytes || (n > MiB && n > entry.compressedSize * lim.maxRatio)) {
                stop()
                return rej(new ArchiveError('zip_bomb', 'inflated size, total or ratio over the cap'))
              }
              reader!.chunk(c)
            })
            s.on('error', rej)
            s.on('end', () => {
              if (inflater) {
                const consumed = Math.max(inflater.bytesWritten, 1)
                if (n !== entry.uncompressedSize) return rej(new ArchiveError(n > entry.uncompressedSize ? 'zip_bomb' : 'zip_invalid', 'entry size differs from its header'))
                if (n > MiB && n > consumed * lim.maxRatio) return rej(new ArchiveError('zip_bomb', 'compression ratio over the cap'))
              }
              Promise.resolve(reader!.done(n)).then(() => res(), rej)
            })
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
  /** Chat: raster images (png/jpg/gif/webp) at any depth are returned in `images`; off (projects) they stay `unsupported_type`. */
  withImages?: boolean
}

type ExtractText = (filename: string, buffer: Buffer, opts?: { guarded?: boolean }) => Promise<string>

/**
 * Opens an archive and reads its members' text (rules 1-7 of the design). The text is
 * produced here, so inflated bytes never leave the worker.
 */
export async function extractZip(buf: Buffer, opts: ExtractOpts & { extract?: ExtractText }): Promise<ExtractResult> {
  const { limits, maxMembers, textChars, signal, withImages } = opts
  if (buf.length > limits.maxCompressedBytes) throw new ArchiveError('zip_too_large')
  const files = opts.extract ? null : await import('../files.ts')
  const extract: ExtractText = opts.extract ?? files!.extractText
  const perFileCap = files?.MAX_CHARS_PER_FILE ?? 50_000

  const members: ExtractedMember[] = []
  const skipped: SkippedMember[] = []
  const images: ExtractedImage[] = []
  const seen = new Set<string>()
  let imageBytes = 0 // declared bytes of the images accepted so far
  let chars = 0
  const skip = (path: string, reason: SkipReason) => { skipped.push({ path, reason }) }
  const drop = (path: string, reason: SkipReason): null => { skip(path, reason); return null }
  {
    const visit: Visit = (info) => {
      const { path } = info
      const reason = classifyPath(path, limits)
      const mime = withImages && reason === 'unsupported_type' ? imageMimeOf(path) : null
      if (reason && !mime) return drop(path, reason)
      const key = path.toLowerCase()
      if (seen.has(key)) return drop(path, 'duplicate')
      seen.add(key)
      if (mime) {
        if (info.declaredSize > limits.maxImageBytes) return drop(path, 'image_too_large')
        if (images.length >= limits.maxImages) return drop(path, 'image_over_count')
        if (imageBytes + info.declaredSize > limits.maxImageTotalBytes) return drop(path, 'image_over_budget')
        imageBytes += info.declaredSize
        const iparts: Buffer[] = []
        return {
          chunk: (c) => { iparts.push(c) },
          done: (n) => {
            const data = n === 0 ? Buffer.alloc(0) : toBuffer(iparts)
            if (!magicMatches(extOf(path), data.subarray(0, 12))) {
              imageBytes -= info.declaredSize // a renamed non-image never held budget: it must not starve a valid image
              return skip(path, 'type_mismatch')
            }
            images.push({ path, mime, bytes: n, data: new Uint8Array(data) })
          },
        }
      }
      if (members.length >= maxMembers) return drop(path, 'over_count')
      if (chars >= textChars) return drop(path, 'over_text_budget')
      if (info.declaredSize > limits.maxEntryBytes) return drop(path, 'too_large')
      const parts: Buffer[] = []
      return {
        chunk: (c) => { parts.push(c) },
        done: async (n) => {
          const data = n === 0 ? Buffer.alloc(0) : toBuffer(parts)
          const ext = extOf(path)
          if (!magicMatches(ext, data.subarray(0, 12))) return skip(path, 'type_mismatch')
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
    if (members.length === 0 && images.length === 0) throw new ArchiveError('zip_empty', undefined, { skipped, inflatedBytes })
    return { members, skipped, inflatedBytes, entries, ...(withImages ? { images } : {}) }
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
