// The workspace secrets REST client of the secret-scope key backend (sched-k-secret-scope, design-schedules-jobs.md §15.20.1, §15.20.4): the app SP creates and
// uses its OWN scope over /api/2.0/secrets/*. A fake fetch stands in for the workspace; nothing real is called. Every assumption about the wire is in
// SECRET_SCOPES (checkedByT0), and an error is a FIXED CODE: never the response body, the value, the token, the URL or the request body.
//   node --test server/secretScopes.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

import { createSecretScopesApi, SecretScopesError, SECRET_SCOPES } from './secretScopes.ts'

const HOST = 'https://ws.example.invalid'
const TOKEN = ['sp', 'token', 'abc123'].join('-')
const BODY_MARKER = 'BODY-MARKER-must-never-be-echoed'
const SCOPE = 'aiprism-ai-prism-schedule-keys'

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown }
function fakeFetch(handler: (c: Call) => { status: number; json?: unknown; text?: string } | Error) {
  const calls: Call[] = []
  const impl = (async (url: string | URL, init: RequestInit = {}) => {
    const call: Call = {
      url: String(url),
      method: String(init.method ?? 'GET'),
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    }
    calls.push(call)
    const r = handler(call)
    if (r instanceof Error) throw r
    return new Response(r.text ?? JSON.stringify(r.json ?? {}), { status: r.status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { impl, calls }
}
const api = (f: ReturnType<typeof fakeFetch>, over: { token?: () => Promise<string | null> } = {}) =>
  createSecretScopesApi({ token: over.token ?? (async () => TOKEN), host: () => HOST, fetchImpl: f.impl, timeoutMs: 500 })
const path = (c: Call) => new URL(c.url).pathname

test('the assumptions about the wire are one block (T0 P2, P3) and name the REST path', () => {
  assert.equal(SECRET_SCOPES.path, '/api/2.0/secrets')
  assert.ok(SECRET_SCOPES.checkedByT0.length >= 4)
})

test('createScope: POST scopes/create with the scope ONLY (no initial_manage_principal: MANAGE goes to the caller); 400 RESOURCE_ALREADY_EXISTS is "exists"', async () => {
  const f = fakeFetch((c) => ((c.body as { scope: string }).scope === 'taken' ? { status: 400, json: { error_code: 'RESOURCE_ALREADY_EXISTS', message: BODY_MARKER } } : { status: 200, json: {} }))
  assert.equal(await api(f).createScope(SCOPE), 'created')
  assert.deepEqual(f.calls[0]!.body, { scope: SCOPE })
  assert.equal(path(f.calls[0]!), '/api/2.0/secrets/scopes/create')
  assert.equal(f.calls[0]!.method, 'POST')
  assert.equal(f.calls[0]!.headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(await api(f).createScope('taken'), 'exists')
})

test('deleteScope: POST scopes/delete; RESOURCE_DOES_NOT_EXIST is "absent"', async () => {
  const f = fakeFetch((c) => ((c.body as { scope: string }).scope === 'gone' ? { status: 404, json: { error_code: 'RESOURCE_DOES_NOT_EXIST', message: BODY_MARKER } } : { status: 200, json: {} }))
  assert.equal(await api(f).deleteScope(SCOPE), 'deleted')
  assert.equal(path(f.calls[0]!), '/api/2.0/secrets/scopes/delete')
  assert.equal(await api(f).deleteScope('gone'), 'absent')
})

test('list: GET secrets/list?scope, metadata only; last_updated_timestamp (ms) is the date, an empty scope has no "secrets" key', async () => {
  const f = fakeFetch((c) => (new URL(c.url).searchParams.get('scope') === 'empty' ? { status: 200, json: {} } : { status: 200, json: { secrets: [{ key: 'a', last_updated_timestamp: 1_700_000_000_000 }, { key: 'b' }] } }))
  const out = await api(f).list(SCOPE)
  assert.deepEqual(out.map((e) => e.key), ['a', 'b'])
  assert.equal(out[0]!.updatedAt?.getTime(), 1_700_000_000_000)
  assert.equal(out[1]!.updatedAt, null)
  assert.equal(path(f.calls[0]!), '/api/2.0/secrets/list')
  assert.deepEqual(await api(f).list('empty'), [])
})

test('getValue: GET secrets/get?scope&key returns the base64 value; a missing value is scope_bad_response', async () => {
  const f = fakeFetch((c) => (new URL(c.url).searchParams.get('key') === 'novalue' ? { status: 200, json: { key: 'novalue' } } : { status: 200, json: { key: 'k', value: 'VALUE-1' } }))
  assert.equal(await api(f).getValue(SCOPE, 'schedules_token_key_k1_aaaaaaaaaaaa'), 'VALUE-1')
  const u = new URL(f.calls[0]!.url)
  assert.equal(u.pathname, '/api/2.0/secrets/get')
  assert.deepEqual([u.searchParams.get('scope'), u.searchParams.get('key')], [SCOPE, 'schedules_token_key_k1_aaaaaaaaaaaa'])
  await assert.rejects(api(f).getValue(SCOPE, 'novalue'), { code: 'scope_bad_response' })
})

test('put sends the 32 raw bytes as bytes_value (base64), never string_value (the audit lists string_value among the params: P3)', async () => {
  const f = fakeFetch(() => ({ status: 200, json: {} }))
  const bytes = Buffer.alloc(32, 7)
  await api(f).put(SCOPE, 'schedules_token_key_k1_0123456789ab', bytes)
  assert.equal(path(f.calls[0]!), '/api/2.0/secrets/put')
  assert.deepEqual(f.calls[0]!.body, { scope: SCOPE, key: 'schedules_token_key_k1_0123456789ab', bytes_value: bytes.toString('base64') })
  assert.equal('string_value' in (f.calls[0]!.body as object), false)
})

test('remove: POST secrets/delete; RESOURCE_DOES_NOT_EXIST is "absent"', async () => {
  const f = fakeFetch((c) => ((c.body as { key: string }).key === 'gone' ? { status: 404, json: { error_code: 'RESOURCE_DOES_NOT_EXIST' } } : { status: 200, json: {} }))
  assert.equal(await api(f).remove(SCOPE, 'here'), 'deleted')
  assert.equal(await api(f).remove(SCOPE, 'gone'), 'absent')
  assert.equal(path(f.calls[0]!), '/api/2.0/secrets/delete')
})

test('listAcls: GET acls/list?scope returns {principal, permission}; entries without both are scope_bad_response', async () => {
  const f = fakeFetch((c) => (new URL(c.url).searchParams.get('scope') === 'bad' ? { status: 200, json: { items: [{ principal: 'x' }] } } : { status: 200, json: { items: [{ principal: 'sp-app-0000', permission: 'MANAGE' }, { principal: 'users', permission: 'READ' }] } }))
  assert.deepEqual(await api(f).listAcls(SCOPE), [{ principal: 'sp-app-0000', permission: 'MANAGE' }, { principal: 'users', permission: 'READ' }])
  assert.equal(path(f.calls[0]!), '/api/2.0/secrets/acls/list')
  await assert.rejects(api(f).listAcls('bad'), { code: 'scope_bad_response' })
})

test('errors become fixed codes: 5xx, 429, a network error and a timeout are scope_unavailable; 401 and 403 are scope_forbidden; 404 is scope_not_found; junk is scope_bad_response', async () => {
  const codeOf = async (h: Parameters<typeof fakeFetch>[0]) => {
    try {
      await api(fakeFetch(h)).list(SCOPE)
      return 'no error'
    } catch (e) {
      assert.ok(e instanceof SecretScopesError)
      return e.code
    }
  }
  for (const status of [500, 502, 503, 429]) assert.equal(await codeOf(() => ({ status })), 'scope_unavailable', String(status))
  assert.equal(await codeOf(() => new TypeError('fetch failed')), 'scope_unavailable')
  assert.equal(await codeOf(() => Object.assign(new Error('x'), { name: 'TimeoutError' })), 'scope_unavailable')
  assert.equal(await codeOf(() => ({ status: 401 })), 'scope_forbidden')
  assert.equal(await codeOf(() => ({ status: 403 })), 'scope_forbidden')
  assert.equal(await codeOf(() => ({ status: 404, json: { error_code: 'RESOURCE_DOES_NOT_EXIST' } })), 'scope_not_found')
  assert.equal(await codeOf(() => ({ status: 200, text: 'not json' })), 'scope_bad_response')
  assert.equal(await codeOf(() => ({ status: 200, json: { secrets: 'nope' } })), 'scope_bad_response')
  assert.equal(await codeOf(() => ({ status: 400, json: { error_code: 'INVALID_PARAMETER_VALUE' } })), 'scope_bad_response')
})

test('no SP token is scope_unavailable and nothing is sent', async () => {
  const f = fakeFetch(() => ({ status: 200, json: {} }))
  await assert.rejects(api(f, { token: async () => null }).list(SCOPE), { code: 'scope_unavailable' })
  await assert.rejects(api(f, { token: async () => Promise.reject(new Error('boom')) }).list(SCOPE), { code: 'scope_unavailable' })
  assert.equal(f.calls.length, 0)
})

test('an error never carries the response body, the token, the value, the URL or the request body (every verb)', async () => {
  const f = fakeFetch(() => ({ status: 403, json: { message: BODY_MARKER, value: 'LEAKED-VALUE', error_code: 'PERMISSION_DENIED' } }))
  const secret = Buffer.alloc(32, 9)
  for (const run of [
    () => api(f).createScope(SCOPE),
    () => api(f).deleteScope(SCOPE),
    () => api(f).list(SCOPE),
    () => api(f).getValue(SCOPE, 'k1'),
    () => api(f).put(SCOPE, 'k1', secret),
    () => api(f).remove(SCOPE, 'k1'),
    () => api(f).listAcls(SCOPE)
  ]) {
    await assert.rejects(run(), (e: Error) => {
      const all = `${e.message}\n${e.stack}\n${JSON.stringify(e)}`
      for (const s of [BODY_MARKER, 'LEAKED-VALUE', TOKEN, secret.toString('base64'), HOST, '/api/2.0/secrets', SCOPE]) assert.equal(all.includes(s), false, s)
      return true
    })
  }
})

test('scope and key are checked before any call: no path or query injection', async () => {
  const f = fakeFetch(() => ({ status: 200, json: {} }))
  for (const bad of ['', '../x', 'a/b', 'a b', 'a?x=1', 'a&b=1', 'a%2fb', 'x'.repeat(129), 'a\nb']) {
    await assert.rejects(api(f).list(bad), { code: 'scope_bad_request' }, bad)
    await assert.rejects(api(f).createScope(bad), { code: 'scope_bad_request' }, bad)
    await assert.rejects(api(f).getValue(SCOPE, bad), { code: 'scope_bad_request' }, bad)
    await assert.rejects(api(f).remove(SCOPE, bad), { code: 'scope_bad_request' }, bad)
  }
  await assert.rejects(api(f).put(SCOPE, 'k1', Buffer.alloc(31)), { code: 'scope_bad_request' }, 'a key is exactly 32 bytes')
  assert.equal(f.calls.length, 0)
})
