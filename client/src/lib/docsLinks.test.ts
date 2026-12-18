// The docs links the app shows must point at a heading that exists, so a renamed section cannot leave a dead anchor (sched-k6 QA r1: #audit had no heading).
//   node --test client/src/lib/docsLinks.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DOCS_LINKS } from './docsLinks.ts'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

/** The anchors GitHub renders for a markdown file: lower-case, punctuation dropped, spaces to hyphens, a repeated heading gets -1, -2 (fenced code is not a heading). */
function anchorsOf(markdown: string): Set<string> {
  const seen = new Map<string, number>()
  const out = new Set<string>()
  let fenced = false
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    const m = !fenced && /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
    if (!m) continue
    const base = m[1]!.replace(/[`*_]/g, '').trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-')
    const n = seen.get(base) ?? 0
    seen.set(base, n + 1)
    out.add(n ? `${base}-${n}` : base)
  }
  return out
}

test('anchorsOf follows GitHub: accents kept, punctuation dropped, repeats numbered, code fences skipped', () => {
  const a = anchorsOf('# Audit\n## Auditoría\n## Why? (a/b)\n## Audit\n```\n## not a heading\n```\n')
  assert.deepEqual([...a], ['audit', 'auditoría', 'why-ab', 'audit-1'])
})

for (const [name, link] of Object.entries(DOCS_LINKS)) {
  test(`docs link ${name}: the file exists, the heading exists, and the URL is that file and anchor`, () => {
    const anchors = anchorsOf(readFileSync(`${ROOT}${link.file}`, 'utf8'))
    assert.ok(anchors.has(link.anchor), `${link.file} has no heading with the anchor #${link.anchor} (has: ${[...anchors].join(', ')})`)
    assert.ok(link.url.endsWith(`/${link.file}#${link.anchor}`), link.url)
    assert.match(link.url, /^https:\/\/github\.com\/pedrotramos\/ai-prism\/blob\/main\//)
  })
}
