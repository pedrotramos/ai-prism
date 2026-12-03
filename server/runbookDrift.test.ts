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

// What the three runbooks must agree on, without a list that has to be edited each time a migration lands:
//   - the migrations the section names (by their file name) are the same in every language, newest first, and every one above 19
//     exists in server/migrations (so a rename or a removal is caught); the section says `--to 19` reverts every migration above 19,
//     and names today's as an example, so a newer migration needs no doc edit;
//   - the read-only precondition query is the same in every language and is the condition the 0020 `down` refuses on;
//   - the order is: check, dedupe, down, recovery `up`: the dedupe comes BEFORE the rollback, because the runner reverts the newer
//     migrations before it reaches 0020, so a refusal there would leave them reverted (SH1 QA r4).
function section(file: string): string {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8')
  const i = text.indexOf('**`0020_sharing_hardening`')
  return text.slice(i, text.indexOf('\n### ', i))
}
/** The migration file names the section mentions after its title, in order of first appearance. */
function namedMigrations(file: string): string[] {
  const body = section(file)
  const afterTitle = body.slice(body.indexOf('\n'))
  return [...new Set([...afterTitle.matchAll(/`(\d{4}_[a-z0-9_]+)`/g)].map((m) => m[1]!))]
}
const version = (name: string) => Number(name.slice(0, 4))
const existing = () => new Set(fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.up.sql')).map((f) => f.slice(0, -7)))

test('the 0020 runbook names the same migrations in every language, each above 19 exists, and 0020 is among them', () => {
  const [en, ...others] = PAGES.map(namedMigrations)
  assert.ok(en!.includes('0020_sharing_hardening'))
  assert.ok(en!.some((n) => version(n) > 20), 'it names the later migrations --to 19 also reverts (today 0021, 0024)')
  const above = en!.filter((n) => version(n) > 19)
  assert.deepEqual(above, [...above].sort((a, b) => version(b) - version(a)), 'newest first, the order the runner reverts them')
  for (const n of above) assert.ok(existing().has(n), `${n} exists in server/migrations`)
  for (const [i, names] of others.entries()) assert.deepEqual(names, en, PAGES[i + 1])
})

test('the 0020 runbook states the --to 19 target in the revert sentence and has the same read-only precondition query in every language', () => {
  const down = fs.readFileSync(path.join(ROOT, 'server/migrations/0020_sharing_hardening.down.sql'), 'utf8')
  assert.match(down, /GROUP BY session_id, space_id HAVING count\(\*\) > 1/, 'the condition the down refuses on')
  const queryOf = (file: string) => /```sql\n([\s\S]*?)```/.exec(section(file))?.[1]?.replace(/^ {3}/gm, '')
  const en = queryOf(PAGES[0]!)
  assert.ok(en && /FROM ai_prism\.chat_genie_conversations/.test(en) && /GROUP BY session_id, space_id/.test(en) && /HAVING count\(\*\) > 1/.test(en))
  assert.ok(!/\b(UPDATE|DELETE|INSERT|ALTER|DROP|TRUNCATE)\b/i.test(en), 'read-only')
  for (const page of PAGES) {
    assert.equal(queryOf(page), en, page)
    assert.ok(section(page).includes('`--to 19`') || section(page).includes('--to 19 --yes'), `${page}: names the target`)
  }
})

test('the 0020 runbook order is check, dedupe, down, then the recovery up, in every language', () => {
  for (const page of PAGES) {
    const body = section(page)
    const at = (needle: string) => body.indexOf(needle)
    const query = at('```sql')
    const dedupe = at('node scripts/migrate.mjs dedupe-genie-conversations')
    const down = at('node scripts/migrate.mjs down --to 19 --yes')
    const up = at('node scripts/migrate.mjs up')
    assert.ok(query >= 0 && dedupe > query && down > dedupe && up > down, `${page}: check < dedupe < down < up`)
    assert.deepEqual(runbookCommands(page), [
      'node scripts/migrate.mjs dedupe-genie-conversations',
      'node scripts/migrate.mjs down --to 19 --yes',
      'node scripts/migrate.mjs up',
    ], page)
  }
})
