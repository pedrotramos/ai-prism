// Tests for scripts/changelog-fragments.mjs: the CI gate (a PR must carry a
// changelog fragment or a docs/release/*-notes.md edit) and the release fold
// (fragments become docs/release/<version>-notes.md plus an index entry). Run with:
//   node --test tests/changelogFragments.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  parseFragment,
  validateFragment,
  gateDecision,
  foldRelease,
  addToIndex,
  latestInIndex,
} from '../scripts/changelog-fragments.mjs'

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'changelog-fragments.mjs')

const INDEX = `# Release notes

Intro.

- [1.4.0](1.4.0-notes.md) - 2026-11-03
- [1.3.0](1.3.0-notes.md) - 2026-10-19
`

const NOTES_140 = `## [1.4.0] - 2026-11-03

### Added

- Old feature.

[1.4.0]: https://github.com/o/r/compare/v1.3.0...v1.4.0
`

test('parseFragment groups bullets under their section heading', () => {
  const sections = parseFragment('### Added\n\n- One.\n- Two,\n  continued.\n\n### Fixed\n\n- Three.\n')
  assert.deepEqual(sections, [
    { name: 'Added', body: '- One.\n- Two,\n  continued.' },
    { name: 'Fixed', body: '- Three.' },
  ])
})

test('validateFragment rejects a fragment without any known section', () => {
  assert.match(validateFragment('just text, no heading\n').join(' '), /no "### <Section>" heading/)
  assert.match(validateFragment('### Misc\n\n- x\n').join(' '), /unknown section "Misc"/)
  assert.match(validateFragment('### Added\n\n').join(' '), /section "Added" is empty/)
  assert.deepEqual(validateFragment('### Security\n\n- ok\n'), [])
})

test('gateDecision passes on a valid fragment, on a CHANGELOG.md edit, and fails otherwise', () => {
  const read = (f) => ({ 'docs/release/upcoming_changes/W0-5.md': '### Added\n\n- x\n', 'docs/release/upcoming_changes/bad.md': 'nothing\n' })[f]
  assert.equal(gateDecision(['server/a.js', 'docs/release/upcoming_changes/W0-5.md'], read).ok, true)
  assert.equal(gateDecision(['CHANGELOG.md'], read).ok, true)
  assert.equal(gateDecision(['docs/release/1.4.1-notes.md'], read).ok, true)
  assert.equal(gateDecision(['docs/release/index.md'], read).ok, false)
  const none = gateDecision(['server/a.js'], read)
  assert.equal(none.ok, false)
  assert.match(none.errors.join(' '), /no changelog fragment/)
  // the README of the folder is documentation, not an entry
  assert.equal(gateDecision(['docs/release/upcoming_changes/README.md'], read).ok, false)
  const bad = gateDecision(['docs/release/upcoming_changes/bad.md'], read)
  assert.equal(bad.ok, false)
  assert.match(bad.errors.join(' '), /upcoming_changes\/bad\.md/)
})

test('foldRelease merges fragments into one dated notes section with the compare link', () => {
  const out = foldRelease([
    { file: 'docs/release/upcoming_changes/a.md', text: '### Added\n\n- From fragment A.\n' },
    { file: 'docs/release/upcoming_changes/b.md', text: '### Fixed\n\n- From fragment B.\n\n### Added\n\n- From fragment B too.\n' },
  ], { version: '1.5.0', date: '2026-11-20', repoUrl: 'https://github.com/o/r', prev: '1.4.0' })
  assert.equal(out, `## [1.5.0] - 2026-11-20

### Added

- From fragment A.
- From fragment B too.

### Fixed

- From fragment B.

[1.5.0]: https://github.com/o/r/compare/v1.4.0...v1.5.0
`)
})

test('foldRelease refuses an empty release and an invalid version', () => {
  assert.throws(() => foldRelease([], { version: '1.5.0', date: '2026-11-20' }), /nothing to release/)
  assert.throws(() => foldRelease([{ file: 'a.md', text: '### Added\n\n- x\n' }], { version: '1.5', date: '2026-11-20' }), /invalid version/)
})

test('addToIndex puts the new version on top and refuses a duplicate', () => {
  const out = addToIndex(INDEX, { version: '1.5.0', date: '2026-11-20' })
  assert.match(out, /Intro\.\n\n- \[1\.5\.0\]\(1\.5\.0-notes\.md\) - 2026-11-20\n- \[1\.4\.0\]/)
  assert.equal(latestInIndex(out), '1.5.0')
  assert.throws(() => addToIndex(INDEX, { version: '1.4.0', date: '2026-11-20' }), /already in/)
})

test('CLI release writes the notes file and the index entry and deletes the fragments, keeping the README', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cl-frag-'))
  const rel = path.join(dir, 'docs/release')
  mkdirSync(path.join(rel, 'upcoming_changes'), { recursive: true })
  writeFileSync(path.join(rel, 'index.md'), INDEX)
  writeFileSync(path.join(rel, '1.4.0-notes.md'), NOTES_140)
  writeFileSync(path.join(rel, 'upcoming_changes', 'README.md'), '# How to\n')
  writeFileSync(path.join(rel, 'upcoming_changes', 'W0-5.md'), '### Added\n\n- Harness.\n')
  execFileSync(process.execPath, [SCRIPT, 'release', '1.5.0', '--date', '2026-11-20', '--root', dir])
  const notes = readFileSync(path.join(rel, '1.5.0-notes.md'), 'utf8')
  assert.match(notes, /^## \[1\.5\.0\] - 2026-11-20\n\n### Added\n\n- Harness\./)
  assert.match(notes, /\[1\.5\.0\]: https:\/\/github\.com\/o\/r\/compare\/v1\.4\.0\.\.\.v1\.5\.0/)
  assert.match(readFileSync(path.join(rel, 'index.md'), 'utf8'), /- \[1\.5\.0\]\(1\.5\.0-notes\.md\) - 2026-11-20\n- \[1\.4\.0\]/)
  assert.equal(existsSync(path.join(rel, 'upcoming_changes', 'W0-5.md')), false)
  assert.deepEqual(readdirSync(path.join(rel, 'upcoming_changes')), ['README.md'])
})

test('CLI check exits 1 with a message when no fragment is present', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cl-gate-'))
  let code = 0
  let stderr = ''
  try {
    execFileSync(process.execPath, [SCRIPT, 'check', '--files', 'server/a.js', '--root', dir], { stdio: 'pipe' })
  } catch (e) {
    code = e.status
    stderr = String(e.stderr)
  }
  assert.equal(code, 1)
  assert.match(stderr, /no changelog fragment/)
})

test('foldRelease merges an alias into the heading the first fragment used', () => {
  const out = foldRelease([
    { file: 'a.md', text: '### Notas de deploy\n\n- Existing note.\n' },
    { file: 'b.md', text: '### Deploy notes\n\n- New note.\n' },
  ], { version: '1.5.0', date: '2026-11-20' })
  assert.match(out, /### Notas de deploy\n\n- Existing note\.\n- New note\.\n/)
  assert.equal(out.includes('### Deploy notes'), false)
})
