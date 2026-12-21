// Folder and ZIP attachments, client side (B31-4, design B.4 "Client").
//
// A folder is packed into ONE ZIP in the browser, and that ZIP goes through the same server path as a ZIP the user picked
// (ADR-31.1). Everything here is UX: the prefilter mirrors the policy the server publishes in `/api/models` →
// `archive_policy` so the user hears about skipped files BEFORE sending; the server re-checks every rule and stays the
// authority. Contents are never read except for the files that are packed, and the only path that leaves the browser is the
// relative one inside the folder (never the path on the user's disk, never the picked folder's parent).
import type { TFn } from './tFn.ts'

export type BundleOrigin = 'zip' | 'folder'

/** The member policy, as `/api/models` publishes it (snake_case on the wire, camelCase here). */
export interface ArchivePolicy {
  memberExtensions: string[]
  nestedArchiveExtensions: string[]
  ignoredDirs: string[]
  hiddenNames: string[]
  secretLike: { extensions: string[]; prefixes: string[]; names: string[]; patterns: string[] }
  imageExtensions: string[]
  maxImages: number
  maxImageBytes: number
  maxFiles: number
  maxEntries: number
  maxBytes: number
  maxPathChars: number
  maxDepth: number
}

/** Why a file will not be read: the server's reasons, plus the two the browser can tell first. */
export type ClientSkipReason =
  | 'hidden' | 'ignored_dir' | 'symlink' | 'not_regular' | 'nested_archive' | 'unsupported_type' | 'type_mismatch'
  | 'binary' | 'too_large' | 'bad_path' | 'duplicate' | 'over_count' | 'over_text_budget' | 'secret_like'
  | 'image_over_count' | 'image_too_large' | 'image_over_budget' | 'model_no_vision'
  | 'image' | 'unsafe_name'

export interface BundleEntry {
  /** relative to the folder, `/`-separated, NFC */
  path: string
  file: File
}

export interface PrefilterResult {
  keep: BundleEntry[]
  skipped: { path: string; reason: ClientSkipReason }[]
  keepBytes: number
  /** the whole folder is refused (nothing is sent) */
  refusal: 'too_many_entries' | 'nothing_to_read' | null
}

/** Fixed bytes of a ZIP: end record, and per entry a local header (30) + central record (46) before the two copies of the name. */
const ZIP_END_BYTES = 22
const ZIP_ENTRY_BYTES = 76

/** Entries walked before the folder is refused as too big (design: 2 000). */
export const MAX_WALK = 2000
/** Folder depth the drop walker follows. */
export const MAX_WALK_DEPTH = 16

/**
 * Characters a name may never carry. The same expression as `UNSAFE_NAME_CHARS` in server/domains/chat/archive/memberPolicy.ts (the test
 * compares the two sources): the server refuses a whole archive over one, so the browser drops that file instead.
 */
// biome-ignore lint: control characters are the point
export const UNSAFE_NAME_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'heif', 'tif', 'tiff', 'ico', 'avif'])

const strings = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null)

/** `archive_policy` from GET /api/models; null when the server did not publish one (ARCHIVE_UPLOADS=off) or it is malformed. */
export function parseArchivePolicy(raw: unknown): ArchivePolicy | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const sl = (r.secret_like || {}) as Record<string, unknown>
  const memberExtensions = strings(r.member_extensions)
  const nested = strings(r.nested_archive_extensions)
  const ignored = strings(r.ignored_dirs)
  const hidden = strings(r.hidden_names)
  const maxFiles = num(r.max_files)
  const maxEntries = num(r.max_entries)
  const maxBytes = num(r.max_bytes)
  const maxPathChars = num(r.max_path_chars)
  const maxDepth = num(r.max_depth)
  const secret = { extensions: strings(sl.extensions), prefixes: strings(sl.prefixes), names: strings(sl.names), patterns: strings(sl.patterns) }
  if (!memberExtensions || !nested || !ignored || !hidden || !secret.extensions || !secret.prefixes || !secret.names || !secret.patterns) return null
  if (!maxFiles || !maxEntries || !maxBytes || !maxPathChars || !maxDepth) return null
  return {
    memberExtensions,
    nestedArchiveExtensions: nested,
    ignoredDirs: ignored,
    hiddenNames: hidden,
    secretLike: { extensions: secret.extensions, prefixes: secret.prefixes, names: secret.names, patterns: secret.patterns },
    // an older server publishes no image rules: images stay unread, as before
    imageExtensions: strings(r.image_extensions) ?? [],
    maxImages: num(r.max_images) ?? 0,
    maxImageBytes: num(r.max_image_bytes) ?? 0,
    maxFiles,
    maxEntries,
    maxBytes,
    maxPathChars,
    maxDepth,
  }
}

const extOf = (path: string): string => {
  const base = path.slice(path.lastIndexOf('/') + 1)
  const i = base.lastIndexOf('.')
  return i > 0 || (i === 0 && base.length > 1) ? base.slice(i + 1).toLowerCase() : ''
}

const globToRegExp = (g: string): RegExp => new RegExp(`^${g.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)

function secretLike(base: string, p: ArchivePolicy): boolean {
  const b = base.toLowerCase()
  const s = p.secretLike
  if (s.names.includes(b)) return true
  if (s.prefixes.some((x) => b.startsWith(x))) return true
  if (s.patterns.some((g) => globToRegExp(g).test(b))) return true
  const e = b.includes('.') ? b.slice(b.lastIndexOf('.') + 1) : ''
  return s.extensions.includes(e)
}

/** The server's `classifyPath`, fed by the published policy. `null` = read it. */
function classify(path: string, p: ArchivePolicy): ClientSkipReason | null {
  const segs = path.split('/')
  if (path.length > p.maxPathChars || segs.length > p.maxDepth) return 'bad_path'
  const base = segs[segs.length - 1] ?? ''
  if (secretLike(base, p)) return 'secret_like'
  if (segs.some((s) => s.startsWith('.') || p.hiddenNames.includes(s.toLowerCase()))) return 'hidden'
  if (segs.slice(0, -1).some((s) => p.ignoredDirs.includes(s))) return 'ignored_dir'
  const e = extOf(path)
  if (p.nestedArchiveExtensions.includes(e)) return 'nested_archive'
  if (p.imageExtensions.includes(e)) return null // raster images are read (vision input), within the image caps in prefilter
  if (IMAGE_EXT.has(e) && !p.memberExtensions.includes(e)) return 'image' // formats the model cannot be sent (svg is text and a member)
  if (!p.memberExtensions.includes(e)) return 'unsupported_type'
  return null
}

const normalize = (name: string): string =>
  name.normalize('NFC').replace(/\\/g, '/').split('/').filter((s) => s !== '' && s !== '.').join('/')

/**
 * Decides, for every file of a folder, whether it is sent. Deterministic (path order), so the confirm line and the server
 * agree on which files an over-cap folder loses. `maxFiles` lowers the cap (a project with few free slots).
 */
export function prefilter(
  entries: { path: string; file: { size: number } }[],
  policy: ArchivePolicy,
  opts: { maxFiles?: number; maxBytes?: number; images?: boolean } = {}
): PrefilterResult {
  const out: PrefilterResult = { keep: [], skipped: [], keepBytes: 0, refusal: null }
  // chat reads images (vision input); a project stores text files only, so it asks for `images: false` and they stay 'image'
  if (opts.images === false) policy = { ...policy, imageExtensions: [] }
  if (entries.length > MAX_WALK) return { ...out, refusal: 'too_many_entries' }
  const cap = Math.max(0, Math.min(opts.maxFiles ?? policy.maxFiles, policy.maxFiles))
  // the ZIP is what is uploaded and the cap is on ITS size: budget its fixed structure too (local header + central record + name twice)
  const byteCap = Math.min(opts.maxBytes ?? policy.maxBytes, policy.maxBytes)
  let overhead = ZIP_END_BYTES
  const sorted = entries.map((e) => ({ e, path: e.path })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const seen = new Set<string>()
  let imageCount = 0
  for (const { e, path: raw } of sorted) {
    if (UNSAFE_NAME_CHARS.test(raw)) {
      out.skipped.push({ path: raw, reason: 'unsafe_name' })
      continue
    }
    const path = normalize(raw)
    const why = classify(path, policy)
    if (why) {
      out.skipped.push({ path: raw, reason: why })
      continue
    }
    const key = path.toLowerCase()
    if (seen.has(key)) {
      out.skipped.push({ path: raw, reason: 'duplicate' })
      continue
    }
    const isImage = policy.imageExtensions.includes(extOf(path))
    if (isImage) {
      const why2 = e.file.size > policy.maxImageBytes ? 'image_too_large' : imageCount >= policy.maxImages ? 'image_over_count' : null
      if (why2) {
        out.skipped.push({ path: raw, reason: why2 })
        continue
      }
    } else if (out.keep.length - imageCount >= cap) {
      out.skipped.push({ path: raw, reason: 'over_count' })
      continue
    }
    const entryOverhead = ZIP_ENTRY_BYTES + 2 * new TextEncoder().encode(path).length
    if (out.keepBytes + overhead + entryOverhead + e.file.size > byteCap) {
      out.skipped.push({ path: raw, reason: 'too_large' })
      continue
    }
    seen.add(key)
    out.keepBytes += e.file.size
    if (isImage) imageCount++
    overhead += entryOverhead
    out.keep.push({ path, file: e.file as File })
  }
  if (!out.keep.length) out.refusal = 'nothing_to_read'
  return out
}

/** `<input webkitdirectory>` result: paths relative to the picked folder (its own name stripped) and that name. */
export function entriesFromFileList(files: ArrayLike<File>): { folderName: string; entries: BundleEntry[] } {
  const list = Array.from(files)
  let folderName = ''
  const entries: BundleEntry[] = []
  for (const file of list) {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || ''
    const parts = rel.split('/').filter(Boolean)
    if (parts.length > 1) {
      folderName ||= parts[0]!
      entries.push({ path: parts.slice(1).join('/'), file })
    } else {
      entries.push({ path: file.name, file })
    }
  }
  return { folderName, entries }
}

// The slice of the File System Access entry API the walker uses (webkitGetAsEntry and friends)
interface FsEntry {
  isFile: boolean
  isDirectory: boolean
  name: string
  file?: (ok: (f: File) => void, err?: (e: unknown) => void) => void
  createReader?: () => { readEntries: (ok: (b: FsEntry[]) => void, err?: (e: unknown) => void) => void }
}

const readFile = (e: FsEntry) => new Promise<File | null>((ok) => (e.file ? e.file(ok, () => ok(null)) : ok(null)))

// readEntries returns at most ~100 per call: it has to be called until it hands back an empty batch. The batches are
// handed out one at a time (never collected into one array), so the walker can stop reading as soon as its budget is spent.
async function* batches(e: FsEntry): AsyncGenerator<FsEntry[]> {
  const reader = e.createReader?.()
  if (!reader) return
  for (;;) {
    const batch = await new Promise<FsEntry[]>((ok) => reader.readEntries(ok, () => ok([])))
    if (!batch.length) return
    yield batch
  }
}

/** A dropped directory (`DataTransferItem.webkitGetAsEntry()`), walked to depth 16 and at most MAX_WALK entries. */
export async function collectFromDrop(root: FsEntry): Promise<{ folderName: string; entries: BundleEntry[]; truncated: boolean }> {
  const entries: BundleEntry[] = []
  let walked = 0
  let truncated = false
  let capped = false // the entry budget is spent: no more batches are read anywhere
  const walk = async (dir: FsEntry, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_WALK_DEPTH) {
      truncated = true
      return
    }
    for await (const batch of batches(dir)) {
      for (const child of batch) {
        if (++walked > MAX_WALK) {
          capped = true
          truncated = true
          return
        }
        const path = prefix ? `${prefix}/${child.name}` : child.name
        if (child.isDirectory) await walk(child, path, depth + 1)
        else if (child.isFile) {
          const file = await readFile(child)
          if (file) entries.push({ path, file })
        }
        if (capped) return
      }
    }
  }
  await walk(root, '', 1)
  return { folderName: root.name, entries, truncated }
}

// Which files are archives and where they came from. A WeakMap, not a property: a File stays a plain File everywhere else.
const ORIGIN = new WeakMap<object, BundleOrigin>()
export const markBundle = (file: File, origin: BundleOrigin): void => void ORIGIN.set(file, origin)
export const bundleOriginOf = (file: File): BundleOrigin | null => ORIGIN.get(file) ?? null

/** What the browser already knows of a packed folder: shown on the chip at once, before the server's own manifest replaces it. */
export interface BundleMeta {
  read: number
  skipped: number
  skippedList: { path: string; reason: string }[]
}
const META = new WeakMap<object, BundleMeta>()
export const setBundleMeta = (file: File, meta: BundleMeta): void => void META.set(file, meta)

/** The `attachments` JSON of the local user row: a name per file, an object (the stored shape) for a packed folder. */
export function attachmentManifest(files: File[]): (string | { name: string; kind: BundleOrigin; read: number; skipped: number; skippedList: BundleMeta['skippedList'] })[] {
  return files.map((f) => {
    const meta = META.get(f)
    const kind = bundleOriginOf(f)
    return meta && kind ? { name: f.name, kind, read: meta.read, skipped: meta.skipped, skippedList: meta.skippedList.slice(0, 50) } : f.name
  })
}

/** The packed ZIP is over the cap the server publishes: it is never returned, so it is never attached. */
export class BundleTooLargeError extends Error {
  readonly code = 'zip_too_large'
  readonly size: number
  readonly limit: number
  constructor(size: number, limit: number) {
    super('zip_too_large')
    this.size = size
    this.limit = limit
  }
}

/**
 * The kept files as one ZIP (DEFLATE level 1) named `<folder>.zip`, holding only the relative paths. Reads just these files.
 * `maxBytes` caps the GENERATED size (what the server counts): over it, nothing is returned (BundleTooLargeError, code `zip_too_large`).
 */
export async function packFolder(keep: BundleEntry[], folderName: string, maxBytes?: number): Promise<File> {
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  for (const e of keep) zip.file(e.path, await e.file.arrayBuffer(), { createFolders: false })
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 1 } })
  if (maxBytes !== undefined && bytes.byteLength > maxBytes) throw new BundleTooLargeError(bytes.byteLength, maxBytes)
  const stem = folderName.replace(/[/\\]/g, ' ').replace(UNSAFE_NAME_CHARS, '').trim() || 'folder'
  const out = new File([bytes as BlobPart], `${stem}.zip`, { type: 'application/zip' })
  markBundle(out, 'folder')
  return out
}

const REFUSALS = new Set([
  'zip_invalid', 'zip_encrypted', 'zip_unsafe_path', 'zip_too_many_entries', 'zip_bomb', 'zip_unsupported', 'zip_too_large',
  'zip_timeout', 'zip_empty', 'zip_unavailable', 'zip_busy', 'zip_rate_limited', 'zip_aborted',
])

export const isRefusalCode = (text: string): boolean => REFUSALS.has(text)

/** The SSE refusal codes carry copy in pt/en/es (`attach.err.<code>`); any other error text stays as the server wrote it. */
export const refusalText = (t: (key: string) => string, code: string): string => (REFUSALS.has(code) ? t(`attach.err.${code}`) : code)

/** Human size for the confirm line. */
export function formatBytes(n: number, locale?: string): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toLocaleString(locale, { maximumFractionDigits: 0 })} KB`
  return `${(n / 1024 / 1024).toLocaleString(locale, { maximumFractionDigits: 1 })} MB`
}

/** The label for a skipped file: the reason, with an image told apart from any other unsupported type (D16). */
export function skipLabel(t: TFn, path: string, reason: string): string {
  const r = reason === 'unsupported_type' && IMAGE_EXT.has(extOf(path)) ? 'image' : reason
  return t(`attach.skip.${r}`)
}

/** What the UI needs to offer archives: the accepted extensions and the policy to prefilter with. */
export interface ArchiveSupport {
  extensions: string[]
  policy: ArchivePolicy
}

/** `archive_extensions` + `archive_policy` of GET /api/models; null (hide everything) unless both are there and well formed. */
export function archiveSupport(extensions: unknown, policy: unknown): ArchiveSupport | null {
  const exts = strings(extensions)
  const parsed = parseArchivePolicy(policy)
  return exts && exts.length && parsed ? { extensions: exts.map((e) => e.toLowerCase()), policy: parsed } : null
}
