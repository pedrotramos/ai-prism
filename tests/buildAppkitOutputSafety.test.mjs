import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildServer, resolveOutdir } from '../scripts/build-appkit.mjs'

test('buildServer refuses output directories outside this repository server-dist', async () => {
  const outdir = mkdtempSync(path.join(os.tmpdir(), 'ai-prism-rs6-r2-unsafe-outdir-'))
  const sentinel = path.join(outdir, 'keep-me.txt')

  try {
    writeFileSync(sentinel, 'must remain untouched')
    let rejected = false
    try {
      await buildServer({ outdir })
    } catch {
      rejected = true
    }
    assert.equal(rejected, true, `external output directory was accepted; sentinel remains: ${existsSync(sentinel)}`)
    assert.equal(existsSync(sentinel), true)
  } finally {
    rmSync(outdir, { recursive: true })
  }
})

test('buildServer refuses output paths that are symlinks outside this repository server-dist', async () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'ai-prism-rs6-r2-symlink-outdir-'))
  const target = path.join(temporaryRoot, 'target')
  const outdir = path.join(temporaryRoot, 'server-dist-link')
  mkdirSync(target)
  writeFileSync(path.join(target, 'keep-me.txt'), 'must remain untouched')
  symlinkSync(target, outdir, 'dir')

  try {
    let rejected = false
    try {
      await buildServer({ outdir })
    } catch {
      rejected = true
    }
    const sentinel = path.join(target, 'keep-me.txt')
    assert.equal(rejected, true, `external symlink output was accepted; sentinel remains: ${existsSync(sentinel)}`)
    assert.equal(existsSync(sentinel), true)
  } finally {
    rmSync(temporaryRoot, { recursive: true })
  }
})

// resolveOutdir is the pure check buildServer runs before it deletes anything: the dangerous paths go to it, never to the build itself.
test('resolveOutdir refuses the repo root, its parent, $HOME and the filesystem root', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  for (const outdir of [root, path.dirname(root), os.homedir(), path.parse(root).root]) {
    assert.throws(() => resolveOutdir(outdir), /refusing/, outdir)
  }
})

test('resolveOutdir accepts the repo server-dist and a new folder, and refuses a non-empty foreign one', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  assert.equal(resolveOutdir(path.join(root, 'server-dist')).inRepoDist, true)
  const base = mkdtempSync(path.join(os.tmpdir(), 'ai-prism-rs6-r2-ok-'))
  try {
    assert.equal(resolveOutdir(path.join(base, 'new')).inRepoDist, false)
    writeFileSync(path.join(base, 'foreign.txt'), 'x')
    assert.throws(() => resolveOutdir(base), /refusing/)
  } finally {
    rmSync(base, { recursive: true })
  }
})
