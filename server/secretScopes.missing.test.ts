import assert from 'node:assert/strict'
import test from 'node:test'
import { createScopeKeyStore } from './keyStores.ts'
import { createSecretScopesApi } from './secretScopes.ts'

test('a 400 RESOURCE_DOES_NOT_EXIST ACL response lets prepare create the configured scope', async () => {
  let aclReads = 0
  let scopeCreates = 0
  const api = createSecretScopesApi({
    token: async () => 'fake-token',
    host: () => 'https://workspace.invalid',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/acls/list')) {
        aclReads++
        if (aclReads === 1) {
          return new Response(JSON.stringify({ error_code: 'RESOURCE_DOES_NOT_EXIST' }), { status: 400 })
        }
        return new Response(JSON.stringify({ items: [{ principal: 'app-id', permission: 'MANAGE' }] }), { status: 200 })
      }
      if (url.pathname.endsWith('/scopes/create')) {
        scopeCreates++
        assert.equal(init?.method, 'POST')
        return new Response('{}', { status: 200 })
      }
      assert.fail(`unexpected fake request: ${init?.method} ${url.pathname}`)
    }
  })
  const store = createScopeKeyStore(api, { principal: () => 'app-id' })

  assert.deepEqual(await store.prepare('owned-scope'), { state: 'ready' })
  assert.equal(scopeCreates, 1)
  assert.equal(aclReads, 2)
})

test('400 RESOURCE_DOES_NOT_EXIST is scope_not_found for missing scope and key reads', async () => {
  const api = createSecretScopesApi({
    token: async () => 'fake-token',
    host: () => 'https://workspace.invalid',
    fetchImpl: async () => new Response(JSON.stringify({ error_code: 'RESOURCE_DOES_NOT_EXIST' }), { status: 400 })
  })

  const results = await Promise.allSettled([
    api.list('owned-scope'),
    api.getValue('owned-scope', 'missing-key'),
    api.listAcls('owned-scope')
  ])

  assert.deepEqual(results.map((result) => result.status === 'rejected' ? result.reason.code : 'resolved'), [
    'scope_not_found',
    'scope_not_found',
    'scope_not_found'
  ])
})

test('list and acls answer scope_not_found by error_code on any status, and a missing key on delete is absent', async () => {
  for (const status of [400, 404]) {
    const api = createSecretScopesApi({
      token: async () => 'fake-token',
      host: () => 'https://workspace.invalid',
      fetchImpl: async () => new Response(JSON.stringify({ error_code: 'RESOURCE_DOES_NOT_EXIST', message: 'secret-canary' }), { status })
    })
    assert.equal(await api.remove('s', 'k'), 'absent')
    assert.equal(await api.deleteScope('s'), 'absent')
    await assert.rejects(api.put('s', 'k', Buffer.alloc(32)), (e: { code?: string; message: string }) => e.code === 'scope_not_found' && !/canary/.test(e.message))
  }
})

test('an unrelated 400 stays scope_bad_response', async () => {
  const api = createSecretScopesApi({
    token: async () => 'fake-token',
    host: () => 'https://workspace.invalid',
    fetchImpl: async () => new Response(JSON.stringify({ error_code: 'INVALID_PARAMETER_VALUE' }), { status: 400 })
  })
  await assert.rejects(api.list('s'), (e: { code?: string }) => e.code === 'scope_bad_response')
})
