// Tool results from Genie One / Genie Agents carry HTML-ish markup
// (<details><summary>, comments). parseToolResult turns it into a safe tree:
// collapsible sections plus markdown text; no raw HTML ever survives.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { parseToolResult } from './genieResult.ts'
import { GENIE_RESULT_SAMPLE } from './genieResult.fixture.ts'
import { performance } from 'node:perf_hooks'
const md = (text: string) => ({ type: 'md', text })

test('details/summary become collapsible nodes, nested ones nest', () => {
  const tree = parseToolResult('Before\n\n<details><summary>Outer</summary>\nbody\n<details><summary>Inner</summary>deep</details>\n</details>\n\nAfter')
  assert.equal(tree.length, 3)
  assert.deepEqual(tree[0], md('Before'))
  const outer = tree[1] as { type: string; summary: string; children: unknown[] }
  assert.equal(outer.type, 'details')
  assert.equal(outer.summary, 'Outer')
  assert.equal(outer.children.length, 2)
  assert.deepEqual(outer.children[0], md('body'))
  const inner = outer.children[1] as { type: string; summary: string; children: unknown[] }
  assert.equal(inner.summary, 'Inner')
  assert.deepEqual(inner.children, [md('deep')])
  assert.deepEqual(tree[2], md('After'))
})

test('the real sample: comment dropped, tables and lists kept as markdown', () => {
  const tree = parseToolResult(GENIE_RESULT_SAMPLE)
  const flat = JSON.stringify(tree)
  assert.ok(!flat.includes('<details'), 'no literal <details>')
  assert.ok(!flat.includes('<summary'), 'no literal <summary>')
  assert.ok(!flat.includes('<!--'), 'comment removed')
  assert.ok(flat.includes('Status:'))
  assert.equal(tree.filter((n) => n.type === 'details').length, 2)
  assert.ok(flat.includes('| region | total |'))
  assert.ok(flat.includes('- first item'))
})

test('script and event-handler tags are stripped (script content too)', () => {
  const tree = parseToolResult('a <script>alert(1)</script> b <img src=x onerror=alert(1)> c <iframe src="//e"></iframe>')
  const flat = JSON.stringify(tree)
  assert.ok(!/script|alert|onerror|<img|iframe/i.test(flat), flat)
  assert.ok(flat.includes('a') && flat.includes('b') && flat.includes('c'))
})

test('attributes on details/summary are dropped', () => {
  const tree = parseToolResult('<details onclick="x()" open><summary style="color:red">S</summary>t</details>')
  assert.equal(JSON.stringify(tree).includes('onclick'), false)
  assert.equal(JSON.stringify(tree).includes('style'), false)
  assert.equal((tree[0] as { summary: string }).summary, 'S')
})

test('known HTML tags are removed (text stays); non-HTML angle text stays literal', () => {
  const tree = parseToolResult('<foo-bar>x</foo-bar> and List<String> and <b>bold</b>')
  assert.deepEqual(tree, [md('x and List<String> and bold')])
})

test('code is left alone', () => {
  const src = 'Use `<details>` here:\n\n```html\n<details><summary>x</summary></details>\n```'
  assert.deepEqual(parseToolResult(src), [md(src)])
})

test('unclosed details close at the end; a stray close tag is ignored', () => {
  const tree = parseToolResult('</details><details><summary>S</summary>open body')
  assert.equal(tree.length, 1)
  assert.deepEqual((tree[0] as { children: unknown[] }).children, [md('open body')])
})

test('non-strings give an empty tree', () => {
  assert.deepEqual(parseToolResult(null), [])
})

// Operation counts, not wall time: `stats.scanned` is the number of characters
// the parser's searches walked. Linear parsing keeps it within a small constant
// of the input length and doubling the input about doubles it.
const scannedFor = (unit: string, n: number): number => {
  const stats = { scanned: 0 }
  parseToolResult(unit.repeat(n), stats)
  return stats.scanned
}

for (const unit of ['<a', '<!--', '<script', '`a', '<details><summary>', '<a x="1" <a ', '<w a b c=1 ', '<w a ', '<w a="', '`a` `']) {
  test(`parsing ${JSON.stringify(unit)} repeated is linear in operations`, () => {
    const n = 4096
    const s1 = scannedFor(unit, n)
    const s2 = scannedFor(unit, 2 * n)
    assert.ok(s1 > 0 || unit === '<details><summary>', 'the counter is wired')
    assert.ok(s2 <= 2.5 * Math.max(s1, 1), `doubling ${unit}: ${s1} -> ${s2}`)
    assert.ok(s2 <= 8 * unit.length * n, `${s2} scanned for ${unit.length * 2 * n} chars`)
  })
}

test('deeply nested details do not nest without bound', () => {
  const tree = parseToolResult('<details><summary>s</summary>'.repeat(5000) + 'x' + '</details>'.repeat(5000))
  let depth = 0
  let cur: unknown = tree[0]
  while (cur && (cur as { type: string }).type === 'details') {
    depth++
    cur = (cur as { children: unknown[] }).children[0]
  }
  assert.ok(depth <= 16, `depth ${depth}`)
})

test('an unclosed script swallows the rest instead of showing as text', () => {
  assert.deepEqual(parseToolResult('ok <script>alert(1)'), [md('ok')])
})

test('boolean, multiple and self-closing attributes are stripped; bare generics stay', () => {
  assert.deepEqual(parseToolResult('<Widget disabled onclick="alert(1)">safe</Widget> <Box a b/> List<String> <Tag/>'), [md('safe  List<String>')])
})

// --- merged from genieResult.qa.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('qa', () => {
test('malformed details/summary nesting is handled without throwing', () => {
  assert.doesNotThrow(() => parseToolResult('<details><summary>Title</details></summary>'))
})

test('unknown custom elements and their attributes are stripped while generic types stay literal', () => {
  const tree = parseToolResult('<widget-card onclick="alert(1)">content</widget-card> and List<String>')
  const flat = JSON.stringify(tree)
  assert.ok(!flat.includes('<widget-card'), flat)
  assert.ok(!flat.includes('onclick'), flat)
  assert.ok(flat.includes('List<String>'), flat)
})

test('repeated unterminated tags do not cause quadratic parsing work', () => {
  const input = '<a'.repeat(64 * 1024)
  const started = performance.now()
  parseToolResult(input)
  const elapsedMs = performance.now() - started
  assert.ok(elapsedMs < 1000, `parsed ${input.length} characters in ${elapsedMs.toFixed(1)} ms`)
})
})

// --- merged from genieResult.qa-r2.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('qa-r2', () => {
test('details nesting is capped at eight levels', () => {
  const tree = parseToolResult('<details>'.repeat(20) + 'x' + '</details>'.repeat(20))
  const depth = (nodes: typeof tree): number =>
    Math.max(0, ...nodes.map((node) => (node.type === 'details' ? 1 + depth(node.children) : 0)))
  assert.equal(depth(tree), 8)
})

test('unclosed script content is discarded to the end of the result', () => {
  assert.deepEqual(parseToolResult('ok <script>alert(1)'), [{ type: 'md', text: 'ok' }])
})

test('a stray less-than sign before a closed script stays inert plain text', () => {
  assert.deepEqual(parseToolResult('<<script>alert(1)</script>'), [{ type: 'md', text: '<' }])
})

test('unknown tags with boolean and subsequent attributes are removed', () => {
  const tree = parseToolResult('<Widget disabled onclick="alert(1)">safe</Widget>')
  const serialized = JSON.stringify(tree)
  assert.match(serialized, /safe/)
  assert.doesNotMatch(serialized, /Widget|disabled|onclick/)
})
})
