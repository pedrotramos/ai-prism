// smooth-stream: the streaming markdown is cut into finished blocks (parsed once) and a live tail (parsed per frame).
//   node --test client/src/components/message/streamChunks.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { splitStableMarkdown } from './streamChunks.ts'

const join = (s: { frozen: string[]; tail: string }) => s.frozen.join('') + s.tail

test('the pieces always add up to the exact text', () => {
  for (const text of ['', 'one', 'a\n\nb\n\nc', '# T\n\ntext\n\n```js\nx\n\ny\n```\n\nafter', '1. a\n\n2. b\n\n3. c', 'x\n\n\n\ny\n']) {
    assert.equal(join(splitStableMarkdown(text)), text)
  }
})

test('paragraphs and headings freeze once a blank line and a next block follow them', () => {
  const s = splitStableMarkdown('# Title\n\nFirst para.\n\nSecond para.\n\nThird being written')
  assert.deepEqual(s.frozen, ['# Title\n\n', 'First para.\n\n', 'Second para.\n\n'])
  assert.equal(s.tail, 'Third being written')
})

test('leading blank lines stay with the first block (a piece of nothing renders nothing but its separator)', () => {
  const s = splitStableMarkdown('\n\nThe answer.\n\nMore')
  assert.deepEqual(s.frozen, ['\n\nThe answer.\n\n'])
  assert.equal(s.tail, 'More')
})

test('the block being written (no next block yet) is never frozen', () => {
  const s = splitStableMarkdown('First para.\n\n')
  assert.deepEqual(s.frozen, [])
  assert.equal(s.tail, 'First para.\n\n')
})

test('a fenced code block is one unit: blank lines inside it, or an unclosed fence, never split it', () => {
  const closed = splitStableMarkdown('Intro\n\n```sql\nSELECT 1;\n\nSELECT 2;\n```\n\nAfter')
  assert.deepEqual(closed.frozen, ['Intro\n\n', '```sql\nSELECT 1;\n\nSELECT 2;\n```\n\n'])
  assert.equal(closed.tail, 'After')
  const open = splitStableMarkdown('Intro\n\n```sql\nSELECT 1;\n\nSELECT 2;')
  assert.deepEqual(open.frozen, ['Intro\n\n'])
  assert.equal(open.tail, '```sql\nSELECT 1;\n\nSELECT 2;')
  const tilde = splitStableMarkdown('a\n\n~~~\nx\n\ny\n~~~\n\nb')
  assert.equal(tilde.tail, 'b')
})

test('lists, quotes, tables and indented continuations are not cut (the numbering and nesting would break)', () => {
  assert.deepEqual(splitStableMarkdown('1. a\n\n2. b\n\n3. c').frozen, [])
  assert.deepEqual(splitStableMarkdown('- a\n\n  more of a\n\n- b').frozen, [])
  assert.deepEqual(splitStableMarkdown('> q1\n\n> q2\n\nafter').frozen, ['> q1\n\n> q2\n\n'])
  const t = splitStableMarkdown('| a | b |\n|---|---|\n| 1 | 2 |\n\nnext')
  assert.deepEqual(t.frozen, ['| a | b |\n|---|---|\n| 1 | 2 |\n\n'])
})

test('a list is closed by the paragraph that follows it', () => {
  const s = splitStableMarkdown('- a\n- b\n\nSummary\n\nmore')
  assert.deepEqual(s.frozen, ['- a\n- b\n\n', 'Summary\n\n'])
})

test('reference-style links and footnotes keep the whole text in one piece (a later definition changes an earlier block)', () => {
  assert.deepEqual(splitStableMarkdown('see [x]\n\npara\n\n[x]: https://example.com\n\nend').frozen, [])
  assert.deepEqual(splitStableMarkdown('a[^1]\n\nb\n\n[^1]: note\n\nc').frozen, [])
})

test('parsing work is counted, not timed: growing a 40k+ answer char by char parses a small fraction of the quadratic cost', () => {
  const para = (i: number) => `## Section ${i}\n\nThe revenue grew **${i}%** with \`retail\`.\n\n- item ${i}\n- other ${i}\n\n\`\`\`sql\nSELECT ${i};\n\n-- x\n\`\`\`\n\n`
  const doc = Array.from({ length: 400 }, (_, i) => para(i)).join('')
  let naive = 0
  let chunked = 0
  const seen = new Set<string>()
  for (let n = 40; n <= doc.length; n += 40) {
    const s = splitStableMarkdown(doc.slice(0, n))
    naive += n
    chunked += s.tail.length
    for (const f of s.frozen) if (!seen.has(f)) { seen.add(f); chunked += f.length } // a finished block is parsed once
  }
  assert.ok(doc.length > 40000)
  assert.ok(chunked < naive * 0.1, `chunked ${chunked} vs naive ${naive}`)
})
