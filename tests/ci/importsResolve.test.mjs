// A static `import('../../server/x.js')` in the e2e harness must point at a file that exists.
// #420 moved server/index.js to index.ts and journey-stack.mjs kept the old specifier, so the
// schedules journey (E2E 3/4) died with ERR_MODULE_NOT_FOUND on every stacked branch.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const FILES = ['client/e2e/journey-stack.mjs', 'client/e2e/fixture-server.mjs']

void test('relative import() specifiers in the e2e stack files resolve to existing files', () => {
  for (const rel of FILES) {
    const src = readFileSync(path.join(root, rel), 'utf8')
    for (const m of src.matchAll(/import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const target = path.resolve(root, path.dirname(rel), m[1])
      assert.ok(existsSync(target), `${rel}: import('${m[1]}') -> ${path.relative(root, target)} does not exist`)
    }
  }
})
