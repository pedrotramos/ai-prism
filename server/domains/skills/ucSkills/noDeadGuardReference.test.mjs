import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')

test('UC Skills source-removal UI documentation does not describe the removed refusal guard', () => {
  const component = fs.readFileSync(path.join(ROOT, 'client/src/components/UcSkillsAdminCard.tsx'), 'utf8')
  assert.doesNotMatch(component, /removing a source with pins is refused/i)
})
