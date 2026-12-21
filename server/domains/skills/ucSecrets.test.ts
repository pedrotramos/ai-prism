// The Unity Catalog secrets REST client of the key ring (sched-g-t1, design-schedules-jobs.md §15.15.4, F9, F10): the app reads and writes its
// own key secrets through the REST API with its OWN service principal token. A fake fetch stands in for the workspace; nothing real is called.
// Whatever the assumptions about the wire shape are (T0 Q-n, Q-o), they live in UC_SECRETS in server/domains/skills/ucSecrets.ts and are checked here as one block.
//   node --test server/domains/skills/ucSecrets.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

import { createUcSecretsApi, UcSecretsError, UC_SECRETS } from './ucSecrets.ts'

const HOST = 'https://ws.example.invalid'
const TOKEN = ['sp', 'token', 'abc123'].join('-')
const BODY_MARKER = 'BODY-MARKER-must-never-be-echoed'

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
    const text = r.text ?? JSON.stringify(r.json ?? {})
    return new Response(text, { status: r.status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { impl, calls }
}
const api = (f: ReturnType<typeof fakeFetch>, over: { token?: () => Promise<string | null> } = {}) =>
  createUcSecretsApi({ token: over.token ?? (async () => TOKEN), host: () => HOST, fetchImpl: f.impl, timeoutMs: 500 })

test('the assumptions about the wire are one block (T0 Q-n / Q-o) and name the REST path', () => {
  assert.equal(UC_SECRETS.path, '/api/2.1/unity-catalog/secrets')
  assert.ok(Array.isArray(UC_SECRETS.checkedByT0) && UC_SECRETS.checkedByT0.length >= 3)
})

test('list: GET with catalog_name and schema_name, the SP bearer, follows next_page_token, reads create_time as ms or ISO', async () => {
  const f = fakeFetch((c) =>
    c.url.includes('page_token=p2')
      ? { status: 200, json: { secrets: [{ name: 'b', create_time: '2026-12-01T00:00:00Z' }] } }
      : { status: 200, json: { secrets: [{ name: 'a', create_time: 1_700_000_000_000 }, { name: 'c' }], next_page_token: 'p2' } }
  )
  const out = await api(f).list('cat', 'sch')
  assert.deepEqual(out.map((e) => e.name), ['a', 'c', 'b'])
  assert.equal(out[0]!.createdAt?.getTime(), 1_700_000_000_000)
  assert.equal(out[1]!.createdAt, null)
  assert.equal(out[2]!.createdAt?.toISOString(), '2026-12-01T00:00:00.000Z')
  assert.equal(f.calls.length, 2)
  const u = new URL(f.calls[0]!.url)
  assert.equal(u.origin + u.pathname, HOST + UC_SECRETS.path)
  assert.equal(u.searchParams.get('catalog_name'), 'cat')
  assert.equal(u.searchParams.get('schema_name'), 'sch')
  assert.equal(f.calls[0]!.method, 'GET')
  assert.equal(f.calls[0]!.headers.authorization, `Bearer ${TOKEN}`)
})

test('getValue: GET <full name> with include_value=true and returns effective_value', async () => {
  const f = fakeFetch(() => ({ status: 200, json: { effective_value: 'VALUE-1' } }))
  assert.equal(await api(f).getValue('cat', 'sch', 'schedules_token_key_k1'), 'VALUE-1')
  const u = new URL(f.calls[0]!.url)
  assert.equal(decodeURIComponent(u.pathname), `${UC_SECRETS.path}/cat.sch.schedules_token_key_k1`)
  assert.equal(u.searchParams.get('include_value'), 'true')
})

test('create: POST name, catalog_name, schema_name, value, comment and an ISO expire_time; 409 is "exists", not an error', async () => {
  const f = fakeFetch((c) => ((c.body as { name: string }).name === 'dup' ? { status: 409, json: { error_code: 'RESOURCE_ALREADY_EXISTS', message: BODY_MARKER } } : { status: 200, json: {} }))
  const expireTime = new Date('2027-06-01T00:00:00Z')
  assert.equal(await api(f).create('cat', 'sch', 'new', 'VAL', { comment: 'AI Prism: do not edit', expireTime }), 'created')
  assert.deepEqual(f.calls[0]!.body, { name: 'new', catalog_name: 'cat', schema_name: 'sch', value: 'VAL', comment: 'AI Prism: do not edit', expire_time: '2027-06-01T00:00:00.000Z' })
  assert.equal(f.calls[0]!.method, 'POST')
  assert.equal(await api(f).create('cat', 'sch', 'dup', 'VAL', { comment: 'c', expireTime }), 'exists')
})

test('remove: DELETE <full name>; 404 is "absent"', async () => {
  const f = fakeFetch((c) => (c.url.endsWith('gone') ? { status: 404, json: { message: BODY_MARKER } } : { status: 200, json: {} }))
  assert.equal(await api(f).remove('cat', 'sch', 'here'), 'deleted')
  assert.equal(await api(f).remove('cat', 'sch', 'gone'), 'absent')
  assert.equal(f.calls[0]!.method, 'DELETE')
})

test('errors become fixed codes: 5xx, 429, a network error and a timeout are uc_unavailable; 401 and 403 are uc_forbidden; 404 is uc_not_found', async () => {
  const codeOf = async (h: Parameters<typeof fakeFetch>[0]) => {
    try {
      await api(fakeFetch(h)).list('cat', 'sch')
      return 'no error'
    } catch (e) {
      assert.ok(e instanceof UcSecretsError)
      return e.code
    }
  }
  for (const status of [500, 502, 503, 429]) assert.equal(await codeOf(() => ({ status })), 'uc_unavailable', String(status))
  assert.equal(await codeOf(() => new TypeError('fetch failed')), 'uc_unavailable')
  assert.equal(await codeOf(() => Object.assign(new Error('x'), { name: 'TimeoutError' })), 'uc_unavailable')
  assert.equal(await codeOf(() => ({ status: 401 })), 'uc_forbidden')
  assert.equal(await codeOf(() => ({ status: 403 })), 'uc_forbidden')
  assert.equal(await codeOf(() => ({ status: 404 })), 'uc_not_found')
  assert.equal(await codeOf(() => ({ status: 200, text: 'not json' })), 'uc_bad_response')
  assert.equal(await codeOf(() => ({ status: 200, json: { secrets: 'nope' } })), 'uc_bad_response')
})

test('no SP token is uc_unavailable and nothing is sent', async () => {
  const f = fakeFetch(() => ({ status: 200, json: {} }))
  await assert.rejects(api(f, { token: async () => null }).list('cat', 'sch'), { code: 'uc_unavailable' })
  assert.equal(f.calls.length, 0)
})

test('getValue without effective_value is uc_bad_response', async () => {
  await assert.rejects(api(fakeFetch(() => ({ status: 200, json: {} }))).getValue('cat', 'sch', 'k'), { code: 'uc_bad_response' })
})

test('an error never carries the response body, the token or the secret value', async () => {
  const f = fakeFetch(() => ({ status: 403, json: { message: BODY_MARKER, effective_value: 'LEAKED-VALUE' } }))
  for (const run of [() => api(f).list('cat', 'sch'), () => api(f).getValue('cat', 'sch', 'k'), () => api(f).create('cat', 'sch', 'k', 'SECRET-VALUE', { comment: 'c', expireTime: new Date() }), () => api(f).remove('cat', 'sch', 'k')]) {
    await assert.rejects(run(), (e: Error) => {
      const all = `${e.message}\n${e.stack}\n${JSON.stringify(e)}`
      for (const s of [BODY_MARKER, 'LEAKED-VALUE', 'SECRET-VALUE', TOKEN]) assert.equal(all.includes(s), false, s)
      return true
    })
  }
})

test('catalog, schema and name are checked before any call: no path injection', async () => {
  const f = fakeFetch(() => ({ status: 200, json: {} }))
  for (const bad of ['', '../x', 'a.b', 'a/b', 'a b', 'a?x=1', 'a%2fb']) {
    await assert.rejects(api(f).getValue('cat', 'sch', bad), { code: 'uc_bad_request' }, bad)
    await assert.rejects(api(f).remove(bad, 'sch', 'k'), { code: 'uc_bad_request' }, bad)
    await assert.rejects(api(f).list('cat', bad), { code: 'uc_bad_request' }, bad)
  }
  assert.equal(f.calls.length, 0)
})

test('r2/3 a create_time that is absent, empty, not a date or not finite is null (never "now", never "old")', async () => {
  const f = fakeFetch(() => ({ status: 200, json: { secrets: [{ name: 'a' }, { name: 'b', create_time: '' }, { name: 'c', create_time: 'garbage' }, { name: 'd', create_time: null }, { name: 'e', create_time: {} }, { name: 'f', create_time: 1e400 }] } }))
  const out = await api(f).list('cat', 'sch')
  assert.deepEqual(out.map((e) => e.createdAt), [null, null, null, null, null, null])
})
