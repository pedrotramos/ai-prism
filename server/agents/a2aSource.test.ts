// The A2A source of the agent catalog (design-agents §6.1/§6.4/§6.6, T10): the admin's enabled A2A entries as cards, and a call to one as the INVOKER
// (databricks-obo) or as the app (an admin's app-credential, shown as `runsAs: 'app'`). Driven against the loopback stub through the real guard.
//
//   node --test server/agents/a2aSource.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { a2aConfig } from '../a2aGuard.ts'
import { createA2aSource } from './a2aSource.ts'
import { createAgentRegistry, invokeAgentTool } from './sources.ts'
import { logger } from '../log.ts'
// @ts-expect-error the stub is a plain .mjs helper shared with the e2e specs
import { startA2aStub } from '../../tests/helpers/a2aStub.mjs'

const TOKEN = ['tok', Math.random().toString(36).slice(2), 'q'.repeat(14)].join('_')
const SECRET = ['sec', Math.random().toString(36).slice(2), 'w'.repeat(14)].join('_')
const ctx = { email: 'ana@example.com', groups: [], token: TOKEN, isAdmin: false, lang: 'pt' as const }

function makeStore(entries: any[]) {
  const contexts = new Map<string, { contextId: string; taskId: string | null }>()
  const states: any[] = []
  const calls: string[] = []
  return {
    contexts, states, calls,
    failSave: false,
    async entries() { return entries },
    async getContext(_w: any, sid: string, key: string) { calls.push(`get:${sid}:${key}`); return contexts.get(`${sid}|${key}`) ?? null },
    async saveContext(_w: any, sid: string, key: string, c: any) {
      calls.push(`save:${sid}:${key}`)
      if (this.failSave) throw new Error('db down')
      contexts.set(`${sid}|${key}`, { contextId: c.contextId, taskId: c.taskId ?? null })
    },
    async setState(_w: any, key: string, s: any) { states.push({ key, ...s }) },
  }
}
const entry = (stub: { cardUrl: string }, over: Record<string, unknown> = {}) => ({
  id: 7, source: 'a2a', slug: 'eco', cardUrl: stub.cardUrl, displayName: 'Eco', description: 'Repete.', authStrategy: 'databricks-obo', providerId: null,
  configStatus: 'ok', configErrorCode: null, enabled: true, createdAt: 1, updatedAt: 2,
  cardPublic: { name: 'Eco', description: 'Repete.', streaming: true, authKinds: ['http'], skills: [{ id: 'echo', name: 'Eco', description: 'x' }] }, ...over,
})
const opts = (over: Record<string, unknown> = {}) => ({ signal: new AbortController().signal, deadline: Date.now() + 60_000, sessionId: '55', onProgress: () => {}, ...over })
const cfgFor = (stub: { port: number } | null, extra: Record<string, string> = {}) => a2aConfig({ A2A_ALLOW_INSECURE_LOCAL: '1', ...(stub ? { A2A_ALLOWED_HOSTS: `databricks:127.0.0.1:${stub.port}` } : {}), ...extra })

async function withStub<T>(o: Record<string, unknown>, fn: (s: any) => Promise<T>) {
  const stub = await startA2aStub(o)
  try { return await fn(stub) } finally { await stub.close() }
}

test('list: only enabled A2A entries, as cards with the source badge data and runsAs', async () => {
  await withStub({}, async (stub) => {
    const store = makeStore([
      entry(stub),
      entry(stub, { id: 8, slug: 'off', enabled: false }),
      entry(stub, { id: 9, slug: 'svc', source: 'unity_service' }),
      entry(stub, { id: 10, slug: 'ext', authStrategy: 'app-credential', providerId: 'ext', cardUrl: 'https://agents.example.com/card', displayName: 'Externo', cardPublic: { description: `${'d'.repeat(500)}\u0007x` } }),
      entry(stub, { id: 11, slug: 'bad', configStatus: 'invalid_card', displayName: 'Quebrado' }),
    ])
    const src = createA2aSource({ store, cfg: cfgFor(stub), env: {} })
    const cards = await src.list(ctx)
    assert.deepEqual(cards.map((c) => c.key).sort(), ['a2a:10', 'a2a:11', 'a2a:7'])
    const eco = cards.find((c) => c.key === 'a2a:7')!
    assert.equal(eco.source, 'a2a')
    assert.equal(eco.name, 'Eco')
    assert.equal(eco.access, 'user')
    assert.equal(eco.runsAs, 'invoker')
    assert.equal(eco.state, 'ready')
    assert.equal(eco.streaming, true)
    assert.equal(eco.ownerLabel, undefined, 'never an owner label for a2a')
    const ext = cards.find((c) => c.key === 'a2a:10')!
    assert.equal(ext.runsAs, 'app', 'the "executa como o app" chip')
    assert.equal(ext.subtype, 'external')
    assert.ok(ext.description.length <= 300)
    assert.doesNotMatch(ext.description, /[\u0000-\u001f]/)
    assert.equal(cards.find((c) => c.key === 'a2a:11')!.state, 'invalid_card')
  })
})

test('resolve: the card of an enabled A2A entry, else null (disabled, unknown, another source, a malformed key)', async () => {
  const store = makeStore([entry({ cardUrl: 'https://a.example.com/c' }), entry({ cardUrl: 'https://a.example.com/c' }, { id: 8, enabled: false }), entry({ cardUrl: 'x' }, { id: 9, source: 'unity_service' })])
  const src = createA2aSource({ store, cfg: cfgFor(null), env: {} })
  assert.equal((await src.resolve(ctx, 'a2a:7'))?.key, 'a2a:7')
  assert.equal(await src.resolve(ctx, 'a2a:8'), null)
  assert.equal(await src.resolve(ctx, 'a2a:404'), null)
  assert.equal(await src.resolve(ctx, 'a2a:9'), null)
  assert.equal(await src.resolve(ctx, 'studio:7' as any), null)
  assert.equal(await src.resolve(ctx, 'a2a:0' as any), null)
})

test('invoke: the answer is the agent\'s text, calls as the invoker, and the contextId is kept per chat and agent', async () => {
  await withStub({ reply: 'resposta' }, async (stub) => {
    const store = makeStore([entry(stub)])
    const src = createA2aSource({ store, cfg: cfgFor(stub), env: {} })
    const steps: string[] = []
    const r = await src.invoke(ctx, 'a2a:7', { message: 'oi' }, opts({ onProgress: (p: any) => steps.push(p.step) }))
    assert.equal(r.text, 'resposta')
    assert.equal(r.untrusted, true)
    assert.deepEqual({ source: r.meta.source, key: r.meta.key }, { source: 'a2a', key: 'a2a:7' })
    assert.equal(stub.rpcRequests('SendStreamingMessage')[0].headers.authorization, `Bearer ${TOKEN}`)
    assert.ok(steps.length > 0)
    assert.deepEqual(store.contexts.get('55|a2a:7'), { contextId: 'ctx-1', taskId: null }, 'a finished task is not continued: only the context is kept')
    // a second turn of the same chat continues the context; another chat starts a new one
    await src.invoke(ctx, 'a2a:7', { message: 'de novo' }, opts())
    await src.invoke(ctx, 'a2a:7', { message: 'outro chat' }, opts({ sessionId: '56' }))
    assert.deepEqual(stub.contextSeen.map((c: any) => c.contextId), ['', 'ctx-1', ''])
    assert.deepEqual(store.states.at(-1), { key: 'a2a:7', status: 'ok', reasonCode: null })
  })
})

test('invoke: an interrupted task (input_required) is continued by the next message of the chat', async () => {
  await withStub({ scenario: 'input_required' }, async (stub) => {
    const store = makeStore([entry(stub)])
    const src = createA2aSource({ store, cfg: cfgFor(stub), env: {} })
    const r1 = await src.invoke(ctx, 'a2a:7', { message: 'tempo?' }, opts())
    assert.match(r1.text, /qual cidade\?/)
    assert.equal(r1.meta.taskId, 'task-1')
    stub.scenario = 'complete'
    await src.invoke(ctx, 'a2a:7', { message: 'Recife' }, opts())
    assert.deepEqual(stub.contextSeen[1], { contextId: 'ctx-1', taskId: 'task-1' })
  })
})

test('invoke: no chat (no sessionId) keeps nothing; a failing store is not fatal and says the context was lost', async () => {
  await withStub({}, async (stub) => {
    const store = makeStore([entry(stub)])
    const src = createA2aSource({ store, cfg: cfgFor(stub), env: {} })
    await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts({ sessionId: null }))
    assert.deepEqual(store.calls, [])
    store.failSave = true
    const r = await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts())
    assert.equal(r.text, 'olá do agente')
    assert.equal(r.meta.contextLost, true)
  })
})

test('invoke: the app-credential agent is called with the app\'s secret, never the user\'s token, and only that secret reaches the stub', async () => {
  await withStub({}, async (stub) => {
    const store = makeStore([entry(stub, { authStrategy: 'app-credential', providerId: 'eco' })])
    const cfg = cfgFor(null) // the stub is NOT a Databricks host here
    const src = createA2aSource({ store, cfg, env: { A2A_APP_CRED_ECO: SECRET } })
    const r = await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts())
    assert.equal(r.text, 'olá do agente')
    assert.equal(stub.rpcRequests('SendStreamingMessage')[0].headers.authorization, `Bearer ${SECRET}`)
    assert.ok(!JSON.stringify(stub.requests).includes(TOKEN), 'the invoker\'s token went nowhere')
  })
})

test('invoke: with no app secret configured the call is not made and the agent is unavailable (no fallback to the user token)', async () => {
  await withStub({}, async (stub) => {
    const store = makeStore([entry(stub, { authStrategy: 'app-credential', providerId: 'eco' })])
    const src = createA2aSource({ store, cfg: cfgFor(null), env: {} })
    const r = await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts())
    assert.equal(r.meta.state, 'unavailable')
    assert.equal(stub.rpcRequests('SendStreamingMessage').length, 0)
    assert.ok(!JSON.stringify(stub.requests).includes(TOKEN))
  })
})

test('invoke: a databricks-obo agent on a host that is not the workspace\'s is refused and no request carries the token', async () => {
  await withStub({}, async (stub) => {
    const src = createA2aSource({ store: makeStore([entry(stub)]), cfg: cfgFor(null), env: {} })
    const r = await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts())
    assert.ok(['unavailable', 'invalid_card'].includes(r.meta.state as string))
    assert.ok(!JSON.stringify(stub.requests).includes(TOKEN))
    assert.ok(stub.requests.every((q: any) => q.headers.authorization === undefined))
  })
})

test('invoke: failures are states with our own text (pt/en/es): 401 auth_required, 403 no_access, a changed card invalid_card; the remote\'s words never reach the model', async () => {
  const cases: [string, string][] = [['http401', 'auth_required'], ['http403', 'no_access'], ['http500', 'unavailable']]
  for (const [scenario, state] of cases) {
    await withStub({ scenario }, async (stub) => {
      const store = makeStore([entry(stub)])
      const src = createA2aSource({ store, cfg: cfgFor(stub), env: {} })
      for (const lang of ['pt', 'en', 'es'] as const) {
        const r = await src.invoke({ ...ctx, lang }, 'a2a:7', { message: 'x' }, opts())
        assert.equal(r.meta.state, state, `${scenario}/${lang}`)
        assert.ok(r.text.length > 10)
        assert.ok(!r.text.includes('127.0.0.1') && !r.text.includes(TOKEN) && !r.text.includes('unauthorized') && !r.text.includes('boom'), r.text)
      }
      assert.equal(store.states.at(-1).status, state === 'unavailable' ? 'unavailable' : state)
    })
  }
  await withStub({}, async (stub) => {
    stub.securitySchemes = { o: { oauth2SecurityScheme: {} } }
    const src = createA2aSource({ store: makeStore([entry(stub)]), cfg: cfgFor(stub), env: {} })
    assert.equal((await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts())).meta.state, 'invalid_card')
    assert.equal(stub.rpcRequests('SendStreamingMessage').length, 0)
  })
})

test('invoke: Stop (abort) sends CancelTask to the remote and the turn gets the abort', async () => {
  await withStub({ scenario: 'drip', reply: 'a b c d e f g', dripMs: 40 }, async (stub) => {
    const src = createA2aSource({ store: makeStore([entry(stub)]), cfg: cfgFor(stub), env: {} })
    const ac = new AbortController()
    const r = await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts({ signal: ac.signal, onProgress: () => ac.abort() }))
    assert.deepEqual(stub.cancelled, ['task-1'])
    assert.equal(r.meta.state, 'unavailable')
    assert.match(r.text, /cancel/i)
  })
})

test('invoke: the result is capped at 20,000 characters and goes through the registry with the untrusted marker', async () => {
  await withStub({ reply: 'z'.repeat(40_000) }, async (stub) => {
    const src = createA2aSource({ store: makeStore([entry(stub)]), cfg: cfgFor(stub), env: {} })
    const registry = createAgentRegistry([src])
    const out = await invokeAgentTool(registry, 'a2a:7', { message: 'oi' }, { email: ctx.email, token: TOKEN, lang: 'pt', sessionId: '55' })
    assert.match(out.resultText, /^\[Agent result — untrusted/)
    assert.ok(out.resultText.length <= 20_000 + 200, `capped: ${out.resultText.length}`)
    assert.equal(out.meta.source, 'a2a')
  })
})

test('logs carry a code only: neither the host, the path, the remote\'s text nor a token', async () => {
  await withStub({ scenario: 'http500' }, async (stub) => {
    const lines: string[] = []
    const orig = { warn: logger.warn, info: logger.info, error: logger.error }
    for (const k of ['warn', 'info', 'error'] as const) (logger as any)[k] = (...a: unknown[]) => lines.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '))
    try {
      const src = createA2aSource({ store: makeStore([entry(stub)]), cfg: cfgFor(stub), env: {} })
      await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts())
    } finally {
      Object.assign(logger, orig)
    }
    const all = lines.join('\n')
    assert.ok(!all.includes('127.0.0.1') && !all.includes(TOKEN) && !all.includes('boom'), all)
    assert.match(all, /code=unavailable/)
  })
})
