// D52: which requests may start the lazy maintenance round. Every authenticated request does, EXCEPT the client's keep-alive ping:
// the ping exists to keep the database awake for a user who is there, and must never be the thing that wakes it for cleanup.
//
//   node --test server/middleware/auth.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { auth, isKeepaliveRequest } from './auth.ts'
import { setMaintenanceForTest } from '../maintenance.ts'

const headers = { 'x-forwarded-email': 'a@test.invalid', 'x-forwarded-access-token': 'tok-a' }
function run(method: string, path: string): number {
  let touches = 0
  const prev = setMaintenanceForTest({ touch: () => void touches++ })
  try {
    const req = { method, path, originalUrl: path, url: path, headers, get: (h: string) => (headers as Record<string, string>)[h.toLowerCase()] }
    const res = { status: () => res, json: () => res, on: () => res, once: () => res, setHeader: () => res, getHeader: () => undefined }
    try {
      auth(req as never, res as never, () => {})
    } catch {
      // what happens after the identity is accepted (binding, usage scope) is not under test: the touch is synchronous and comes first
    }
  } finally {
    setMaintenanceForTest(prev)
  }
  return touches
}

test('a keepalive ping does not touch the maintenance gate', () => {
  assert.equal(run('GET', '/api/keepalive'), 0)
})

test('any other authenticated request still touches it', () => {
  assert.equal(run('GET', '/api/sessions'), 1)
  assert.equal(run('GET', '/api/me'), 1)
  assert.equal(run('POST', '/api/keepalive'), 1, 'only the GET ping is exempt')
  assert.equal(run('GET', '/api/keepalive/x'), 1, 'and only that exact path')
})

test('isKeepaliveRequest matches the exact GET path, with or without a query string', () => {
  assert.equal(isKeepaliveRequest({ method: 'GET', path: '/api/keepalive' }), true)
  assert.equal(isKeepaliveRequest({ method: 'GET', path: '/api/keepalive/' }), true)
  assert.equal(isKeepaliveRequest({ method: 'HEAD', path: '/api/keepalive' }), false)
  assert.equal(isKeepaliveRequest({ method: 'GET', path: '/api/keepalives' }), false)
})
