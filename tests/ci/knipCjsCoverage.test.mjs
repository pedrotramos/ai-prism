import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

void test('Knip analyzes unreferenced CommonJS files in the server project', () => {
  const relativeProbe = `server/__qa_knip_probe_${process.pid}.cjs`
  const probe = path.join(root, relativeProbe)
  writeFileSync(probe, 'module.exports = true\n')
  try {
    const result = spawnSync('npx', ['--no-install', 'knip', '--reporter', 'json', '--no-exit-code'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120000,
    })
    assert.equal(result.error, undefined, result.error?.message)
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.ok(report.issues.some((issue) => issue.files?.some((file) => file.name === relativeProbe)), relativeProbe)
  } finally {
    rmSync(probe, { force: true })
  }
})
