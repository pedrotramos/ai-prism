// agents-t10 / D112: the A2A app credential is a Unity Catalog secret REFERENCE (catalog.schema.secret), read at call time by the app's own service
// principal through GET /api/2.1/unity-catalog/secrets/<ref>?include_value=true (the value is `effective_value`), never with a user's token, held in a
// short in-memory cache and never written anywhere. The UC API is a loopback stub here: no live call.
//   docs: https://docs.databricks.com/aws/en/security/secrets/unity-catalog-secrets
//
//   node --test server/domains/agents/a2aSecrets.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { a2aConfig } from './a2aGuard.ts'
import { createSecretReader, parseSecretRef, secretTtlMs } from './a2aSecrets.ts'
import { logger } from '../../log.ts'

const SP = ['sp', 'tok', Math.random().toString(36).slice(2), 'a'.repeat(12)].join('_')
const USER = ['user', 'tok', Math.random().toString(36).slice(2), 'b'.repeat(12)].join('_')
const VALUE = ['val', Math.random().toString(36).slice(2), 'c'.repeat(14)].join('_')
const REF = 'main.agents.crm_key'
const cfg = a2aConfig({ A2A_ALLOW_INSECURE_LOCAL: '1' })
const code = (c: string) => (e: unknown) => (e as { code?: string })?.code === c

async function uc() {
  const hits: { url: string; auth: string | undefined }[] = []
  const state = { status: 200, body: (ref: string): unknown => ({ name: 'crm_key', full_name: ref, effective_value: VALUE }), delay: 0 }
  const server = http.createServer((req, res) => {
    hits.push({ url: req.url ?? '', auth: req.headers.authorization })
    const send = () => {
      res.writeHead(state.status, { 'content-type': 'application/json' })
      const ref = decodeURIComponent((req.url ?? '').split('?')[0]!.split('/').pop() ?? '')
      res.end(JSON.stringify(state.status === 200 ? state.body(ref) : { error_code: 'X', message: `leak ${VALUE}` }))
    }
    state.delay ? setTimeout(send, state.delay) : send()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const host = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return { hits, state, host, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) }
}
const reader = (u: { host: string }, o: Record<string, unknown> = {}) => createSecretReader({ host: () => u.host, token: async () => SP, cfg, ...o })

test('a reference is three identifier parts: no wildcard, no path, no query', () => {
  assert.equal(parseSecretRef('main.agents.crm_key'), 'main.agents.crm_key')
  assert.equal(parseSecretRef('  main.agents.crm-key '), 'main.agents.crm-key')
  for (const bad of ['', 'a.b', 'a.b.c.d', 'a.b.*', '*.b.c', 'a..c', 'a.b.c d', '../x.y.z', 'a.b.c?include_value=false', 'a.b.c/../d', 'a.b.c#', 'a.b.%2e', null, undefined, 5, {}, 'x'.repeat(900)]) assert.equal(parseSecretRef(bad), null, String(bad))
})

test('the ttl is configurable but bounded', () => {
  assert.equal(secretTtlMs({}), 300_000)
  assert.equal(secretTtlMs({ A2A_SECRET_TTL_MS: '60000' }), 60_000)
  assert.equal(secretTtlMs({ A2A_SECRET_TTL_MS: '1' }), 10_000)
  assert.equal(secretTtlMs({ A2A_SECRET_TTL_MS: '99999999' }), 900_000)
  assert.equal(secretTtlMs({ A2A_SECRET_TTL_MS: 'abc' }), 300_000)
})

test('the read is GetSecret with include_value, as the app service principal (never a user token)', async () => {
  const u = await uc()
  try {
    assert.equal(await reader(u).read(REF), VALUE)
    assert.equal(u.hits.length, 1)
    assert.equal(u.hits[0]!.url, `/api/2.1/unity-catalog/secrets/${REF}?include_value=true`)
    assert.equal(u.hits[0]!.auth, `Bearer ${SP}`)
    assert.ok(!JSON.stringify(u.hits).includes(USER))
  } finally { await u.close() }
})

test('a cached value is served until the ttl, then re-read: rotation takes effect without a restart', async () => {
  const u = await uc()
  try {
    let t = 1_000
    let v = 'v1'
    u.state.body = (ref) => ({ full_name: ref, effective_value: v })
    const r = reader(u, { ttlMs: 60_000, now: () => t })
    assert.equal(await r.read(REF), 'v1')
    v = 'v2'
    t += 59_999
    assert.equal(await r.read(REF), 'v1', 'still inside the ttl')
    assert.equal(u.hits.length, 1)
    t += 2
    assert.equal(await r.read(REF), 'v2', 'past the ttl: a fresh read')
    assert.equal(u.hits.length, 2)
  } finally { await u.close() }
})

test('concurrent misses share one read (single-flight)', async () => {
  const u = await uc()
  try {
    u.state.delay = 40
    const r = reader(u)
    const all = await Promise.all(Array.from({ length: 8 }, () => r.read(REF)))
    assert.deepEqual(new Set(all), new Set([VALUE]))
    assert.equal(u.hits.length, 1)
  } finally { await u.close() }
})

test('invalidate drops one entry; the next read is fresh', async () => {
  const u = await uc()
  try {
    const r = reader(u)
    await r.read(REF)
    await r.read('main.agents.other')
    r.invalidate(REF)
    await r.read(REF)
    await r.read('main.agents.other')
    assert.equal(u.hits.length, 3)
  } finally { await u.close() }
})

test('UC answers become distinct codes, and no body text reaches the error', async () => {
  const u = await uc()
  try {
    for (const [status, expected] of [[404, 'secret_not_found'], [403, 'secret_forbidden'], [401, 'secret_unavailable'], [500, 'secret_unavailable']] as const) {
      u.state.status = status
      const e = (await reader(u).read(REF).catch((x) => x)) as Error & { code?: string }
      assert.equal(e.code, expected, String(status))
      assert.ok(!String(e.message).includes(VALUE) && !String(e.message).includes(REF) && !String(e.message).includes(SP), 'the error carries no value, ref or token')
    }
    u.state.status = 200
    for (const body of [{}, { effective_value: '' }, { effective_value: 5 }]) {
      u.state.body = () => body
      await assert.rejects(reader(u).read(REF), code('needs_secret'))
    }
  } finally { await u.close() }
})

test('a malformed reference is refused before any request; so is a missing token or host', async () => {
  const u = await uc()
  try {
    await assert.rejects(reader(u).read('a.b.*'), code('invalid_secret_ref'))
    await assert.rejects(createSecretReader({ host: () => u.host, token: async () => null, cfg }).read(REF), code('secret_unavailable'))
    await assert.rejects(createSecretReader({ host: () => null, token: async () => SP, cfg }).read(REF), code('secret_unavailable'))
    assert.equal(u.hits.length, 0)
  } finally { await u.close() }
})

test('when UC fails after the ttl the stale value is NOT extended: fail closed, and it is gone for good', async () => {
  const u = await uc()
  try {
    let t = 0
    const r = reader(u, { ttlMs: 10_000, now: () => t })
    assert.equal(await r.read(REF), VALUE)
    t += 10_001
    u.state.status = 500
    await assert.rejects(r.read(REF), code('secret_unavailable'))
    u.state.status = 200
    u.state.body = (ref) => ({ full_name: ref, effective_value: 'fresh' })
    assert.equal(await r.read(REF), 'fresh')
    assert.equal(u.hits.length, 3, 'a failure is not cached either')
  } finally { await u.close() }
})

test('check always reads fresh, returns no value, and leaves the cache alone', async () => {
  const u = await uc()
  try {
    const r = reader(u)
    await r.read(REF)
    assert.equal(await r.check(REF), undefined)
    assert.equal(u.hits.length, 2)
    u.state.status = 403
    await assert.rejects(r.check(REF), code('secret_forbidden'))
    u.state.status = 500
    assert.equal(await r.read(REF), VALUE, 'the cached value of a still-valid entry is unaffected by a failed check')
  } finally { await u.close() }
})

test('the cache is bounded', async () => {
  const u = await uc()
  try {
    const r = reader(u, { maxEntries: 3 })
    for (let i = 0; i < 6; i++) await r.read(`main.agents.s${i}`)
    assert.ok(r.size() <= 3)
  } finally { await u.close() }
})

test('the value never reaches a log line', async () => {
  const u = await uc()
  const lines: string[] = []
  const orig = { warn: logger.warn, info: logger.info, error: logger.error, debug: (logger as any).debug }
  for (const k of ['warn', 'info', 'error', 'debug'] as const) (logger as any)[k] = (...a: unknown[]) => lines.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '))
  try {
    const r = reader(u)
    await r.read(REF)
    u.state.status = 403
    await r.check(REF).catch(() => {})
    u.state.status = 404
    await r.check(REF).catch(() => {})
  } finally { Object.assign(logger, orig); await u.close() }
  const all = lines.join('\n')
  assert.ok(!all.includes(VALUE) && !all.includes(SP) && !all.includes(REF), all)
})
