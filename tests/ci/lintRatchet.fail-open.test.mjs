import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

void test('ratchet fails closed when a scanner exits non-zero with unexpected valid JSON', () => {
  assert.ok(existsSync(path.join(root, 'scripts/lint-ratchet.mjs')), 'the RS-4 ratchet must exist')
  const bin = mkdtempSync(path.join(tmpdir(), 'lint-ratchet-invalid-cli-'))
  try {
    const fakeNpx = path.join(bin, 'npx')
    writeFileSync(fakeNpx, '#!/bin/sh\nprintf \'{"error":"scanner failed"}\\n\'\nexit 1\n')
    chmodSync(fakeNpx, 0o755)
    const result = spawnSync(process.execPath, ['scripts/lint-ratchet.mjs'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: [bin, process.env.PATH].filter(Boolean).join(path.delimiter) },
    })
    assert.notEqual(result.status, 0, `expected scanner failure, got status ${result.status}:\n${result.stdout}\n${result.stderr}`)
  } finally {
    rmSync(bin, { recursive: true, force: true })
  }
})
