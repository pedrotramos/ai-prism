// The offline gateway self-check (sched-g-t4, design §15.19.1): after a mint, `tools/list` on Genie One with the offline token tells whether the gateway MCP
// accepts the offline grant. Cached 24 h; never per user; the token goes only in the Authorization header and is never logged. Fakes only.
//   node --test server/domains/schedules/offlineGateway.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { createOfflineGateway } from './offlineGateway.ts'

const TOKEN = 'offline-token-' + 'Z'.repeat(20)
function harness(answers: (number | 'throw')[]) {
  const calls: { url: string; init: RequestInit }[] = []
  const lines: string[] = []
  let t = 1_000_000
  const g = createOfflineGateway({
    host: () => 'https://ws.example.com',
    now: () => t,
    log: { info: (m: string, f?: object) => void lines.push(m + JSON.stringify(f ?? {})), warn: (m: string, f?: object) => void lines.push(m + JSON.stringify(f ?? {})) },
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      const a = answers.shift() ?? 200
      if (a === 'throw') throw new Error(`boom ${TOKEN}`)
      return new Response('{}', { status: a })
    }) as never,
  })
  return { g, calls, lines, tick: (ms: number) => void (t += ms) }
}

test('unknown until checked; a 200 on tools/list is ok; the call is a POST to the Genie One service with the token in the Authorization header only', async () => {
  const h = harness([200])
  assert.equal(h.g.status(), 'unknown')
  assert.equal(await h.g.check(TOKEN), 'ok')
  assert.equal(h.g.status(), 'ok')
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0]!.url, 'https://ws.example.com/ai-gateway/mcp-services/system.ai.genie_one_mcp')
  assert.equal(h.calls[0]!.init.method, 'POST')
  assert.match(String(h.calls[0]!.init.body), /"tools\/list"/)
  assert.equal((h.calls[0]!.init.headers as Record<string, string>).authorization, `Bearer ${TOKEN}`)
  assert.ok(!h.calls[0]!.url.includes(TOKEN) && !String(h.calls[0]!.init.body).includes(TOKEN))
})

test('401 and 403 are denied; 5xx, a network error or a timeout leave the status as it was (not a verdict)', async () => {
  for (const code of [401, 403]) assert.equal(await harness([code]).g.check(TOKEN), 'denied')
  const h = harness([500, 'throw'])
  assert.equal(await h.g.check(TOKEN), 'unknown')
  assert.equal(await h.g.check(TOKEN), 'unknown')
  assert.ok(!h.lines.join('\n').includes(TOKEN), 'a failure never logs what was thrown')
})

test('a verdict is cached for 24 h (zero calls), then asked again; a not-a-verdict answer is asked again at the next mint', async () => {
  const h = harness([403, 200])
  await h.g.check(TOKEN)
  await h.g.check(TOKEN)
  assert.equal(h.calls.length, 1)
  h.tick(23 * 3600_000)
  await h.g.check(TOKEN)
  assert.equal(h.calls.length, 1)
  h.tick(2 * 3600_000)
  assert.equal(await h.g.check(TOKEN), 'ok')
  assert.equal(h.calls.length, 2)
  const f = harness([500, 200])
  await f.g.check(TOKEN)
  assert.equal(await f.g.check(TOKEN), 'ok')
})

test('concurrent checks share one call', async () => {
  const h = harness([200])
  await Promise.all([h.g.check(TOKEN), h.g.check(TOKEN), h.g.check(TOKEN)])
  assert.equal(h.calls.length, 1)
})
