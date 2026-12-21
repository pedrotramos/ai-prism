// One object for every archive cap (design B.4 "Limits"). Env-overridable so a real
// deployment can tune a cap without a release; a junk or non-positive value falls back
// to the default (a cap of 0 or NaN would silently disable the guard).
export const MiB = 1024 * 1024

export interface ArchiveLimits {
  /** Compressed bytes per archive (chat). Projects keep their own 25 MiB multer cap. */
  readonly maxCompressedBytes: number
  /** Central-directory records (directories included); more -> refuse. */
  readonly maxEntries: number
  /** Members read per archive (chat); projects pass min(50, free slots). */
  readonly maxMembersRead: number
  /** Inflated bytes per member: declared above -> skip `too_large`; real above mid-inflate -> refuse `zip_bomb`. */
  readonly maxEntryBytes: number
  /** Inflated bytes per archive, real bytes -> refuse `zip_bomb`. */
  readonly maxTotalBytes: number
  /** Per member, once it inflates past 1 MiB -> refuse `zip_bomb`. */
  readonly maxRatio: number
  /** STORED and DEFLATE only: bzip2/lzma/deflate64 inflate unbounded. */
  readonly methods: readonly number[]
  readonly maxPathChars: number
  readonly maxDepth: number
  /** Images read per archive (chat): the rest is named as not read. */
  readonly maxImages: number
  /** Bytes per image; a larger one is skipped `image_too_large`. */
  readonly maxImageBytes: number
  /** Bytes of all images sent to the model per archive; the rest is skipped `image_over_budget`. */
  readonly maxImageTotalBytes: number
  /** Chat: total extracted text characters per archive; the rest is named as not read. */
  readonly bundleTextChars: number
  readonly timeoutMs: number
  readonly workers: number
  readonly queue: number
  readonly workerOldGenMb: number
  readonly workerYoungGenMb: number
}

export interface OoxmlLimits {
  readonly maxEntries: number
  readonly maxEntryBytes: number
  readonly maxTotalBytes: number
  readonly maxRatio: number
  readonly methods: readonly number[]
}

type Env = Record<string, string | undefined>

function posInt(env: Env, key: string, dflt: number): number {
  const raw = env[key]
  if (raw === undefined || raw.trim() === '') return dflt
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt
}

export function archiveLimits(env: Env = process.env): ArchiveLimits {
  return {
    maxCompressedBytes: posInt(env, 'ARCHIVE_MAX_BYTES', 50 * MiB),
    maxEntries: posInt(env, 'ARCHIVE_MAX_ENTRIES', 1000),
    maxMembersRead: posInt(env, 'ARCHIVE_MAX_FILES', 50),
    maxEntryBytes: posInt(env, 'ARCHIVE_MAX_ENTRY_BYTES', 20 * MiB),
    maxTotalBytes: posInt(env, 'ARCHIVE_MAX_TOTAL_BYTES', 200 * MiB),
    maxRatio: posInt(env, 'ARCHIVE_MAX_RATIO', 100),
    methods: [0, 8],
    maxPathChars: 512,
    maxDepth: 16,
    maxImages: posInt(env, 'ARCHIVE_MAX_IMAGES', 10),
    maxImageBytes: posInt(env, 'ARCHIVE_MAX_IMAGE_BYTES', 5 * MiB),
    maxImageTotalBytes: posInt(env, 'ARCHIVE_MAX_IMAGE_TOTAL_BYTES', 20 * MiB),
    bundleTextChars: posInt(env, 'ARCHIVE_TEXT_CHARS', 200_000),
    timeoutMs: posInt(env, 'ARCHIVE_TIMEOUT_MS', 30_000),
    workers: posInt(env, 'ARCHIVE_WORKERS', 2),
    queue: posInt(env, 'ARCHIVE_QUEUE', 4),
    workerOldGenMb: posInt(env, 'ARCHIVE_WORKER_OLD_GEN_MB', 256),
    workerYoungGenMb: posInt(env, 'ARCHIVE_WORKER_YOUNG_GEN_MB', 32),
  }
}

export function ooxmlLimits(env: Env = process.env): OoxmlLimits {
  return {
    maxEntries: posInt(env, 'OOXML_MAX_ENTRIES', 5000),
    maxEntryBytes: posInt(env, 'OOXML_MAX_ENTRY_BYTES', 50 * MiB),
    maxTotalBytes: posInt(env, 'OOXML_MAX_TOTAL_BYTES', 150 * MiB),
    maxRatio: posInt(env, 'OOXML_MAX_RATIO', 200),
    methods: [0, 8],
  }
}

export const ARCHIVE_LIMITS: ArchiveLimits = archiveLimits()
export const OOXML_LIMITS: OoxmlLimits = ooxmlLimits()
