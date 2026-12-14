// Runs the Python contract tests of the scheduling bridge and its activation helpers in isolated mode (python3 -I:
// neither this directory nor the user site reaches sys.path, so a planted module cannot be imported). Nothing here
// touches the network or the Databricks SDK. Skips, loudly, when python3 is missing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const havePython = spawnSync('python3', ['-I', '-c', 'pass']).status === 0

for (const file of ['test_bridge.py', 'test_activation.py']) {
  test(`python3 -I tests/python/${file}`, { skip: !havePython && 'python3 not installed' }, () => {
    const r = spawnSync('python3', ['-I', `tests/python/${file}`], { cwd: root, encoding: 'utf8', timeout: 60_000 })
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
  })
}
