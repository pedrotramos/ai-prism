// The member path and type rules (design B.4 "Path policy" and "Type"). Pure.
//
//   node --test server/domains/chat/archive/memberPolicy.test.ts
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { MEMBER_EXTENSIONS, classifyPath, looksBinary, magicMatches, normalizePath, extOf } from './memberPolicy.ts'

describe('normalizePath', () => {
  test('NFC, backslashes to slashes, no leading ./', () => {
    assert.equal(normalizePath('a\\b/./c.txt'), 'a/b/c.txt')
    assert.equal(normalizePath('cafe\u0301.txt'), 'caf\u00e9.txt')
  })
  test('rejects NUL / control characters', () => {
    assert.equal(normalizePath('a\u0000.txt'), null)
    assert.equal(normalizePath('a\u001f.txt'), null)
    assert.equal(normalizePath('a\u007f.txt'), null)
  })
  test('rejects C1 controls, line/paragraph separators and bidi controls', () => {
    for (const ch of ['\u0080', '\u0085', '\u009f', '\u2028', '\u2029', '\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\ufeff', '\u00ad', '\u202a', '\u202e', '\u2066', '\u2069']) assert.equal(normalizePath(`a${ch}.txt`), null, `U+${ch.codePointAt(0)!.toString(16)}`)
    assert.equal(normalizePath('a\u00a0b.txt'), 'a\u00a0b.txt')
  })
})

describe('classifyPath', () => {
  const lim = { maxPathChars: 512, maxDepth: 16 }
  test('keeps ordinary files', () => {
    for (const p of ['a.txt', 'dir/a.md', 'src/main.py', 'x/y/z.ipynb', 'Report.PDF', 'data.csv', 'q.xlsx']) assert.equal(classifyPath(p, lim), null, p)
  })
  test('hidden: any segment starting with a dot, __MACOSX, Thumbs.db, desktop.ini', () => {
    for (const p of ['.x.txt', 'a/.b/c.txt', '__MACOSX/a.txt', 'a/Thumbs.db', 'desktop.ini']) assert.equal(classifyPath(p, lim), 'hidden', p)
  })
  test('ignored dirs', () => {
    for (const d of ['node_modules', '.git', '__pycache__', '.venv', 'venv', 'dist', 'build', 'target']) {
      assert.ok(['ignored_dir', 'hidden'].includes(classifyPath(`a/${d}/x.js`, lim)!), d)
    }
    assert.equal(classifyPath('a/node_modules/x.js', lim), 'ignored_dir')
    assert.equal(classifyPath('a/dist/x.js', lim), 'ignored_dir')
  })
  test('secret-like names win over hidden', () => {
    for (const p of ['.env', '.env.local', 'a/id_rsa', 'a/id_rsa.pub', 'k.pem', 'k.key', 'k.p12', 'k.pfx', 'k.jks', 'k.kdbx', '.npmrc', '.netrc', 'credentials.json', 'credentials-x.json']) {
      assert.equal(classifyPath(p, lim), 'secret_like', p)
    }
  })
  test('nested archives', () => {
    for (const e of ['zip', 'jar', 'war', 'apk', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst']) assert.equal(classifyPath(`a.${e}`, lim), 'nested_archive', e)
  })
  test('unsupported types: images, audio, video, unknown, no extension', () => {
    for (const p of ['a.png', 'a.jpg', 'a.gif', 'a.webp', 'a.mp3', 'a.mp4', 'a.exe', 'a.docm', 'a.xlsm', 'README']) assert.equal(classifyPath(p, lim), 'unsupported_type', p)
  })
  test('bad_path: too long, too deep', () => {
    assert.equal(classifyPath('x'.repeat(600) + '.txt', lim), 'bad_path')
    assert.equal(classifyPath(Array(20).fill('d').join('/') + '/a.txt', lim), 'bad_path')
  })
})

describe('allow-list', () => {
  test('is exactly the designed set', () => {
    const want = 'pdf docx pptx xlsx xls txt md csv tsv json log xml html svg yaml yml py ipynb sql js mjs cjs ts tsx jsx java scala kt go rs c h cpp hpp cs rb php sh r swift toml ini cfg'.split(' ')
    assert.deepEqual([...MEMBER_EXTENSIONS].sort(), want.sort())
  })
  test('extOf', () => {
    assert.equal(extOf('a/b/c.TXT'), 'txt')
    assert.equal(extOf('Makefile'), '')
  })
})

describe('magic bytes and binary sniff', () => {
  test('pdf, ooxml, xls', () => {
    assert.equal(magicMatches('pdf', Buffer.from('%PDF-1.7')), true)
    assert.equal(magicMatches('pdf', Buffer.from('hello')), false)
    for (const e of ['docx', 'pptx', 'xlsx']) {
      assert.equal(magicMatches(e, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0])), true)
      assert.equal(magicMatches(e, Buffer.from('nope')), false)
    }
    assert.equal(magicMatches('xls', Buffer.from([0xd0, 0xcf, 0x11, 0xe0])), true)
    assert.equal(magicMatches('xls', Buffer.from('nope')), false)
    assert.equal(magicMatches('txt', Buffer.from('anything')), true)
  })
  test('looksBinary: NUL in the first 8 KiB only', () => {
    assert.equal(looksBinary(Buffer.from([0x61, 0, 0x62])), true)
    assert.equal(looksBinary(Buffer.from('plain text')), false)
    const late = Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0])])
    assert.equal(looksBinary(late), false)
  })
})
