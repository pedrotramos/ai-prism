import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// QA r1 repros (kept): the setup guides deploy once, and the audit key is configured before that deploy.

const guides = ['docs/setup.md', 'docs/pt-BR/setup.md', 'docs/es/setup.md']
  .map((file) => ({ file, text: readFileSync(new URL(`../${file}`, import.meta.url), 'utf8') }))

function section(text, headingPrefix) {
  const headings = [...text.matchAll(/^## .+$/gm)]
  const index = headings.findIndex(([heading]) => heading.startsWith(headingPrefix))
  if (index < 0) return ''
  return text.slice(headings[index].index, headings[index + 1]?.index ?? text.length)
}

test('catalog discovery does not deploy before the deploy step', () => {
  for (const { file, text } of guides) {
    assert.doesNotMatch(section(text, '## 4.'), /^\s*\.\/deploy\.(?:sh|ps1)\b/im, `${file}: section 4 must not deploy`)
  }
})

test('there is exactly one deploy command line in each guide', () => {
  for (const { file, text } of guides) {
    assert.equal((text.match(/^\.\/deploy\.sh\b/gm) || []).length, 1, `${file}: one deploy step, in order`)
  }
})

test('audit hash key setup precedes the first deploy in every guide', () => {
  for (const { file, text } of guides) {
    const auditHeading = text.match(/^## [^\n]*(?:audit|auditor)[^\n]*$/im)
    const firstDeploy = text.search(/^\s*\.\/deploy\.sh\b/im)
    assert.ok(auditHeading && firstDeploy >= 0 && auditHeading.index < firstDeploy, `${file}: configure the audit key before the first deploy`)
  }
})
