import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { setLogWriter } from './log.ts'

process.env.APPKIT_BOOT = '1'
process.env.NODE_TEST_CONTEXT = '1'
process.env.DATABRICKS_APP_NAME = 'qa-sec-e-r1'
process.env.AGENTS_ENABLED = '1'
process.env.IDENTITY_BINDING = 'enforce'
process.env.RATE_LIMIT_API_PER_MIN = '10000'
process.env.EVENTS_PUSH = '0'
delete process.env.LOCAL_DEV_MODE
delete process.env.LOCAL_DEV_IDENTITY

const VERIFIED_TOKEN = 'qa-verified-r1-token'
const MISMATCH_TOKEN = 'qa-mismatch-r1-token'
const VERIFIED_EMAIL = 'qa-verified@example.test'
let scimDown = true
let streamClosed = false
const logLines: string[] = []
const restoreLogWriter = setLogWriter((line) => logLines.push(line))

const scim = http.createServer((req, res) => {
  if (scimDown) {
    res.statusCode = 503
    return void res.end('unavailable')
  }
  const token = String(req.headers.authorization || '').replace(/^Bearer /, '')
  if (token === VERIFIED_TOKEN || token === MISMATCH_TOKEN) {
    const userName = token === VERIFIED_TOKEN ? VERIFIED_EMAIL : 'different@example.test'
    res.setHeader('content-type', 'application/json')
    return void res.end(JSON.stringify({ userName, emails: [{ value: userName }] }))
  }
  res.statusCode = 401
  res.end('{}')
})
await new Promise<void>((resolve) => scim.listen(0, '127.0.0.1', resolve))
process.env.DATABRICKS_HOST = `http://127.0.0.1:${(scim.address() as import('node:net').AddressInfo).port}`

const { buildApp } = await import('./app.ts')
const app = buildApp()
const { auth } = await import('./middleware/auth.ts')
const write = (_req: import('express').Request, res: import('express').Response) => res.status(200).end()
app.post('/__qa/identity-write', auth, write)
app.put('/__qa/identity-write', auth, write)
app.patch('/__qa/identity-write', auth, write)
app.delete('/__qa/identity-write', auth, write)
app.get('/__qa/identity-read', auth, (_req: import('express').Request, res: import('express').Response) => res.status(200).json({ ok: true }))
app.get('/__qa/identity-stream', auth, (_req: import('express').Request, res: import('express').Response) => {
  res.on('close', () => { streamClosed = true })
  res.status(200).set('Content-Type', 'text/event-stream')
  res.flushHeaders()
  res.write('data: open\n\n')
})
const server = app.listen(0, '127.0.0.1')
await new Promise<void>((resolve) => server.once('listening', resolve))
const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`
let requestNumber = 0

const adminRegistrations = readFileSync(new URL('../tests/fixtures/routeTable.snapshot.txt', import.meta.url), 'utf8')
  .split('\n')
  .flatMap((line) => {
    const match = line.match(/ROUTE (GET|POST|PUT|PATCH|DELETE) (\/\S+) \[([^\]]*requireAdmin[^\]]*)\]/)
    return match ? [{ method: match[1]!, path: match[2]! }] : []
  })
const adminPaths = [...new Set(adminRegistrations.map(({ path }) => path))]
const requestTokens: string[] = []

after(async () => {
  await Promise.all([
    new Promise<void>((resolve, reject) => server.close((error?: Error) => error ? reject(error) : resolve())),
    new Promise<void>((resolve, reject) => scim.close((error?: Error) => error ? reject(error) : resolve())),
  ])
  setLogWriter(restoreLogWriter)
})

async function requestWithToken(method: string, path: string, token: string, headers: Record<string, string> = {}) {
  requestNumber += 1
  requestTokens.push(token)
  return fetch(`${base}${path}`, {
    method,
    headers: {
      'x-forwarded-email': `qa${requestNumber}@example.com`,
      'x-forwarded-access-token': token,
      ...headers,
    },
  })
}

function concretePath(path: string): string {
  return path.replace(/:([^/]+)/g, (_match, name: string) => name === 'id' || name === 'messageId' ? '1' : 'qa-r1')
}

test('SCIM outage refuses each write method with the retry contract', async () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const response = await requestWithToken(method, '/__qa/identity-write', `qa-${method}-sentinel`)
    assert.equal(response.status, 503, method)
    assert.equal(response.headers.get('retry-after'), '30', method)
    const body = await response.json() as { code?: string }
    assert.equal(body.code, 'identity_unverified', method)
  }
})

test('SCIM outage returns 503 on every route-table admin registration', async () => {
  assert.equal(adminRegistrations.length, 81)
  const failures: string[] = []
  for (const { method, path } of adminRegistrations) {
    const response = await requestWithToken(method, concretePath(path), 'qa-admin-matrix-sentinel')
    if (response.status !== 503) failures.push(`${method} ${path} -> ${response.status}`)
    else {
      assert.equal(response.headers.get('retry-after'), '30', `${method} ${path}`)
      const body = await response.json() as { code?: string }
      assert.equal(body.code, 'identity_unverified', `${method} ${path}`)
    }
  }
  assert.deepEqual(failures, [])
})

test('SCIM outage refuses feature-gated admin GETs before the feature gate responds', async () => {
  process.env.AGENTS_ENABLED = '0'
  try {
    const failures: string[] = []
    for (const path of ['/api/admin/agents', '/api/admin/agents/settings']) {
      const response = await requestWithToken('GET', path, 'qa-admin-feature-gate-sentinel')
      if (response.status !== 503) failures.push(`${path} -> ${response.status}`)
      else {
        assert.equal(response.headers.get('retry-after'), '30', path)
        const body = await response.json() as { code?: string }
        assert.equal(body.code, 'identity_unverified', path)
      }
    }
    assert.deepEqual(failures, [])
  } finally {
    process.env.AGENTS_ENABLED = '1'
  }
})

test('SCIM outage returns 503 for OPTIONS on every admin path', async () => {
  const failures: string[] = []
  for (const path of adminPaths) {
    const response = await requestWithToken('OPTIONS', concretePath(path), 'qa-admin-options-sentinel')
    if (response.status !== 503) failures.push(`${path} -> ${response.status}`)
  }
  assert.deepEqual(failures, [])
})

test('SCIM outage returns 503 for HEAD aliases of every admin GET registration', async () => {
  const failures: string[] = []
  for (const { path } of adminRegistrations.filter(({ method }) => method === 'GET')) {
    const response = await requestWithToken('HEAD', concretePath(path), 'qa-admin-head-sentinel')
    if (response.status !== 503) failures.push(`${path} -> ${response.status}`)
    else assert.equal(response.headers.get('retry-after'), '30', `HEAD ${path}`)
  }
  assert.deepEqual(failures, [])
})

test('ordinary GET stays available, logs a warning, and never logs the token', async () => {
  const sentinel = 'qa-sentinel-token-secret-r1'
  const response = await requestWithToken('GET', '/api/me', sentinel)
  assert.equal(response.status, 200)
  const models = await requestWithToken('GET', '/api/models', 'qa-model-read-sentinel')
  assert.equal(models.status, 200)
  const logs = logLines.join('\n')
  assert.match(logs, /identity-binding:.*allowing a read-only request/)
  assert.equal(logs.includes(sentinel), false)
})

test('method-override conventions are ignored because the app has no override middleware', async () => {
  const headerOverride = await requestWithToken('GET', '/__qa/identity-read', 'qa-method-override-header', {
    'x-http-method-override': 'DELETE',
  })
  assert.equal(headerOverride.status, 200)
  const queryOverride = await requestWithToken('GET', '/__qa/identity-read?_method=DELETE', 'qa-method-override-query')
  assert.equal(queryOverride.status, 200)
})

test('verified identity passes and a definitive mismatch remains refused', async () => {
  scimDown = false
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const verified = await requestWithToken(method, '/__qa/identity-write', VERIFIED_TOKEN, {
      'x-forwarded-email': VERIFIED_EMAIL,
    })
    assert.equal(verified.status, 200, method)
  }
  const mismatch = await requestWithToken('POST', '/__qa/identity-write', MISMATCH_TOKEN, {
    'x-forwarded-email': VERIFIED_EMAIL,
  })
  assert.equal(mismatch.status, 401)
  const body = await mismatch.json() as { code?: string }
  assert.equal(body.code, 'identity_mismatch')
  scimDown = true
})

test('warn/observe mode keeps allowing unverified writes', async () => {
  process.env.IDENTITY_BINDING = 'warn'
  try {
    const response = await requestWithToken('POST', '/__qa/identity-write', 'qa-warn-mode-sentinel')
    assert.equal(response.status, 200)
  } finally {
    process.env.IDENTITY_BINDING = 'enforce'
  }
})

test('a refused write does not close an already-open stream', async () => {
  streamClosed = false
  const response = await requestWithToken('GET', '/__qa/identity-stream', 'qa-stream-sentinel')
  const reader = response.body?.getReader()
  assert.ok(reader)
  try {
    assert.equal(response.status, 200)
    await reader.read()
    const writeResponse = await requestWithToken('POST', '/__qa/identity-write', 'qa-stream-write-sentinel')
    assert.equal(writeResponse.status, 503)
    assert.equal(streamClosed, false)
  } finally {
    await reader.cancel()
  }
})

test('no request token is present in warning log output', () => {
  const logs = logLines.join('\n')
  for (const token of new Set(requestTokens)) assert.equal(logs.includes(token), false)
})
