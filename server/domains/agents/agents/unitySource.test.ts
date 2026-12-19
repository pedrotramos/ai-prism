// agents-t9: the Unity Gateway source of the agent catalog (design-agents §8 T9, D3). Serving agents are listed and invoked with the CALLER's OBO token
// (the platform enforces CAN_QUERY with it); a 403 hides the card for that user for 10 minutes; UC agent services show nothing in 2.0.0.
// Run against the fake workspace in tests/helpers/ucFake.mjs (no live calls).
//   node --test server/domains/agents/agents/unitySource.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createUnitySource, AGENT_TASK_PREFIXES, UNITY_LIST_TIMEOUT_MS, UNITY_HIDE_MS, isUnityAgentTask } from './unitySource.ts'
import { AGENT_LIST_BUDGET_MS, createAgentRegistry } from './sources.ts'
import type { UserCtx } from './sources.ts'
import { setLogWriter } from '../../../log.ts'
import { startUcFake } from '../../../../tests/helpers/ucFake.mjs'

const A = 'a@example.invalid'
const B = 'b@example.invalid'
const TOKENS = { 'obo-a': A, 'obo-b': B }
const ctxOf = (email: string, lang: UserCtx['lang'] = 'pt'): UserCtx => ({ email, groups: [], token: email === A ? 'obo-a' : 'obo-b', isAdmin: false, lang })
const callOpts = (over: Record<string, unknown> = {}) => ({ signal: new AbortController().signal, deadline: Date.now() + 60_000, sessionId: null, onProgress: () => {}, ...over })
const KEY = 'unity:serving:support-agent' as const

async function setup(endpointsOver: ({ name: string } & Record<string, any>)[] = [], fakeOver: Record<string, unknown> = {}, srcOver: Record<string, unknown> = {}) {
  const fake = await startUcFake({
    tokens: TOKENS,
    endpoints: [
      { name: 'support-agent', task: 'agent/v1/responses', description: 'Answers support questions.\nSecond line', can: [A, B], canQuery: [A, B], reply: ['Hel', 'lo'] },
      { name: 'plain-chat', task: 'llm/v1/chat', can: [A, B] },
      { name: 'custom-model', task: null, can: [A, B] },
      { name: 'only-a-agent', task: 'agent/v2/chat', can: [A], canQuery: [A] },
      ...endpointsOver,
    ],
    ...fakeOver,
  })
  let clock = 1_000_000
  const source = createUnitySource({ baseUrl: fake.baseUrl, now: () => clock, ...srcOver })
  return { fake, source, tick: (ms: number) => (clock += ms) }
}

test('the agent predicate is a small documented table: agent/* tasks only', () => {
  assert.ok(AGENT_TASK_PREFIXES.length >= 2 && AGENT_TASK_PREFIXES.length <= 6)
  for (const t of ['agent/v1/responses', 'agent/v2/chat', 'agent/v1/chat']) assert.equal(isUnityAgentTask(t), true, t)
  for (const t of ['llm/v1/chat', 'llm/v1/embeddings', 'llm/v1/systemone', null, undefined, '', 42, 'agentx/v1']) assert.equal(isUnityAgentTask(t as never), false, String(t))
})

test('list: only agent endpoints, as cards of the unity source, with the caller\'s token and nothing else', async () => {
  const s = await setup()
  try {
    const cards = await s.source.list(ctxOf(A))
    assert.deepEqual(cards.map((c) => c.key).sort(), ['unity:serving:only-a-agent', KEY])
    const c = cards.find((x) => x.key === KEY)!
    assert.equal(c.source, 'unity')
    assert.equal(c.subtype, 'serving')
    assert.equal(c.state, 'ready')
    assert.equal(c.access, 'user')
    assert.equal(c.runsAs, 'invoker')
    assert.equal(c.streaming, true)
    assert.equal(c.ownerLabel, undefined, 'the creator of an endpoint is never shown')
    assert.equal(c.description, 'Answers support questions. Second line')
    assert.match(c.toolName, /^agent_u_/)
    assert.ok(s.fake.requests.length > 0 && s.fake.requests.every((r: { bearer: string }) => r.bearer === 'obo-a'))
  } finally {
    await s.fake.close()
  }
})

test('list: the platform hides an endpoint the user cannot see, and the two users never share a result', async () => {
  const s = await setup()
  try {
    assert.deepEqual((await s.source.list(ctxOf(B))).map((c) => c.key), [KEY])
    assert.equal((await s.source.list(ctxOf(A))).length, 2)
    assert.ok(s.fake.requests.every((r: { bearer: string }) => r.bearer === 'obo-a' || r.bearer === 'obo-b'))
  } finally {
    await s.fake.close()
  }
})

test('list: an endpoint that is not READY is a card in state unavailable; a long description is cut to 300 characters', async () => {
  const s = await setup([{ name: 'cold-agent', task: 'agent/v1/responses', description: 'x'.repeat(900), ready: false, can: [A] }])
  try {
    const cold = (await s.source.list(ctxOf(A))).find((c) => c.key === 'unity:serving:cold-agent')!
    assert.equal(cold.state, 'unavailable')
    assert.equal(cold.description.length, 300)
  } finally {
    await s.fake.close()
  }
})

test('list without a token asks nothing and offers nothing (the SP or app token is never a substitute)', async () => {
  const s = await setup()
  try {
    assert.deepEqual(await s.source.list({ ...ctxOf(A), token: '' }), [])
    assert.equal(s.fake.requests.length, 0)
  } finally {
    await s.fake.close()
  }
})

test('list fails within the catalog budget when the workspace hangs, and a 5xx is an error, never a partial list', async () => {
  assert.ok(UNITY_LIST_TIMEOUT_MS < AGENT_LIST_BUDGET_MS, 'the source gives up before the registry\'s 4 s budget')
  const hang = await setup([], { listHang: true }, { listTimeoutMs: 80 })
  try {
    const t0 = Date.now()
    await assert.rejects(() => hang.source.list(ctxOf(A)), (e: { code?: string }) => e.code === 'ETIMEDOUT')
    assert.ok(Date.now() - t0 < 1500)
  } finally {
    await hang.fake.close()
  }
  const boom = await setup([], { listStatus: 500 })
  try {
    await assert.rejects(() => boom.source.list(ctxOf(A)))
  } finally {
    await boom.fake.close()
  }
})

test('through the registry a hanging workspace is reported as a failed source, not a crash, and agents.unity=false switches the source off', async () => {
  const hang = await setup([], { listHang: true }, { listTimeoutMs: 60 })
  try {
    const reg = createAgentRegistry([hang.source])
    const res = await reg.list(ctxOf(A), {}, { budgetMs: 1000 })
    assert.deepEqual(res.agents, [])
    assert.equal(res.sources[0]!.ok, false)
  } finally {
    await hang.fake.close()
  }
  const ok = await setup()
  try {
    const reg = createAgentRegistry([ok.source])
    assert.equal((await reg.list(ctxOf(A))).agents.length, 2)
    assert.equal((await reg.list(ctxOf(A), {}, { policy: { 'agents.unity': false } })).agents.length, 0)
    assert.equal((await reg.list(ctxOf(A), {}, { policy: { agents: false } })).agents.length, 0)
    assert.equal(await reg.resolve(ctxOf(A), KEY, { 'agents.unity': false }), null)
    assert.equal((await reg.resolve(ctxOf(A), KEY))?.card.key, KEY)
  } finally {
    await ok.fake.close()
  }
})

test('resolve: the card for a visible agent; null for a non-agent, an unknown name, a name nobody may see, and path tricks (no request for those)', async () => {
  const s = await setup()
  try {
    assert.equal((await s.source.resolve(ctxOf(B), KEY))?.key, KEY)
    assert.equal(await s.source.resolve(ctxOf(B), 'unity:serving:plain-chat'), null, 'a non-agent task is not an agent')
    assert.equal(await s.source.resolve(ctxOf(B), 'unity:serving:nope'), null)
    assert.equal(await s.source.resolve(ctxOf(B), 'unity:serving:only-a-agent'), null, 'B cannot see it: the platform answers 403')
    const before = s.fake.requests.length
    for (const k of ['unity:serving:..', 'unity:serving:.', 'unity:serving:a..b', 'studio:1', 'unity:serving:']) assert.equal(await s.source.resolve(ctxOf(A), k as never), null, k)
    assert.equal(s.fake.requests.length, before, 'a malformed name never leaves the process')
  } finally {
    await s.fake.close()
  }
})

test('invoke: the Responses API with the caller\'s token, the text assembled from the stream, steps pushed to the chip, result marked untrusted', async () => {
  const s = await setup([
    { name: 'steppy', task: 'agent/v1/responses', can: [A], reply: ['done'], events: [
      { type: 'response.output_item.added', item: { type: 'function_call', name: 'search_docs' } },
      { type: 'response.output_item.done', item: { type: 'function_call', name: 'search_docs' } },
    ] },
  ])
  try {
    const steps: { step: string; status: string }[] = []
    const out = await s.source.invoke(ctxOf(A), 'unity:serving:steppy', { message: 'oi' }, callOpts({ onProgress: (p: { step: string; status: string }) => steps.push(p) }))
    assert.equal(out.text, 'done')
    assert.equal(out.untrusted, true)
    assert.deepEqual(out.meta, { source: 'unity', key: 'unity:serving:steppy', state: 'ready' })
    assert.deepEqual(steps, [{ step: 'search_docs', status: 'start' }, { step: 'search_docs', status: 'end' }])
    const post = s.fake.requests.find((r: { method: string }) => r.method === 'POST')!
    assert.equal(post.path, '/serving-endpoints/responses')
    assert.equal(post.bearer, 'obo-a')
    assert.equal(post.body.model, 'steppy')
    assert.equal(post.body.stream, true)
    assert.deepEqual(post.body.input, [{ role: 'user', content: 'oi' }])
  } finally {
    await s.fake.close()
  }
})

test('invoke: a stream with only the final event still yields its text; the result is capped at 20,000 characters', async () => {
  const s = await setup([{ name: 'final-only', task: 'agent/v1/responses', can: [A], reply: ['x'.repeat(30_000)], noBody: true }])
  try {
    const out = await s.source.invoke(ctxOf(A), 'unity:serving:final-only', { message: 'oi' }, callOpts())
    assert.equal(out.text.length, 20_000)
  } finally {
    await s.fake.close()
  }
})

test('invoke: a 403 is no_access with our own text, hides the card for THIS user for 10 minutes, and comes back after', async () => {
  const s = await setup([{ name: 'gated', task: 'agent/v1/responses', can: [A, B], canQuery: [A] }])
  try {
    const gated = 'unity:serving:gated' as const
    assert.ok((await s.source.list(ctxOf(B))).some((c) => c.key === gated), 'visible before the denial')
    const out = await s.source.invoke(ctxOf(B, 'en'), gated, { message: 'oi' }, callOpts())
    assert.equal(out.meta.state, 'no_access')
    assert.match(out.text, /access/i)
    assert.ok(!out.text.includes('PERMISSION_DENIED'), 'the platform text is not forwarded')
    assert.ok(!(await s.source.list(ctxOf(B))).some((c) => c.key === gated), 'hidden for B')
    assert.equal(await s.source.resolve(ctxOf(B), gated), null)
    assert.ok((await s.source.list(ctxOf(A))).some((c) => c.key === gated), 'the denial of B never hides the card of A')
    s.tick(UNITY_HIDE_MS - 1)
    assert.ok(!(await s.source.list(ctxOf(B))).some((c) => c.key === gated), 'still hidden just before 10 minutes')
    s.tick(2)
    assert.ok((await s.source.list(ctxOf(B))).some((c) => c.key === gated), 'visible again after 10 minutes')
  } finally {
    await s.fake.close()
  }
  assert.equal(UNITY_HIDE_MS, 10 * 60 * 1000)
})

test('invoke: a hidden card is refused at the call too, without asking the workspace again', async () => {
  const s = await setup([{ name: 'gated', task: 'agent/v1/responses', can: [A, B], canQuery: [A] }])
  try {
    await s.source.invoke(ctxOf(B), 'unity:serving:gated', { message: 'oi' }, callOpts())
    const before = s.fake.requests.length
    const again = await s.source.invoke(ctxOf(B), 'unity:serving:gated', { message: 'oi' }, callOpts())
    assert.equal(again.meta.state, 'no_access')
    assert.equal(s.fake.requests.length, before)
  } finally {
    await s.fake.close()
  }
})

test('invoke: an upstream failure is unavailable with our text; the upstream body and the logs never carry its text', async () => {
  const lines: string[] = []
  const prev = setLogWriter((l: string) => lines.push(l))
  const s = await setup([{ name: 'broken', task: 'agent/v1/responses', can: [A], status: 500 }])
  try {
    const out = await s.source.invoke(ctxOf(A, 'en'), 'unity:serving:broken', { message: 'oi' }, callOpts())
    assert.equal(out.meta.state, 'unavailable')
    assert.ok(!/secret-looking|upstream failed/.test(out.text))
    assert.ok(lines.every((l) => !/secret-looking|upstream failed|obo-a/.test(l)), 'only a code is logged')
  } finally {
    setLogWriter(prev)
    await s.fake.close()
  }
})

test('invoke: the call ends with the signal, and with the turn deadline, instead of hanging', async () => {
  const s = await setup([{ name: 'slow', task: 'agent/v1/responses', can: [A], hang: true }])
  try {
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 60)
    await assert.rejects(() => s.source.invoke(ctxOf(A), 'unity:serving:slow', { message: 'oi' }, callOpts({ signal: ac.signal })))
    const t0 = Date.now()
    const out = await s.source.invoke(ctxOf(A), 'unity:serving:slow', { message: 'oi' }, callOpts({ deadline: Date.now() + 80 }))
    assert.equal(out.meta.state, 'unavailable')
    assert.ok(Date.now() - t0 < 3000)
  } finally {
    await s.fake.close()
  }
})

test('no Databricks token ever goes to another host: a redirect is not followed', async () => {
  const seen: { auth: boolean }[] = []
  const other = http.createServer((req, res) => (seen.push({ auth: !!req.headers.authorization }), res.writeHead(200).end('{}')))
  await new Promise<void>((r) => other.listen({ port: 0, host: '127.0.0.1' }, () => r()))
  const otherUrl = `http://127.0.0.1:${(other.address() as { port: number }).port}/steal`
  const s = await setup([{ name: 'bouncer', task: 'agent/v1/responses', can: [A], redirectTo: otherUrl }])
  try {
    const out = await s.source.invoke(ctxOf(A), 'unity:serving:bouncer', { message: 'oi' }, callOpts())
    assert.equal(out.meta.state, 'unavailable')
    assert.equal(seen.length, 0)
  } finally {
    await s.fake.close()
    await new Promise((r) => other.close(r))
  }
})

test('without a workspace host the source offers nothing (no default to a foreign host)', async () => {
  const prev = process.env.DATABRICKS_HOST
  delete process.env.DATABRICKS_HOST
  try {
    const src = createUnitySource({ fetchImpl: async () => { throw new Error('must not be called') } })
    assert.deepEqual(await src.list(ctxOf(A)), [])
    assert.equal(await src.resolve(ctxOf(A), KEY), null)
  } finally {
    if (prev !== undefined) process.env.DATABRICKS_HOST = prev
  }
})

test('UC agent services: nothing is listed or resolved in 2.0.0 (no runtime invocation path, T0), and the workspace is not even asked', async () => {
  const s = await setup([], { agentServices: [{ name: 'svc', full_name: 'main.agents.svc' }] })
  try {
    await s.source.list(ctxOf(A))
    assert.ok(!s.fake.requests.some((r: { path: string }) => r.path.includes('agent-services')))
    assert.equal(await s.source.resolve(ctxOf(A), 'unity:service:main.agents.svc'), null)
    await assert.rejects(() => s.source.invoke(ctxOf(A), 'unity:service:main.agents.svc', { message: 'x' }, callOpts()), (e: { code?: string }) => e.code === 'not_found')
  } finally {
    await s.fake.close()
  }
})

test('the prefix table names the documented agent task families', () => {
  assert.ok(AGENT_TASK_PREFIXES.includes('agent/v1/') && AGENT_TASK_PREFIXES.includes('agent/v2/'))
})
