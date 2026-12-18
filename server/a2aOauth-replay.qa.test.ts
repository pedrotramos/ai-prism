import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { a2aConfig } from './a2aGuard.ts'
import { createOAuthService } from './a2aOauth.ts'

test('a callback state is single-use across OAuth service replicas', async () => {
  let tokenRequests = 0
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      tokenRequests += 1
      res.writeHead(tokenRequests === 1 ? 200 : 400, { 'content-type': 'application/json' })
      res.end(JSON.stringify(tokenRequests === 1
        ? { access_token: 'access', refresh_token: 'refresh', token_type: 'Bearer', expires_in: 3600 }
        : { error: 'invalid_grant' }))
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
  // the two replicas share ONE store, as they share one database: the ledger of used states is part of it (the interface the fix defines)
  const used = new Set<string>()
  const store = {
    async provider() { return provider },
    async saveToken() {},
    async consumeState(_who: unknown, id: string) { if (used.has(id)) return false; used.add(id); return true },
  }
  const deps = {
    store: store as any,
    key: () => Buffer.alloc(32, 7),
    cfg: () => a2aConfig({ A2A_ALLOW_INSECURE_LOCAL: '1' }),
    redirectBase: () => 'https://prism.example.com',
  }
  const firstReplica = createOAuthService(deps)
  const secondReplica = createOAuthService(deps)
  const who = { email: 'ana@example.com', token: 'unused' }
  try {
    const begun = await firstReplica.begin(who, 'crm', null)
    const state = new URL(begun.url).searchParams.get('state')
    assert.ok(state)
    await firstReplica.complete(who, { code: 'single-use-code', state, nonce: begun.nonce, provider: 'crm' })
    const replayError = await secondReplica.complete(who, { code: 'single-use-code', state, nonce: begun.nonce, provider: 'crm' })
      .then(() => null, (error: unknown) => error)
    assert.equal(tokenRequests, 1, 'a replay must be rejected before another token exchange')
    assert.equal(
      (replayError as { code?: string } | null)?.code,
      'state_used',
      'a callback state accepted on one replica must be rejected by every replica',
    )
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
