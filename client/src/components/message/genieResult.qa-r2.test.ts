import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseToolResult } from './genieResult.ts'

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
