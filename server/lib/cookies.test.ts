import test from 'node:test'
import assert from 'node:assert/strict'
import { cookieOf } from './cookies.ts'

const req = (cookie?: string) => ({ headers: cookie === undefined ? {} : { cookie } }) as never

test('cookieOf: reads one cookie by exact name, trimmed', () => {
  assert.equal(cookieOf(req('a=1; sid = abc ;b=2'), 'sid'), 'abc')
  assert.equal(cookieOf(req('xsid=1; sid=2'), 'sid'), '2')
})
test('cookieOf: absent header, absent name, empty name part: the empty string', () => {
  assert.equal(cookieOf(req(), 'sid'), '')
  assert.equal(cookieOf(req('a=1'), 'sid'), '')
  assert.equal(cookieOf(req('=v'), ''), '')
})
test('cookieOf: a value is capped at 256 characters and keeps later "=" characters', () => {
  assert.equal(cookieOf(req(`sid=${'x'.repeat(400)}`), 'sid').length, 256)
  assert.equal(cookieOf(req('sid=a=b'), 'sid'), 'a=b')
})
