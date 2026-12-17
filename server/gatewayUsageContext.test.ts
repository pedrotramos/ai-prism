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

// STRUCTURAL guard. A file that knows a gateway/serving MODEL path (the typesafe routers, chat/completions, embeddings, responses, invocations, or a URL helper for them) may only
// reach it through fetchTagged (server/llm.ts), which adds usage_context. Any other fetch in such a file fails, whatever the URL variable is called or where it is declared
// (an alias two lines above the call used to slip through a window check). Control-plane GETs (`/api/2.x/serving-endpoints` lists) are the only allowlisted raw fetches.
const GATEWAY_MARKER = /\/ai-gateway\/typesafe\/|\/serving-endpoints\/(?:chat\/completions|embeddings|responses)|\/invocations\b|\bchatUrl\b|\binvocationsUrl\b|\bgatewayUrl\b/
const RAW_FETCH = /(?<![.\w])(?:fetch|fetchImpl|doFetch)\(/g
/** raw (untagged) fetches allowed in a gateway-aware file: file -> how many, and why */
const ALLOWED_RAW: Record<string, { count: number; why: string }> = {
  'agents/unitySource.ts': { count: 1, why: 'the GET of the control plane (/api/2.0/serving-endpoints list and get): not a model call' },
}
const code = (text: string) =>
  text
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .join('\n')

export function untaggedGatewayFetches(files: Array<{ name: string; text: string }>): string[] {
  const bad: string[] = []
  for (const f of files) {
    const src = code(f.text)
    if (!GATEWAY_MARKER.test(src)) continue
    const raw = (src.match(RAW_FETCH) ?? []).length
    const allowed = ALLOWED_RAW[f.name]?.count ?? 0
    if (raw > allowed) bad.push(`${f.name}: ${raw} raw fetch call(s), ${allowed} allowed: send gateway calls through fetchTagged`)
  }
  return bad
}

test('sched-obs: every gateway model call in server/ goes through fetchTagged (structural, not a text window)', () => {
  const files = walk(SERVER).map((f) => ({ name: path.relative(SERVER, f), text: readFileSync(f, 'utf8') }))
  assert.deepEqual(untaggedGatewayFetches(files), [], 'a gateway call outside fetchTagged drops out of the cost dashboard')
  for (const [file, a] of Object.entries(ALLOWED_RAW)) {
    const f = files.find((x) => x.name === file)
    assert.ok(f, `${file} (allowlisted: ${a.why}) still exists`)
    assert.equal((code(f!.text).match(RAW_FETCH) ?? []).length, a.count, `${file}: the allowlist is exact, so a new raw fetch cannot hide behind it`)
  }
})

test('sched-obs: the guard bites on the alias QA found: the URL declared apart from the call, whatever its name', () => {
  const alias = [
    'const gatewayUrl = `${host()}/ai-gateway/typesafe/v1/systemone`',
    'const init = { body: JSON.stringify({ model }) }',
    '',
    'const response = await fetch(gatewayUrl, init)',
  ].join('\n')
  assert.equal(untaggedGatewayFetches([{ name: 'x.ts', text: alias }]).length, 1)
  const renamed = alias.replaceAll('gatewayUrl', 'target').replace('target = `', 'target = `') // a name no marker knows
  assert.equal(untaggedGatewayFetches([{ name: 'x.ts', text: renamed }]).length, 1, 'the path text is the marker, not the variable name')
  const viaHelper = ['const u = chatUrl()', 'const r = await fetchImpl(u, { method: "POST" })'].join('\n')
  assert.equal(untaggedGatewayFetches([{ name: 'y.ts', text: viaHelper }]).length, 1)
  const tagged = ['const target = `${host()}/ai-gateway/typesafe/v1/systemone`', 'const r = await fetchTagged(target, init, { model })'].join('\n')
  assert.deepEqual(untaggedGatewayFetches([{ name: 'z.ts', text: tagged }]), [])
  const control = ['const r = await fetch(`${host()}/api/2.0/serving-endpoints`, { headers })'].join('\n')
  assert.deepEqual(untaggedGatewayFetches([{ name: 'w.ts', text: control }]), [], 'a file with no gateway MODEL path is not a gateway caller')
  const commentOnly = ['// POST /ai-gateway/typesafe/v1/systemone (documented here)', 'const r = await fetch(url)'].join('\n')
  assert.deepEqual(untaggedGatewayFetches([{ name: 'v.ts', text: commentOnly }]), [], 'a path in a comment is not a marker')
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
