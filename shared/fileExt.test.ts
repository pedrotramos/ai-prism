import test from 'node:test'
import assert from 'node:assert/strict'
import { fileExt } from './fileExt.ts'

test('fileExt: lower-cased text after the last dot; none is the empty string', () => {
  assert.equal(fileExt('Report.PDF'), 'pdf')
  assert.equal(fileExt('a.tar.gz'), 'gz')
  assert.equal(fileExt('noext'), '')
  assert.equal(fileExt(''), '')
  assert.equal(fileExt('trailing.'), '')
  assert.equal(fileExt('.env'), 'env')
})
test('fileExt: no argument is the empty name (the client copy defaulted it)', () => {
  assert.equal(fileExt(), '')
})
