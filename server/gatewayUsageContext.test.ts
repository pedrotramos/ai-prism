// sched-obs (2): EVERY call that reaches the AI Gateway carries `usage_context` (the cost dashboard scopes spend to AI Prism by usage_context['application']; a call without it
// shows up as `{}` in system.serving.endpoint_usage and drops out of the dashboard). Two nets: a SOURCE scan that fails when a gateway fetch is written without the tag, and a
// behavioural check per call site that was missing it (the model router and the intent router, the Unity agents `responses` hop).
//   node --test server/gatewayUsageContext.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SERVER = path.dirname(fileURLToPath(import.meta.url))
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n)
    if (n === 'node_modules' || n === 'fixtures' || n === 'migrations') return []
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|js|mjs)$/.test(n) && !/\.test\.|\.qa\.|\.lint\./.test(n) ? [p] : []
  })

// a fetch whose URL is a gateway MODEL call: serving-endpoints (not the /api/ control plane), ai-gateway/typesafe, the chat and invocation URL helpers
const GATEWAY_URL = /serving-endpoints\/(?!\$\{encodeURIComponent\(name\)\}`)|\/ai-gateway\/typesafe\/|chatUrl\(\)|invocationsUrl\(\)|'\/serving-endpoints\/responses'/
const TAGGED = /usage_context|withUsageContext|usageContext\(|fetchTagged|taggedBody/

test('sched-obs: every gateway model call in server/ is built with the usage_context tag', () => {
  const missing: string[] = []
  for (const file of walk(SERVER)) {
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, i) => {
      if (!/\bfetch(Impl)?\(|\bcall\(c, origin, 'POST'/.test(line)) return
      // the URL is on the call line or the one before it (a helper that returns it)
      const around = lines.slice(Math.max(0, i - 1), i + 1).join('\n')
      if (/\/api\/2\.|\/api\/2\.1|serving-endpoints`\s*,|serving-endpoints\$\{/.test(around) && !GATEWAY_URL.test(around)) return
      if (!GATEWAY_URL.test(around)) return
      // the body is built just before or inside the call; a call through a local `call(...)` helper is tagged where the helper posts (it must use fetchTagged)
      const body = /\bcall\(c, origin, 'POST'/.test(line) ? lines.join('\n').replace(/[^]*?const call = /, 'const call = ').slice(0, 900) : lines.slice(Math.max(0, i - 14), i + 14).join('\n')
      if (!TAGGED.test(body)) missing.push(`${path.relative(SERVER, file)}:${i + 1}`)
    })
  }
  assert.deepEqual(missing, [], 'a gateway call without usage_context drops out of the cost dashboard')
})

test('sched-obs: the guard bites: an untagged gateway fetch is flagged, a tagged one is not', () => {
  const bad = ["const res = await fetch(`${host()}/ai-gateway/typesafe/v1/systemone`, {", "  body: JSON.stringify({ model }),", '})']
  const good = ["const res = await fetch(`${host()}/ai-gateway/typesafe/v1/systemone`, {", "  body: JSON.stringify(withUsageContext({ model })),", '})']
  const flagged = (src: string[]) => GATEWAY_URL.test(src[0]!) && !TAGGED.test(src.join('\n'))
  assert.equal(flagged(bad), true)
  assert.equal(flagged(good), false)
})

// ---- behavioural: what each site really sends -----------------------------------------------------------------------------------------------------------
function stubFetch(answer: () => Response) {
  const bodies: Array<Record<string, unknown>> = []
  const real = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    if (typeof init?.body === 'string') bodies.push(JSON.parse(init.body))
    return answer()
  }) as typeof fetch
  return { bodies, restore: () => void (globalThis.fetch = real) }
}
const OK = () => new Response(JSON.stringify({ answers: { a: { noul: 0.1 } }, usage: {}, model: 'm' }), { status: 200 })
process.env.DATABRICKS_HOST ||= 'https://dbc-test.cloud.databricks.com'

test('sched-obs: the model router / system one request carries usage_context.application = ai-prism', async () => {
  const { systemOneRequest, resetSystemOneForTests } = await import('./systemOne.ts')
  resetSystemOneForTests()
  const f = stubFetch(OK)
  try {
    await systemOneRequest('tok', 'system.ai.some-model', { s: 1 }, { q: 1 })
    assert.equal(f.bodies.length, 1)
    assert.equal((f.bodies[0]!.usage_context as Record<string, string>)?.application, 'ai-prism')
  } finally {
    f.restore()
  }
})

test('sched-obs: the intent router (OpenJev) request carries usage_context.application = ai-prism', async () => {
  const { classifyIntentOpenJev, resetIntentRouterForTests } = await import('./intentRouter.ts')
  resetIntentRouterForTests()
  const f = stubFetch(OK)
  try {
    await classifyIntentOpenJev('tok', 'make a deck', { model: 'system.ai.openjev-qwen35-4b' } as never)
    assert.ok(f.bodies.length >= 1)
    assert.equal((f.bodies[0]!.usage_context as Record<string, string>)?.application, 'ai-prism')
  } finally {
    f.restore()
  }
})

test('sched-obs: a gateway that rejects the tag (400) is retried ONCE without it: the call still works, only its tag is lost', async () => {
  const { fetchTagged } = await import('./llm.ts')
  const seen: Array<Record<string, unknown>> = []
  const impl = (async (_u: unknown, init?: { body?: unknown }) => {
    const b = JSON.parse(String(init?.body))
    seen.push(b)
    return 'usage_context' in b ? new Response('{"error":"unknown field usage_context"}', { status: 400 }) : new Response('{}', { status: 200 })
  }) as typeof fetch
  const res = await fetchTagged('https://x.test/y', { method: 'POST', headers: {} }, { model: 'm' }, impl)
  assert.equal(res.status, 200)
  assert.equal(seen.length, 2)
  assert.equal((seen[0]!.usage_context as Record<string, string>).application, 'ai-prism')
  assert.ok(!('usage_context' in seen[1]!))
})
