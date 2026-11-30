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
const MIGRATIONS = path.join(ROOT, 'server/migrations')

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

test('the 0020 rollback docs disclose later migrations that --to 19 also reverts', () => {
  const laterMigrations = fs.readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith('.up.sql'))
    .map((name) => ({ version: Number(name.slice(0, 4)), migration: name.slice(0, -7) }))
    .filter(({ version }) => version > 20)
    .map(({ migration }) => migration)

  for (const page of PAGES) {
    const text = fs.readFileSync(path.join(ROOT, page), 'utf8')
    const start = text.indexOf('**`0020_sharing_hardening`')
    const end = text.indexOf('\n### ', start)
    const section = text.slice(start, end < 0 ? undefined : end)
    for (const migration of laterMigrations) {
      assert.ok(section.includes(migration), `${page}: --to 19 also reverts ${migration}`)
    }
  }
})

test('the 0020 rollback docs dedupe Genie rows before rolling back later migrations', () => {
  const hasLaterMigration = fs.readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith('.up.sql'))
    .some((name) => Number(name.slice(0, 4)) > 20)
  if (!hasLaterMigration) return

  for (const page of PAGES) {
    const commands = runbookCommands(page)
    const dedupe = commands.indexOf('node scripts/migrate.mjs dedupe-genie-conversations')
    const rollback = commands.findIndex((command) => command === 'node scripts/migrate.mjs down --to 19 --yes')
    assert.ok(dedupe >= 0 && rollback >= 0 && dedupe < rollback, `${page}: dedupe before down avoids a partial later-migration rollback`)
  }
})
