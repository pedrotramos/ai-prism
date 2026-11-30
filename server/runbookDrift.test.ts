// The 0020 rollback runbook says the same thing in every language: the same `migrate.mjs` commands, and a rollback target of 19, so
// 0019 survives (SH1 QA r2: all three once said 18, which also undoes 0019). Docs i18n compares headings and code blocks, not these
// inline commands, so this guards them.
//
//   node --test server/runbookDrift.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const PAGES = ['docs/operations.md', 'docs/pt-BR/operations.md', 'docs/es/operations.md']

/** The inline `node scripts/migrate.mjs ...` commands of the 0020 runbook section, in order. */
function runbookCommands(file: string): string[] {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8')
  const i = text.indexOf('**`0020_sharing_hardening`')
  assert.ok(i >= 0, `${file}: the 0020 runbook is there`)
  const section = text.slice(i, text.indexOf('\n### ', i))
  return [...section.matchAll(/`(node scripts\/migrate\.mjs [^`]+)`/g)].map((m) => m[1]!)
}

test('the 0020 rollback runbook has the same commands in en, pt-BR and es, and rolls back to 19', () => {
  const [en, ...others] = PAGES.map(runbookCommands)
  assert.ok(en!.some((c) => /^node scripts\/migrate\.mjs down --to 19 --yes$/.test(c)), 'the target is 19: 0019 survives')
  assert.ok(en!.includes('node scripts/migrate.mjs dedupe-genie-conversations'))
  assert.ok(!en!.some((c) => /--to 18\b/.test(c)))
  for (const [i, cmds] of others.entries()) assert.deepEqual(cmds, en, PAGES[i + 1])
})

test('the refusal of the rollback names the owner command, and the command exists in migrate.mjs', () => {
  const down = fs.readFileSync(path.join(ROOT, 'server/migrations/0020_sharing_hardening.down.sql'), 'utf8')
  assert.match(down, /node scripts\/migrate\.mjs dedupe-genie-conversations/)
  assert.match(fs.readFileSync(path.join(ROOT, 'scripts/migrate.mjs'), 'utf8'), /'dedupe-genie-conversations'/)
})
