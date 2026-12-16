// client_secret_basic (RFC 6749 §2.3.1): each half is form-urlencoded before the join (sched-g-t2 QA r1).
import test from 'node:test'
import assert from 'node:assert/strict'

import { basicAuthorization, formUrlEncode } from './oauthBasic.ts'

const decode = (header: string): [string, string] => {
  const raw = Buffer.from(header.replace(/^Basic /, ''), 'base64').toString('utf8')
  const i = raw.indexOf(':')
  const un = (v: string) => decodeURIComponent(v.replace(/\+/g, ' '))
  return [un(raw.slice(0, i)), un(raw.slice(i + 1))]
}

test('formUrlEncode follows the application/x-www-form-urlencoded algorithm', () => {
  assert.equal(formUrlEncode('a b'), 'a+b')
  assert.equal(formUrlEncode('a:b'), 'a%3Ab')
  assert.equal(formUrlEncode('100%'), '100%25')
  assert.equal(formUrlEncode('a+b'), 'a%2Bb')
  assert.equal(formUrlEncode('ü'), '%C3%BC')
  assert.equal(formUrlEncode('€'), '%E2%82%AC')
  assert.equal(formUrlEncode("!'()~"), '%21%27%28%29%7E')
  assert.equal(formUrlEncode('A-z_0.9*'), 'A-z_0.9*', 'the unreserved set stays')
})

test('the header round-trips credentials with : % + space and non-ASCII, and the id cannot swallow the separator', () => {
  for (const [id, secret] of [['id:colon', 'p%2B+ ü€:x'], ['a b', '%'], ['', 'x'], ['plain', 'plain']] as const) {
    const h = basicAuthorization(id, secret)
    assert.match(h, /^Basic [A-Za-z0-9+/]+=*$/)
    assert.deepEqual(decode(h), [id, secret])
  }
  assert.equal(basicAuthorization('id', 'secret'), `Basic ${Buffer.from('id:secret').toString('base64')}`, 'a plain pair is the plain header')
})
