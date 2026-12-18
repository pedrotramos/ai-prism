// Citation marks: code-aware scan of [[S1]] / [[?u1|v]] and the canonical {{cite:}} / {{unc:}} forms.
//   node --test shared/citations.test.js
import test from 'node:test'
import assert from 'node:assert/strict'
import { scanMarks, stripMarks } from './citations.js'

const kinds = (t) => scanMarks(t).map((m) => (m.kind === 'cite' ? `cite:${m.ids.join(',')}` : `unc:${m.id}|${m.value}`))

test('scans single, multi and spaced cite markers with exact offsets', () => {
  const t = 'A[[S1]] B[[S1, S3]] C[[ S2 ,S4 ]]'
  assert.deepEqual(kinds(t), ['cite:S1', 'cite:S1,S3', 'cite:S2,S4'])
  const [m] = scanMarks(t)
  assert.equal(t.slice(m.start, m.end), '[[S1]]')
})

test('scans uncertainty marks and canonical persisted forms', () => {
  assert.deepEqual(kinds('x [[?u1|0,2 p.p.]] y'), ['unc:u1|0,2 p.p.'])
  assert.deepEqual(kinds('x {{cite:1,3}} {{unc:u2|R$ 40}}'), ['cite:1,3', 'unc:u2|R$ 40'])
})

test('markers inside fenced code and code spans are ignored', () => {
  assert.deepEqual(kinds('```js\nconst a = [[S1]]\n```\nfora [[S2]]'), ['cite:S2'])
  assert.deepEqual(kinds('use `[[S1]]` e ``a [[S2]] b`` mas [[S3]]'), ['cite:S3'])
  assert.deepEqual(kinds('~~~\n[[S1]]\n~~~'), [])
  assert.deepEqual(kinds('```\n[[S1]] sem fechar'), [])
  assert.deepEqual(kinds('{{cite:1}} em `{{cite:2}}`'), ['cite:1'])
})

test('a CRLF closing fence ends code before later citation marks', () => {
  const text = '```text\r\n[[S1]]\r\n```\r\n[[S2]]'
  assert.deepEqual(kinds(text), ['cite:S2'])
  assert.equal(stripMarks(text), '```text\r\n[[S1]]\r\n```\r\n')
})

test('a single CRLF line break does not split a code span into paragraphs', () => {
  const text = 'before `[[S1]]\r\nmiddle` [[S2]]'
  assert.deepEqual(kinds(text), ['cite:S2'])
  assert.equal(stripMarks(text), 'before `[[S1]]\r\nmiddle` ')
})

test('CRLF, lone CR and LF text are read the same (fences, spans, paragraph breaks)', () => {
  for (const eol of ['\r\n', '\r', '\n']) {
    const t = ['```text', '[[S1]]', '```', '[[S2]] `[[S3]]` a', '', '[[S4]]', '~~~', '[[S5]]'].join(eol)
    assert.deepEqual(kinds(t), ['cite:S2', 'cite:S4'], JSON.stringify(eol))
    // a code span never crosses a blank line, whatever the terminator
    assert.deepEqual(kinds(['`a', '', '[[S6]] b`'].join(eol)), ['cite:S6'], JSON.stringify(eol))
  }
})

test('malformed and partial markers produce no token', () => {
  for (const t of ['[[S1', '[S1]', '[[S]]', '[[S1,]]', '[[?u1|]]', '[[?u1|a]b]]', '[[?x|v]]', '[[?u1 v]]', '[[S1\n]]', '{{cite:}}', '{{cite:a}}', '{{unc:u1|}}']) {
    assert.deepEqual(kinds(t), [], t)
  }
})

test('unc value over 40 chars or with markdown punctuation is not a valid mark', () => {
  assert.deepEqual(kinds(`[[?u1|${'x'.repeat(40)}]]`), [`unc:u1|${'x'.repeat(40)}`])
  assert.deepEqual(kinds(`[[?u1|${'x'.repeat(41)}]]`), [])
  assert.deepEqual(kinds('[[?u1|a*b]]'), [])
})

test('nested brackets are malformed as a whole, and long ids are scanned', () => {
  assert.deepEqual(kinds('[[[[S1]]]]'), [])
  assert.deepEqual(kinds('[a [[S1]]] [[S1000]]'), ['cite:S1', 'cite:S1000'])
})

test('stripMarks drops cites and reduces unc to its value, leaving code alone', () => {
  assert.equal(stripMarks('Caiu 3,3 p.p.[[S1,S2]] e [[?u1|0,2 p.p.]] resta.'), 'Caiu 3,3 p.p. e 0,2 p.p. resta.')
  assert.equal(stripMarks('Caiu{{cite:1,3}} e {{unc:u1|0,2}}'), 'Caiu e 0,2')
  assert.equal(stripMarks('`[[S1]]` [[S2]]'), '`[[S1]]` ')
  assert.equal(stripMarks('sem marcas'), 'sem marcas')
  assert.equal(stripMarks(null), '')
})
