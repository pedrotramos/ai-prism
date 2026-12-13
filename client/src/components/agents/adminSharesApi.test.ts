// The admin queue's approve call carries the reason the admin typed (gate r2, item 2): the body is what the server records and notifies.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { adminSharesApi } from './adminSharesApi.ts'

const real = globalThis.fetch
afterEach(() => { globalThis.fetch = real })
const HASH = 'a'.repeat(64)
const capture = () => {
  const bodies: unknown[] = []
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({ status: 'approved' }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return bodies
}

test('approve sends the reviewed hash and, when the admin typed one, the reason', async () => {
  const bodies = capture()
  await adminSharesApi.approve(5, HASH, 'reviewed the connectors')
  assert.deepEqual(bodies[0], { expectedHash: HASH, reason: 'reviewed the connectors' })
})

test('approve without a reason sends only the hash, as it always did', async () => {
  const bodies = capture()
  await adminSharesApi.approve(5, HASH)
  await adminSharesApi.approve(5, HASH, null)
  assert.deepEqual(bodies, [{ expectedHash: HASH }, { expectedHash: HASH }])
})
