// B31-4: the client side of archive attachments. The server stays the authority; this is the UX prefilter that mirrors the
// policy `/api/models` publishes (archive_policy), the folder walkers and the packer.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import JSZip from 'jszip'
import {
  bundleOriginOf,
  collectFromDrop,
  entriesFromFileList,
  MAX_WALK,
  markBundle,
  packFolder,
  parseArchivePolicy,
  prefilter,
  archiveSupport,
  attachmentManifest,
  isRefusalCode,
  refusalText,
  setBundleMeta,
  UNSAFE_NAME_CHARS,
} from './folderBundle.ts'
import { archivePolicy } from '../../../server/domains/chat/archive/uploads.ts'
import { UNSAFE_NAME_CHARS as SERVER_UNSAFE, classifyPath } from '../../../server/domains/chat/archive/memberPolicy.ts'

const policy = parseArchivePolicy(archivePolicy())!
const fake = (path: string, size = 10) => ({ path, file: { size, name: path.split('/').pop()! } as unknown as File })
const reasons = (r: ReturnType<typeof prefilter>) => Object.fromEntries(r.skipped.map((s) => [s.path, s.reason]))

test('parseArchivePolicy reads the /api/models shape and is null when the server did not publish one', () => {
  assert.ok(policy)
  assert.equal(policy.maxFiles, 50)
  assert.ok(policy.memberExtensions.includes('md'))
  assert.equal(parseArchivePolicy(undefined), null)
  assert.equal(parseArchivePolicy({ member_extensions: 'md' }), null)
  assert.equal(parseArchivePolicy(null), null)
})

test('prefilter: a mixed folder keeps the readable files and names every skip with its reason', () => {
  const r = prefilter(
    [
      'a.md', 'src/b.ts', '.env', '.git/config', 'node_modules/x/y.js', 'logo.png', 'data.bin', 'docs/.hidden.md',
      'id_rsa', 'inner.zip', 'cert.pem', 'credentials-prod.json', '__MACOSX/a.md', 'sheet.xlsx',
    ].map((p) => fake(p)),
    policy
  )
  assert.deepEqual(r.keep.map((e) => e.path).sort(), ['a.md', 'logo.png', 'sheet.xlsx', 'src/b.ts'])
  assert.deepEqual(reasons(r), {
    '.env': 'secret_like',
    '.git/config': 'hidden',
    'node_modules/x/y.js': 'ignored_dir',
    'data.bin': 'unsupported_type',
    'docs/.hidden.md': 'hidden',
    id_rsa: 'secret_like',
    'inner.zip': 'nested_archive',
    'cert.pem': 'secret_like',
    'credentials-prod.json': 'secret_like',
    '__MACOSX/a.md': 'hidden',
  })
  assert.equal(r.refusal, null)
  assert.equal(r.keepBytes, 40)
})

test('prefilter agrees with the server classifyPath on a corpus (drift guard)', () => {
  const corpus = ['a.md', '.env', '.env.local', 'x/.git/HEAD', 'build/out.js', 'a/b/c.PDF', 'k.KEY', 'Thumbs.db', 'x.tar', 'x.exe', 'credentials.json', 'id_rsa.pub', 'src/App.tsx', '.npmrc']
  const r = prefilter(corpus.map((p) => fake(p)), policy)
  const kept = new Set(r.keep.map((e) => e.path))
  for (const p of corpus) {
    const server = classifyPath(p, { maxPathChars: policy.maxPathChars, maxDepth: policy.maxDepth })
    const client = reasons(r)[p]
    if (server === null) assert.ok(kept.has(p), `${p} kept like the server`)
    else if (server === 'unsupported_type') assert.ok(client === 'unsupported_type' || client === 'image', `${p}: ${client}`)
    else assert.equal(client, server, p)
  }
})

test('the unsafe-name rule is the server one (same source)', () => {
  assert.equal(UNSAFE_NAME_CHARS.source, SERVER_UNSAFE.source)
  const bidi = `bad${String.fromCharCode(0x202e)}name.md`
  const zw = `zero${String.fromCharCode(0x200b)}width.md`
  const nul = `nul${String.fromCharCode(0)}.md`
  const r = prefilter([fake('ok.md'), fake(bidi), fake(zw), fake(nul)], policy)
  assert.deepEqual(r.keep.map((e) => e.path), ['ok.md'])
  assert.deepEqual(reasons(r), { [bidi]: 'unsafe_name', [zw]: 'unsafe_name', [nul]: 'unsafe_name' })
})

test('prefilter caps at max files: the rest is listed as over_count, in path order', () => {
  const list = Array.from({ length: 60 }, (_, i) => fake(`f${String(i).padStart(2, '0')}.md`))
  const r = prefilter(list, policy)
  assert.equal(r.keep.length, 50)
  assert.equal(r.skipped.length, 10)
  assert.ok(r.skipped.every((s) => s.reason === 'over_count'))
  assert.equal(r.skipped[0]!.path, 'f50.md')
  // a project with few free slots lowers the cap
  assert.equal(prefilter(list, policy, { maxFiles: 3 }).keep.length, 3)
})

test('prefilter caps the raw size: a file that no longer fits is skipped too_large, not read', () => {
  const MB = 1024 * 1024
  const r = prefilter([fake('a.md', 30 * MB), fake('b.md', 30 * MB), fake('c.md', 1 * MB)], policy)
  assert.deepEqual(r.keep.map((e) => e.path), ['a.md', 'c.md'])
  assert.deepEqual(reasons(r), { 'b.md': 'too_large' })
  assert.equal(r.keepBytes, 31 * MB)
})

test('prefilter: case-only duplicates keep the first; nothing readable refuses with a reason; a huge walk refuses', () => {
  assert.deepEqual(reasons(prefilter([fake('A.md'), fake('a.md')], policy)), { 'a.md': 'duplicate' })
  const none = prefilter([fake('logo.bmp'), fake('.env')], policy)
  assert.equal(none.refusal, 'nothing_to_read')
  assert.equal(none.keep.length, 0)
  const many = prefilter(Array.from({ length: 2001 }, (_, i) => fake(`d/${i}.md`)), policy)
  assert.equal(many.refusal, 'too_many_entries')
  assert.equal(many.keep.length, 0)
})

test('prefilter: a path that is too long or too deep is bad_path', () => {
  const deep = Array.from({ length: policy.maxDepth + 1 }, () => 'd').join('/') + '/x.md'
  const long = 'a'.repeat(policy.maxPathChars + 1) + '.md'
  assert.deepEqual(reasons(prefilter([fake(deep), fake(long), fake('ok.md')], policy)), { [deep]: 'bad_path', [long]: 'bad_path' })
})

test('entriesFromFileList: webkitRelativePath without the root, and the root as the folder name', () => {
  const mk = (rel: string) => ({ name: rel.split('/').pop()!, webkitRelativePath: rel, size: 1 }) as unknown as File
  const r = entriesFromFileList([mk('proj/a.md'), mk('proj/src/b.ts')])
  assert.equal(r.folderName, 'proj')
  assert.deepEqual(r.entries.map((e) => e.path), ['a.md', 'src/b.ts'])
  assert.deepEqual(entriesFromFileList([]), { folderName: '', entries: [] })
})

// a FileSystemDirectoryEntry fake whose reader hands out `pages` batches, then []
function dir(name: string, children: unknown[], pages = [children]): unknown {
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader() {
      let i = 0
      return { readEntries: (ok: (b: unknown[]) => void) => ok(pages[i++] ?? []) }
    },
  }
}
const file = (name: string, size = 3): unknown => ({ isFile: true, isDirectory: false, name, file: (ok: (f: unknown) => void) => ok({ name, size }) })

test('collectFromDrop calls readEntries until it returns empty (100 + 100 + 0) and walks nested folders', async () => {
  const first = Array.from({ length: 100 }, (_, i) => file(`a${i}.md`))
  const second = Array.from({ length: 100 }, (_, i) => file(`b${i}.md`))
  let reads = 0
  const root = dir('big', [], [first, second, []]) as { createReader: () => { readEntries: (ok: (b: unknown[]) => void) => void } }
  const counted = { ...root, createReader: () => { const r = root.createReader(); return { readEntries: (ok: (b: unknown[]) => void) => { reads++; r.readEntries(ok) } } } }
  const r = await collectFromDrop(counted as never)
  assert.equal(r.entries.length, 200)
  assert.equal(reads, 3)
  assert.equal(r.folderName, 'big')
  const nested = await collectFromDrop(dir('p', [file('x.md'), dir('sub', [file('y.md')])]) as never)
  assert.deepEqual(nested.entries.map((e) => e.path).sort(), ['sub/y.md', 'x.md'])
})

test('collectFromDrop stops at depth 16 and at the walk cap, and says so', async () => {
  let deep: unknown = dir('leaf', [file('z.md')])
  for (let i = 0; i < 20; i++) deep = dir(`d${i}`, [deep])
  const r = await collectFromDrop(deep as never)
  assert.equal(r.entries.length, 0)
  assert.equal(r.truncated, true)
  const wide = await collectFromDrop(dir('w', Array.from({ length: 2100 }, (_, i) => file(`${i}.md`))) as never)
  assert.equal(wide.truncated, true)
  assert.ok(wide.entries.length <= 2001)
})

test('packFolder: a zip named <folder>.zip holding exactly the relative paths, nothing else', async () => {
  const mk = (path: string, text: string) => ({ path, file: new File([text], path.split('/').pop()!) })
  const zipFile = await packFolder([mk('a.md', 'hello'), mk('src/b.ts', 'export {}')], 'my proj')
  assert.equal(zipFile.name, 'my proj.zip')
  assert.equal(bundleOriginOf(zipFile), 'folder')
  const zip = await JSZip.loadAsync(await zipFile.arrayBuffer())
  assert.deepEqual(Object.keys(zip.files).sort(), ['a.md', 'src/b.ts'])
  assert.equal(await zip.file('src/b.ts')!.async('string'), 'export {}')
})

test('prefilter and packFolder keep the generated ZIP within the server compressed-byte cap', async () => {
  // a ZIP has fixed structure (about 120 bytes for one tiny file): a 10-byte cap can never hold one, so nothing is attached
  const smallPolicy = { ...policy, maxBytes: 10 }
  const input = new File([new Uint8Array(10)], 'small.md')
  const selected = prefilter([{ path: 'small.md', file: input }], smallPolicy)
  assert.equal(selected.keep.length, 0, 'the structure of the ZIP is budgeted before packing')
  const forced = await packFolder([{ path: 'small.md', file: input }], 'small', smallPolicy.maxBytes).then(() => null, (e) => e)
  assert.equal(forced?.code, 'zip_too_large', 'the generated size is checked: an over-cap ZIP is never returned')
  assert.ok(forced.size > smallPolicy.maxBytes)
  // under the cap it is returned as before
  const ok = await packFolder([{ path: 'small.md', file: input }], 'small', 10_000)
  assert.ok(ok.size <= 10_000)
})

test('prefilter takes a lower byte cap (the project upload cap) and counts the ZIP structure against it', () => {
  const r = prefilter([fake('a.md', 900), fake('b.md', 900)], policy, { maxBytes: 1200 })
  assert.deepEqual(r.keep.map((e) => e.path), ['a.md'])
  assert.deepEqual(reasons(r), { 'b.md': 'too_large' })
  assert.equal(prefilter([fake('a.md', 1100)], policy, { maxBytes: 1200 }).keep.length, 0, '1100 + structure does not fit 1200')
})

test('collectFromDrop stops enumerating a wide directory at the walk cap', async () => {
  const pageSize = 100
  const total = 20_000
  const children = Array.from({ length: total }, (_, i) => file(`${i}.md`))
  let offset = 0
  let readCalls = 0
  const root = {
    isFile: false,
    isDirectory: true,
    name: 'wide',
    createReader: () => ({
      readEntries: (ok: (batch: unknown[]) => void) => {
        readCalls++
        const batch = children.slice(offset, offset + pageSize)
        offset += pageSize
        ok(batch)
      },
    }),
  }
  const result = await collectFromDrop(root as never)
  assert.equal(result.truncated, true)
  assert.ok(readCalls <= Math.ceil((MAX_WALK + 1) / pageSize), `enumerated ${readCalls * pageSize} entries`)
})

test('bundleOriginOf: unmarked files are not bundles; markBundle tags a picked .zip', () => {
  const f = new File(['x'], 'x.zip')
  assert.equal(bundleOriginOf(f), null)
  markBundle(f, 'zip')
  assert.equal(bundleOriginOf(f), 'zip')
})

test('refusalText: a zip_* code gets its own copy, anything else stays as the server wrote it', () => {
  const t = (k: string) => `T(${k})`
  assert.equal(refusalText(t, 'zip_bomb'), 'T(attach.err.zip_bomb)')
  assert.equal(refusalText(t, 'zip_empty'), 'T(attach.err.zip_empty)')
  assert.equal(refusalText(t, 'rate limit exceeded'), 'rate limit exceeded')
})

test('attachmentManifest: plain files stay names, a packed folder carries its counts for the local chip', () => {
  const plain = new File(['x'], 'a.pdf')
  const bundle = new File(['x'], 'proj.zip')
  markBundle(bundle, 'folder')
  setBundleMeta(bundle, { read: 2, skipped: 1, skippedList: [{ path: '.env', reason: 'secret_like' }] })
  assert.deepEqual(attachmentManifest([plain, bundle]), ['a.pdf', { name: 'proj.zip', kind: 'folder', read: 2, skipped: 1, skippedList: [{ path: '.env', reason: 'secret_like' }] }])
})

test('archiveSupport: on only when the server published both the extensions and a well formed policy', () => {
  const raw = archivePolicy()
  assert.deepEqual(archiveSupport(['zip'], raw)!.extensions, ['zip'])
  assert.equal(archiveSupport(undefined, undefined), null)
  assert.equal(archiveSupport(['zip'], undefined), null)
  assert.equal(archiveSupport([], raw), null)
  assert.equal(archiveSupport('zip', raw), null)
})

test('isRefusalCode: only the archive codes (SSE refusals and the 429/503 codes before the stream)', () => {
  for (const c of ['zip_invalid', 'zip_encrypted', 'zip_unsafe_path', 'zip_too_many_entries', 'zip_bomb', 'zip_unsupported', 'zip_too_large', 'zip_timeout', 'zip_empty', 'zip_unavailable', 'zip_busy', 'zip_rate_limited']) assert.equal(isRefusalCode(c), true, c)
  for (const c of ['unsupported_file', 'HTTP 500', 'zip_nope', '']) assert.equal(isRefusalCode(c), false, c)
})

test('prefilter keeps raster images at any depth within the image caps and names the rest', () => {
  const MB = 1024 * 1024
  const imgs = Array.from({ length: policy.maxImages + 2 }, (_, i) => fake(`assets/deep/i${String(i).padStart(2, '0')}.png`))
  const r = prefilter([fake('index.html'), fake('big.jpg', policy.maxImageBytes + 1), fake('a.bmp'), fake('v.svg'), ...imgs], policy)
  assert.equal(r.keep.filter((e) => e.path.endsWith('.png')).length, policy.maxImages)
  assert.ok(r.keep.some((e) => e.path === 'index.html') && r.keep.some((e) => e.path === 'v.svg'))
  assert.equal(reasons(r)['big.jpg'], 'image_too_large')
  assert.equal(reasons(r)['a.bmp'], 'image')
  assert.equal(reasons(r)[`assets/deep/i${String(policy.maxImages).padStart(2, '0')}.png`], 'image_over_count')
  assert.ok(MB > 0)
})

test('a server that publishes no image rules keeps images unread, as before', () => {
  const old = parseArchivePolicy({ ...archivePolicy(), image_extensions: undefined, max_images: undefined, max_image_bytes: undefined })!
  assert.equal(reasons(prefilter([fake('a.md'), fake('logo.png')], old))['logo.png'], 'image')
})
