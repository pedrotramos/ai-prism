import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { a2aConfig } from './a2aGuard.ts'
import { createOAuthService } from './a2aOauth.ts'

const gate = () => {
  let open!: () => void
  const promise = new Promise<void>((resolve) => { open = resolve })
  return { promise, open }
}

test('a stale replica invalid_grant cannot delete the token another replica just rotated', async () => {
  const firstRequest = gate()
  const secondRequest = gate()
  const releaseFirstResponse = gate()
  const deleteStarted = gate()
  const releaseDelete = gate()
  const saveFinished = gate()
  let requestCount = 0
  let version = 1
  let row: { version: string; accessToken: string; refreshToken: string | null; expiresAt: number | null; scopes: string[] } | null = {
    version: 'v1', accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: Date.now(), scopes: [],
  }
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', async () => {
      requestCount += 1
      if (requestCount === 1) {
        firstRequest.open()
        await releaseFirstResponse.promise
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'fresh-access', refresh_token: 'fresh-refresh', token_type: 'Bearer', expires_in: 3600 }))
      } else {
        secondRequest.open()
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_grant' }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const provider = {
    id: 'crm', displayName: 'CRM', authorizeUrl: `http://127.0.0.1:${address.port}/authorize`,
    tokenUrl: `http://127.0.0.1:${address.port}/token`, clientId: 'client', scopes: [],
    hostPatterns: ['api.crm.example.com'], clientSecretRef: null, clientAuth: 'post' as const,
  }
  const store = {
    async provider() { return provider },
    async providers() { return [provider] },
    async getToken() { return row && { ...row } },
    async saveToken(_who: unknown, _id: string, tokens: { accessToken: string; refreshToken?: string | null; expiresAt?: number | null; scopes?: string[] }) {
      row = { version: `v${++version}`, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken ?? row?.refreshToken ?? null, expiresAt: tokens.expiresAt ?? null, scopes: tokens.scopes ?? [] }
      saveFinished.open()
    },
    // compare-and-delete, decided when the statement runs (after the other replica's save), as one SQL statement is
    async deleteToken(_who: unknown, _id: string, opts?: { ifVersion?: string }) {
      deleteStarted.open()
      await releaseDelete.promise
      if (!row || (opts?.ifVersion !== undefined && row.version !== opts.ifVersion)) return false
      row = null
      return true
    },
    async consumeState() { return true },
    async connections() { return [] },
  }
  const now = Date.now()
  const deps = { store: store as any, key: () => Buffer.alloc(32, 7), now: () => now, cfg: () => a2aConfig({ A2A_ALLOW_INSECURE_LOCAL: '1' }), redirectBase: () => 'https://prism.example.com' }
  const first = createOAuthService(deps)
  const second = createOAuthService(deps)
  const who = { email: 'ana@example.com', token: 'unused' }
  try {
    const calls = [first.accessFor(who, 'crm'), second.accessFor(who, 'crm')]
    await Promise.all([firstRequest.promise, secondRequest.promise])
    await deleteStarted.promise
    releaseFirstResponse.open()
    await saveFinished.promise
    releaseDelete.open()
    await Promise.allSettled(calls)
    assert.equal(row?.accessToken, 'fresh-access')
    assert.equal(row?.refreshToken, 'fresh-refresh')
  } finally {
    releaseFirstResponse.open()
    releaseDelete.open()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
