#!/usr/bin/env node
// Changelog fragments: every PR adds `docs/release/upcoming_changes/<id>.md` instead of editing
// a notes file, so parallel PRs never conflict on the same lines. At release
// time `release` folds every fragment into `docs/release/<version>-notes.md` and
// lists it in `docs/release/index.md`. See docs/release/upcoming_changes/README.md.
//
//   node scripts/changelog-fragments.mjs check --base <sha> --head <sha>   # CI gate
//   node scripts/changelog-fragments.mjs check --files a.js,docs/release/upcoming_changes/x.md
//   node scripts/changelog-fragments.mjs release 1.5.0 [--date YYYY-MM-DD] [--dry-run]
//   node scripts/changelog-fragments.mjs list
//
// Exit codes: 0 ok · 1 gate failed / invalid fragment · 2 usage error.
import { readFileSync, writeFileSync, readdirSync, unlinkSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const FRAGMENT_DIR = 'docs/release/upcoming_changes'
// Keep a Changelog sections, in the order a release prints them, plus the two
// extra headings this repository already uses.
export const SECTIONS = ['Added', 'Changed', 'Deprecated', 'Removed', 'Fixed', 'Security', 'Performance', 'Deploy notes']
const SECTION_ALIASES = { 'Notas de deploy': 'Deploy notes' }

const canonicalSection = (name) => SECTION_ALIASES[name] || name

/** `### Section` blocks of a fragment (or of a changelog version body). */
export function parseFragment(text) {
  const sections = []
  let current = null
  for (const line of String(text).replace(/\r\n/g, '\n').split('\n')) {
    const h = /^###\s+(.+?)\s*$/.exec(line)
    if (h) {
      current = { name: h[1], lines: [] }
      sections.push(current)
    } else if (current) {
      current.lines.push(line)
    }
  }
  return sections.map((s) => ({ name: s.name, body: s.lines.join('\n').trim() }))
}

/** Problems with a fragment; an empty array means it is valid. */
export function validateFragment(text) {
  const sections = parseFragment(text)
  if (!sections.length) return ['no "### <Section>" heading (use one of: ' + SECTIONS.join(', ') + ')']
  const errors = []
  for (const s of sections) {
    if (!SECTIONS.includes(canonicalSection(s.name))) errors.push(`unknown section "${s.name}" (use one of: ${SECTIONS.join(', ')})`)
    else if (!s.body) errors.push(`section "${s.name}" is empty`)
  }
  return errors
}

const isDirectNotesEdit = (f) => f === 'CHANGELOG.md' || new RegExp(`^${RELEASE_DIR}/[^/]+-notes\\.md$`).test(f)
const isFragment = (f) => f.startsWith(`${FRAGMENT_DIR}/`) && f.endsWith('.md') && path.basename(f) !== 'README.md'

/**
 * CI gate. `changedFiles` are repo-relative paths added/modified by the PR;
 * `readFile(path)` returns a fragment's text. An edit of a
 * `docs/release/*-notes.md` (or the CHANGELOG.md pointer) still passes (release PRs and hotfixes).
 */
export function gateDecision(changedFiles, readFile) {
  const fragments = changedFiles.filter(isFragment)
  if (changedFiles.some(isDirectNotesEdit) && !fragments.length) return { ok: true, errors: [], fragments }
  if (!fragments.length) {
    return {
      ok: false,
      errors: [`no changelog fragment: add ${FRAGMENT_DIR}/<task-or-branch>.md (see ${FRAGMENT_DIR}/README.md), edit a ${RELEASE_DIR}/<version>-notes.md, or apply the "skip-changelog" label`],
      fragments,
    }
  }
  const errors = []
  for (const f of fragments) for (const e of validateFragment(readFile(f) ?? '')) errors.push(`${f}: ${e}`)
  return { ok: errors.length === 0, errors, fragments }
}

export const RELEASE_DIR = 'docs/release'
const VERSION_OK = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const notesFile = (version) => `${version}-notes.md`

/**
 * Returns the text of the new `docs/release/<version>-notes.md`: every fragment
 * merged per section into "## [<version>] - <date>". `repoUrl`/`prev` (both
 * optional) add the compare link the heading resolves to.
 */
export function foldRelease(fragments, { version, date, repoUrl, prev }) {
  if (!VERSION_OK.test(version || '')) throw new Error(`invalid version "${version}" (expected X.Y.Z)`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw new Error(`invalid date "${date}" (expected YYYY-MM-DD)`)
  const merged = new Map()
  const order = []
  // the printed heading is the first spelling seen, so an alias keeps the
  // spelling the earliest fragment used
  const label = new Map()
  const add = (name, body) => {
    const key = canonicalSection(name)
    if (!body) return
    if (!merged.has(key)) {
      merged.set(key, [])
      order.push(key)
      label.set(key, name)
    }
    merged.get(key).push(body)
  }
  for (const f of fragments) {
    const errors = validateFragment(f.text)
    if (errors.length) throw new Error(`${f.file}: ${errors.join('; ')}`)
    for (const s of parseFragment(f.text)) add(s.name, s.body)
  }
  if (!order.length) throw new Error(`nothing to release: no fragments in ${FRAGMENT_DIR}/`)

  const known = SECTIONS.filter((s) => merged.has(s))
  const unknown = order.filter((s) => !SECTIONS.includes(s))
  const sectionText = [...known, ...unknown].map((s) => `### ${label.get(s)}\n\n${merged.get(s).join('\n')}\n`).join('\n')
  let link = ''
  if (repoUrl) link = `\n${prev ? `[${version}]: ${repoUrl}/compare/v${prev}...v${version}` : `[${version}]: ${repoUrl}/releases/tag/v${version}`}\n`
  return `## [${version}] - ${date}\n\n${sectionText}${link}`
}

const INDEX_ITEM = /^- \[(\d[^\]]*)\]\(/m

/** The index with `- [version](version-notes.md) - date` added above the newest entry. */
export function addToIndex(index, { version, date }) {
  const text = String(index).replace(/\r\n/g, '\n')
  if (text.includes(`- [${version}](`)) throw new Error(`version ${version} is already in ${RELEASE_DIR}/index.md`)
  const line = `- [${version}](${notesFile(version)}) - ${date}\n`
  const m = INDEX_ITEM.exec(text)
  if (m) return text.slice(0, m.index) + line + text.slice(m.index)
  return `${text.replace(/\n*$/, '\n')}\n${line}`
}

/** Newest version listed in the index, or null. */
export function latestInIndex(index) {
  const m = INDEX_ITEM.exec(String(index))
  return m ? m[1] : null
}

// ---------------------------------------------------------------------------- CLI

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') out.dryRun = true
    else if (a === '--help' || a === '-h') out.help = true
    else if (['--base', '--head', '--files', '--date', '--root'].includes(a)) out[a.slice(2)] = argv[++i]
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`)
    else out._.push(a)
  }
  return out
}

function listFragments(root) {
  const dir = path.join(root, FRAGMENT_DIR)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md') && f !== 'README.md')
    .sort()
    .map((f) => ({ file: `${FRAGMENT_DIR}/${f}`, text: readFileSync(path.join(dir, f), 'utf8') }))
}

const USAGE = `Usage:
  changelog-fragments.mjs check (--base <sha> --head <sha> | --files a,b,c) [--root <dir>]
  changelog-fragments.mjs release <X.Y.Z> [--date YYYY-MM-DD] [--dry-run] [--root <dir>]
  changelog-fragments.mjs list [--root <dir>]
`

function main(argv) {
  let args
  try {
    args = parseArgs(argv)
  } catch (e) {
    process.stderr.write(`${e.message}\n\n${USAGE}`)
    return 2
  }
  const [cmd, arg] = args._
  if (args.help || !cmd) {
    process.stdout.write(USAGE)
    return args.help ? 0 : 2
  }
  const root = path.resolve(args.root || process.cwd())

  if (cmd === 'check') {
    let files
    if (args.files != null) files = args.files.split(',').map((s) => s.trim()).filter(Boolean)
    else if (args.base && args.head) {
      // added/modified/renamed only: deleting a fragment (a release) is not an entry
      files = execFileSync('git', ['diff', '--name-only', '--diff-filter=AMR', `${args.base}...${args.head}`], { cwd: root, encoding: 'utf8' })
        .split('\n')
        .filter(Boolean)
    } else {
      process.stderr.write(`check needs --base and --head, or --files\n\n${USAGE}`)
      return 2
    }
    const read = (f) => {
      try {
        return readFileSync(path.join(root, f), 'utf8')
      } catch {
        return null
      }
    }
    const d = gateDecision(files, read)
    if (!d.ok) {
      for (const e of d.errors) process.stderr.write(`::error::${e}\n`)
      return 1
    }
    process.stdout.write(d.fragments.length ? `changelog fragment(s) ok: ${d.fragments.join(', ')}\n` : 'release notes edited directly.\n')
    return 0
  }

  if (cmd === 'list') {
    for (const f of listFragments(root)) {
      const errors = validateFragment(f.text)
      process.stdout.write(`${f.file}${errors.length ? `  INVALID: ${errors.join('; ')}` : ''}\n`)
    }
    return 0
  }

  if (cmd === 'release') {
    const date = args.date || new Date().toISOString().slice(0, 10)
    const indexPath = path.join(root, RELEASE_DIR, 'index.md')
    const fragments = listFragments(root)
    let notes, index
    try {
      const oldIndex = readFileSync(indexPath, 'utf8')
      // compare link: repo and previous version come from the newest notes file's footer
      const prev = latestInIndex(oldIndex)
      let repoUrl
      if (prev && existsSync(path.join(root, RELEASE_DIR, notesFile(prev)))) {
        const m = /^\[[^\]]+\]: (\S+?)\/(?:compare|releases)\//m.exec(readFileSync(path.join(root, RELEASE_DIR, notesFile(prev)), 'utf8'))
        repoUrl = m && m[1]
      }
      if (existsSync(path.join(root, RELEASE_DIR, notesFile(arg || '')))) throw new Error(`${RELEASE_DIR}/${notesFile(arg)} already exists`)
      notes = foldRelease(fragments, { version: arg, date, repoUrl, prev })
      index = addToIndex(oldIndex, { version: arg, date })
    } catch (e) {
      process.stderr.write(`${e.message}\n`)
      return 1
    }
    if (args.dryRun) {
      process.stdout.write(notes)
      return 0
    }
    writeFileSync(path.join(root, RELEASE_DIR, notesFile(arg)), notes)
    writeFileSync(indexPath, index)
    for (const f of fragments) unlinkSync(path.join(root, f.file))
    process.stdout.write(`${RELEASE_DIR}/${notesFile(arg)}: released ${arg} (${date}) from ${fragments.length} fragment(s).\n`)
    return 0
  }

  process.stderr.write(`unknown command ${cmd}\n\n${USAGE}`)
  return 2
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)))
}
