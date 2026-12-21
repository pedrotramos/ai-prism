// S-01 ingress test: forged identity headers sent over real HTTP to a local
// server that wires requestIdentity + identity binding like server/index.ts does,
// with a local fake SCIM /Me as the workspace. Nothing here changes the policy:
// it pins what the binding does today, including the outage policy (enforce
// lets an `unverified` answer through, a user decision).
//
//   node --test server/identityBinding.ingress.test.ts
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createIdentityBinding, scimMeResolver } from './identityBinding.ts'
import { requestIdentity } from './requestIdentity.ts'

const TOKENS: Record<string, string> = { 'tok-alice': 'alice@example.com', 'tok-bob': 'bob@example.com' }
let scimUp = true

const scim = http.createServer((req, res) => {
  if (!scimUp) return void (res.statusCode = 503, res.end('down'))
  const tok = String(req.headers.authorization || '').replace(/^Bearer /, '')
  const who = TOKENS[tok]
  if (!who) return void (res.statusCode = 401, res.end('{}'))
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ userName: who, emails: [{ value: who }] }))
})
await new Promise<void>((r) => scim.listen(0, '127.0.0.1', r))
const scimBase = `http://127.0.0.1:${(scim.address() as AddressInfo).port}`

const binding = createIdentityBinding({
  resolve: scimMeResolver({ host: () => scimBase }),
  mode: () => 'enforce',
  log: () => {},
  now: (() => {
    let t = 0
    return () => (t += 10 * 60 * 1000) // every request is past every cache TTL
  })(),
})

// the app: identity from the forwarded headers, then the binding, then a handler echoing who the app thinks you are
const app = http.createServer((req, res) => {
  const id = requestIdentity(req as never, { DATABRICKS_APP_NAME: 'ai-prism' } as never) as { email?: string; token?: string } | null
  const r = res as http.ServerResponse & { status(c: number): { json(b: unknown): void } }
  r.status = (c: number) => ({ json: (b: unknown) => void (res.statusCode = c, res.setHeader('content-type', 'application/json'), res.end(JSON.stringify(b))) })
  binding
    .middleware({ token: id?.token, email: id?.email }, r, () => {
      res.end(JSON.stringify({ as: id?.email }))
    })
    .catch(() => void (res.statusCode = 500, res.end()))
})
await new Promise<void>((r) => app.listen(0, '127.0.0.1', r))
const appBase = `http://127.0.0.1:${(app.address() as AddressInfo).port}`

after(() => {
  app.close()
  scim.close()
})

async function hit(headers: Record<string, string>) {
  const r = await fetch(appBase, { headers })
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, string> }
}

test('honest request: header e-mail matches the token owner', async () => {
  const r = await hit({ 'x-forwarded-email': 'alice@example.com', 'x-forwarded-access-token': 'tok-alice' })
  assert.equal(r.status, 200)
  assert.equal(r.body.as, 'alice@example.com')
})

test('forged e-mail with the attacker’s own valid token: rejected (identity_mismatch)', async () => {
  const r = await hit({ 'x-forwarded-email': 'alice@example.com', 'x-forwarded-access-token': 'tok-bob' })
  assert.equal(r.status, 401)
  assert.equal(r.body.code, 'identity_mismatch')
})

test('forged e-mail with a made-up token: rejected (invalid_token)', async () => {
  const r = await hit({ 'x-forwarded-email': 'alice@example.com', 'x-forwarded-access-token': 'tok-made-up' })
  assert.equal(r.status, 401)
  assert.equal(r.body.code, 'invalid_token')
})

test('SCIM outage (S-01): the forged request PASSES in enforce mode — the current, user-decided policy', async () => {
  scimUp = false
  try {
    const r = await hit({ 'x-forwarded-email': 'alice@example.com', 'x-forwarded-access-token': 'tok-made-up' })
    assert.equal(r.status, 200, 'unverified is allowed through; this pins the policy, it does not endorse it')
    assert.equal(r.body.as, 'alice@example.com')
  } finally {
    scimUp = true
  }
})
