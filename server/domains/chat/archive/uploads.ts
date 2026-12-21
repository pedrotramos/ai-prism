// Whether archive attachments are on, and the member policy the client prefilter mirrors (design B.4 "Client", B.8).
// ARCHIVE_UPLOADS=off turns the whole feature off: the server answers a .zip with 400 unsupported_file and
// /api/models stops inviting one. It also stays off when the worker entry is missing (fail closed).
import { ARCHIVE_LIMITS } from './limits.ts'
import { ARCHIVE_EXTENSIONS, HIDDEN_NAME_LIST, IMAGE_EXTENSIONS, IGNORED_DIRS, MEMBER_EXTENSIONS, SECRET_EXTENSION_LIST } from './memberPolicy.ts'
import { archiveWorkerAvailable } from './pool.ts'

export function archiveUploadsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (/^(off|0|false)$/i.test(String(env.ARCHIVE_UPLOADS ?? '').trim())) return false
  return archiveWorkerAvailable()
}

export const isZipName = (name: unknown): boolean => typeof name === 'string' && /\.zip$/i.test(name)

/** The policy as data for `/api/models`: the same allow-list, hidden, ignored-dir and secret-like rules the server applies. */
export function archivePolicy() {
  return {
    member_extensions: [...MEMBER_EXTENSIONS],
    nested_archive_extensions: [...ARCHIVE_EXTENSIONS],
    image_extensions: [...IMAGE_EXTENSIONS],
    max_images: ARCHIVE_LIMITS.maxImages,
    max_image_bytes: ARCHIVE_LIMITS.maxImageBytes,
    ignored_dirs: [...IGNORED_DIRS],
    hidden_names: [...HIDDEN_NAME_LIST],
    secret_like: {
      extensions: [...SECRET_EXTENSION_LIST],
      prefixes: ['id_rsa', '.env.'],
      names: ['.env', '.npmrc', '.netrc'],
      patterns: ['credentials*.json'],
    },
    max_files: ARCHIVE_LIMITS.maxMembersRead,
    max_entries: ARCHIVE_LIMITS.maxEntries,
    max_bytes: ARCHIVE_LIMITS.maxCompressedBytes,
    max_path_chars: ARCHIVE_LIMITS.maxPathChars,
    max_depth: ARCHIVE_LIMITS.maxDepth,
  }
}
