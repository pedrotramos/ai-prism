import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { BUILD_MARKER, buildServer } from '../scripts/build-appkit.mjs'

test('buildServer removes obsolete legacy boot artifacts from reused output directories', async () => {
  const outdir = mkdtempSync(path.join(os.tmpdir(), 'ai-prism-rs6-stale-'))
  const obsoleteArtifacts = ['index.cjs', 'legacy.cjs', 'legacy-vendor-old.cjs']

  try {
    // a reused output folder is one an earlier build created (it carries the marker); the build refuses other non-empty folders
    writeFileSync(path.join(outdir, BUILD_MARKER), 'earlier build')
    for (const file of obsoleteArtifacts) writeFileSync(path.join(outdir, file), 'obsolete artifact')

    await buildServer({ outdir })

    assert.deepEqual(obsoleteArtifacts.filter((file) => existsSync(path.join(outdir, file))), [])
  } finally {
    rmSync(outdir, { recursive: true })
  }
})
