// S-01 ingress test: forged identity headers sent over real HTTP to a local
// server that wires requestIdentity + identity binding like server/index.ts does,
// with a local fake SCIM /Me as the workspace. Nothing here changes the policy:
// it pins the binding, including the outage policy (D19 = B): on `unverified`
// a mutation and every admin route fail closed (503 identity_unverified), a
// plain read is allowed with a warning.
//
//   node --test server/identityBinding.ingress.test.ts
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createIdentityBinding, scimMeResolver } from './identityBinding.ts'
import { requestIdentity } from './requestIdentity.ts'
import { requireAdmin } from './middleware/requireAdmin.ts'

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
  // the real auth() hands the binding the request object itself; requireAdmin runs after it on admin routes
  const authed = Object.assign(req, { token: id?.token, email: id?.email })
  binding
    .middleware(authed, r, () => {
      if (String(req.url).startsWith('/api/admin')) return void requireAdmin(authed as never, r as never, () => res.end(JSON.stringify({ as: id?.email, admin: true })))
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

async function hit(headers: Record<string, string>, { method = 'GET', path = '/' }: { method?: string; path?: string } = {}) {
  const r = await fetch(appBase + path, { method, headers })
  return { status: r.status, retryAfter: r.headers.get('retry-after'), body: (await r.json().catch(() => ({}))) as Record<string, string> }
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

const FORGED = { 'x-forwarded-email': 'alice@example.com', 'x-forwarded-access-token': 'tok-made-up' }

async function duringOutage<T>(fn: () => Promise<T>): Promise<T> {
  scimUp = false
  try {
    return await fn()
  } finally {
    scimUp = true
  }
}

test('SCIM outage (S-01): a forged POST fails closed with 503 identity_unverified and Retry-After', async () => {
  const r = await duringOutage(() => hit(FORGED, { method: 'POST' }))
  assert.equal(r.status, 503)
  assert.equal(r.body.code, 'identity_unverified')
  assert.ok(Number(r.retryAfter) > 0, 'Retry-After is set')
})

test('SCIM outage (S-01): every mutating method is refused', async () => {
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    const r = await duringOutage(() => hit(FORGED, { method }))
    assert.equal(r.status, 503, method)
  }
})

test('SCIM outage (S-01): an admin GET fails closed with 503 identity_unverified', async () => {
  const r = await duringOutage(() => hit(FORGED, { path: '/api/admin/branding' }))
  assert.equal(r.status, 503)
  assert.equal(r.body.code, 'identity_unverified')
})

test('SCIM outage (S-01): a plain GET still passes (allow and warn)', async () => {
  const r = await duringOutage(() => hit(FORGED))
  assert.equal(r.status, 200)
  assert.equal(r.body.as, 'alice@example.com')
})

test('SCIM outage (S-01): a verified request is unaffected once the workspace is back', async () => {
  const r = await hit({ 'x-forwarded-email': 'alice@example.com', 'x-forwarded-access-token': 'tok-alice' }, { method: 'POST' })
  assert.equal(r.status, 200)
})
