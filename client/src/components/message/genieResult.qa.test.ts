import { test } from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { parseToolResult } from './genieResult.ts'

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
