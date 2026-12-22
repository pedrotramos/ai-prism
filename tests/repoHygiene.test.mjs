// R1 (build on setup): the repository carries no build output and no notebook
// installer. `client/dist` and `server-dist` are produced by `npm run bundle`
// (deploy.sh / deploy.ps1 always run it), so they are ignored by git, but the
// bundle sync must still ship them to the workspace (a gitignored path is skipped
// by `databricks bundle deploy` unless sync.include names it).
//
//   node --test tests/repoHygiene.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8')
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' })

test('no build output is tracked by git', () => {
  const tracked = git('ls-files', '--', 'client/dist', 'server-dist').split('\n').filter(Boolean)
  assert.deepEqual(tracked, [], `tracked build output: ${tracked.slice(0, 5).join(', ')}`)
})

test('.gitignore ignores the build output and the stray local files', () => {
  const lines = read('.gitignore').split('\n').map((l) => l.trim())
  for (const want of ['client/dist/', 'server-dist/', '*.bak', 'mock.out', 'pg-initdb.log', 'agents-t*.md', '.worktrees/']) {
    assert.ok(lines.includes(want), `.gitignore must list ${want}`)
  }
  assert.doesNotMatch(read('.gitignore'), /Keep client\/dist/)
  // the check-ignore answer, not just the text
  const ignored = git('check-ignore', '--no-index', 'client/dist/index.html', 'server-dist/appkit.mjs', 'x.env.bak').split('\n').filter(Boolean)
  assert.equal(ignored.length, 3, ignored.join(','))
})

test('databricks.yml syncs the (gitignored) build output to the workspace', () => {
  const yml = read('databricks.yml')
  const sync = yml.match(/^sync:\n((?:[ \t]+.*\n|\n)+)/m)
  assert.ok(sync, 'databricks.yml needs a top-level sync: block')
  assert.match(sync[1], /include:/)
  assert.match(sync[1], /client\/dist\/\*\*/)
  assert.match(sync[1], /server-dist\/\*\*/)
})

test('the notebook installer is retired, with no reference left', () => {
  assert.equal(existsSync(path.join(ROOT, 'Install AI Prism.py')), false)
  assert.equal(existsSync(path.join(ROOT, 'scripts/build-installer-notebook.py')), false)
  // git grep exits 1 when nothing matches: that is the passing case
  const grep = (...a) => { try { return git('grep', ...a) } catch (e) { if (e.status === 1) return ''; throw e } }
  const hits = grep('-lIE', 'Install AI Prism|Instalar AI Prism|build-installer-notebook|AI_PRISM_SKIP_BUILD|--skip-build|-SkipBuild|dist-drift-mode',
    '--', '.', ':!docs/release', ':!CHANGELOG.md', ':!tests/repoHygiene.test.mjs', ':!tests/deployWrappers.test.mjs').split('\n').filter(Boolean)
  assert.deepEqual(hits, [], `stale references: ${hits.join(', ')}`)
})

test('CI no longer has the dist drift job, but still builds on every PR', () => {
  const ci = read('.github/workflows/ci.yml')
  assert.doesNotMatch(ci, /dist-drift-mode|Dist drift|Artefatos versionados/)
  assert.match(ci, /run: npm run bundle/)
})

test('docs/setup.md exists in the three languages and the READMEs link it', () => {
  for (const f of ['docs/setup.md', 'docs/pt-BR/setup.md', 'docs/es/setup.md']) assert.ok(existsSync(path.join(ROOT, f)), f)
  assert.match(read('README.md'), /docs\/setup\.md/)
  assert.match(read('README.pt-BR.md'), /docs\/(pt-BR\/)?setup\.md/)
  assert.match(read('README.es.md'), /docs\/(es\/)?setup\.md/)
})
