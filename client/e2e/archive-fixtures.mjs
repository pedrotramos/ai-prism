// What GET /api/models publishes when ZIP and folder attachments are on (B31-2: archive_extensions + archive_policy).
// A copy of server/domains/chat/archive/uploads.ts archivePolicy() for the e2e harness (the client unit test compares the real one).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export const ARCHIVE_POLICY = {
  member_extensions: ['pdf', 'docx', 'pptx', 'xlsx', 'xls', 'txt', 'md', 'csv', 'tsv', 'json', 'log', 'xml', 'html', 'svg', 'yaml', 'yml', 'py', 'ipynb', 'sql', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'java', 'scala', 'kt', 'go', 'rs', 'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php', 'sh', 'r', 'swift', 'toml', 'ini', 'cfg'],
  nested_archive_extensions: ['zip', 'jar', 'war', 'apk', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst'],
  ignored_dirs: ['node_modules', '.git', '__pycache__', '.venv', 'venv', 'dist', 'build', 'target'],
  hidden_names: ['__macosx', 'thumbs.db', 'desktop.ini'],
  secret_like: { extensions: ['pem', 'key', 'p12', 'pfx', 'jks', 'kdbx'], prefixes: ['id_rsa', '.env.'], names: ['.env', '.npmrc', '.netrc'], patterns: ['credentials*.json'] },
  image_extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'],
  max_images: 10,
  max_image_bytes: 5 * 1024 * 1024,
  max_files: 50,
  max_entries: 1000,
  max_bytes: 50 * 1024 * 1024,
  max_path_chars: 512,
  max_depth: 16,
}

/** A real folder on disk (the picker needs one): `files` is { 'a/b.md': 'text' }. Returns { dir, cleanup }; dir ends in `name`. */
export function makeFolder(name, files) {
  const root = mkdtempSync(join(tmpdir(), 'prism-b31-'))
  const dir = join(root, name)
  for (const [rel, text] of Object.entries(files)) {
    const p = join(dir, rel)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, text)
  }
  return { dir, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** The folder most tests use: 3 readable files (21 bytes) and 5 that are skipped, each for a different reason. */
export const MIXED = {
  'a.md': 'hello\n',
  'src/b.ts': 'export {}\n',
  'docs/readme.txt': 'docs\n',
  'logo.png': 'not really a png',
  '.env': 'KEY=value\n',
  'node_modules/x.js': 'x\n',
  '.git/config': '[core]\n',
  'data.bin': 'bin',
}
