// Member path and type rules for archive extraction (design B.4 "Path policy" and
// "Type"). Pure: no I/O, so the client prefilter can mirror it.

export type PathSkip = 'hidden' | 'ignored_dir' | 'secret_like' | 'nested_archive' | 'unsupported_type' | 'bad_path'

const DOCUMENT_EXT = ['pdf', 'docx', 'pptx', 'xlsx', 'xls']
const TEXT_DATA_EXT = ['txt', 'md', 'csv', 'tsv', 'json', 'log', 'xml', 'html', 'svg', 'yaml', 'yml']
const CODE_EXT = ['py', 'ipynb', 'sql', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'java', 'scala', 'kt', 'go', 'rs', 'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php', 'sh', 'r', 'swift', 'toml', 'ini', 'cfg']
export const MEMBER_EXTENSIONS: readonly string[] = [...DOCUMENT_EXT, ...TEXT_DATA_EXT, ...CODE_EXT]
const MEMBER_SET = new Set(MEMBER_EXTENSIONS)
/** Raster images the model can see (vision input). SVG is text and stays a member. */
export const IMAGE_MIME: Readonly<Record<string, string>> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
export const IMAGE_EXTENSIONS: readonly string[] = Object.keys(IMAGE_MIME)
export const imageMimeOf = (path: string): string | null => IMAGE_MIME[extOf(path)] ?? null
export const ARCHIVE_EXTENSIONS: readonly string[] = ['zip', 'jar', 'war', 'apk', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst']
const ARCHIVE_SET = new Set(ARCHIVE_EXTENSIONS)
export const IGNORED_DIRS: readonly string[] = ['node_modules', '.git', '__pycache__', '.venv', 'venv', 'dist', 'build', 'target']
const IGNORED_SET = new Set(IGNORED_DIRS)
export const HIDDEN_NAME_LIST: readonly string[] = ['__macosx', 'thumbs.db', 'desktop.ini']
const HIDDEN_NAMES = new Set(HIDDEN_NAME_LIST)
export const SECRET_EXTENSION_LIST: readonly string[] = ['pem', 'key', 'p12', 'pfx', 'jks', 'kdbx']
const SECRET_EXT = new Set(SECRET_EXTENSION_LIST)

export function extOf(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1)
  const i = base.lastIndexOf('.')
  return i > 0 || (i === 0 && base.length > 1) ? base.slice(i + 1).toLowerCase() : ''
}

/**
 * Characters a member name may never carry (ADR-31.3: they refuse the whole archive): C0 controls and DEL, C1 controls
 * (U+0080-009F, NEL included), the line and paragraph separators U+2028/2029, and the bidi embedding/override/isolate controls
 * (U+202A-202E, U+2066-2069) that spoof a name in the UI, and the invisible format characters soft hyphen U+00AD,
 * U+200B-200F (zero-width space/joiners, LRM, RLM) and U+FEFF (BOM). A ZWJ emoji sequence is therefore refused too; a plain emoji is fine. Ordinary non-ASCII text (accents, CJK, emoji, NBSP) is fine.
 */
// biome-ignore lint: control characters are the point
export const UNSAFE_NAME_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/
const CONTROL = UNSAFE_NAME_CHARS

/** NFC, `\` -> `/`, no `./` segments, no empty segments. null when it holds a control character. */
export function normalizePath(name: string): string | null {
  if (CONTROL.test(name)) return null
  const parts = name.normalize('NFC').replace(/\\/g, '/').split('/').filter((s) => s !== '' && s !== '.')
  return parts.join('/')
}

function isSecretLike(base: string): boolean {
  const b = base.toLowerCase()
  if (b === '.env' || b.startsWith('.env.') || b === '.npmrc' || b === '.netrc') return true
  if (b.startsWith('id_rsa')) return true
  if (/^credentials.*\.json$/.test(b)) return true
  const e = b.includes('.') ? b.slice(b.lastIndexOf('.') + 1) : ''
  return SECRET_EXT.has(e)
}

/** Why a FILE entry is not read, from its normalized path alone; null = keep so far. */
export function classifyPath(path: string, lim: { maxPathChars: number; maxDepth: number }): PathSkip | null {
  const segs = path.split('/')
  if (path.length > lim.maxPathChars || segs.length > lim.maxDepth) return 'bad_path'
  const base = segs[segs.length - 1] ?? ''
  if (isSecretLike(base)) return 'secret_like'
  if (segs.some((s) => s.startsWith('.') || HIDDEN_NAMES.has(s.toLowerCase()))) return 'hidden'
  if (segs.slice(0, -1).some((s) => IGNORED_SET.has(s))) return 'ignored_dir'
  const e = extOf(path)
  if (ARCHIVE_SET.has(e)) return 'nested_archive'
  if (!MEMBER_SET.has(e)) return 'unsupported_type'
  return null
}

/** Magic-byte check after inflating (documents only; text types always match). */
export function magicMatches(ext: string, head: Buffer): boolean {
  if (ext === 'pdf') return head.subarray(0, 5).toString('latin1') === '%PDF-'
  if (ext === 'docx' || ext === 'pptx' || ext === 'xlsx') return head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04
  if (ext === 'xls') return head.length >= 4 && head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0
  if (ext === 'png') return head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  if (ext === 'jpg' || ext === 'jpeg') return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
  if (ext === 'gif') return head.subarray(0, 4).toString('latin1') === 'GIF8'
  if (ext === 'webp') return head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP'
  return true
}

export const DOCUMENT_EXTENSIONS: readonly string[] = DOCUMENT_EXT

/** A NUL byte in the first 8 KiB marks a binary file under a text extension. */
export function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}
