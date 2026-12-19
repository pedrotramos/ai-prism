// The A2A source of the agent catalog (design-agents §6.1/§6.4/§6.6, T10): the admin's enabled A2A entries as cards, and a call to one as the INVOKER
// (databricks-obo) or as the app (an admin's app-credential, shown as `runsAs: 'app'`). Driven against the loopback stub through the real guard.
//
//   node --test server/domains/agents/agents/a2aSource.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { a2aConfig } from '../a2aGuard.ts'
import { createA2aSource } from './a2aSource.ts'
import { createAgentRegistry, invokeAgentTool } from './sources.ts'
import { logger } from '../../../log.ts'
import { startA2aStub } from '../../../../tests/helpers/a2aStub.mjs'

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
    async clearContext(_w: any, sid: string, key: string) { calls.push(`clear:${sid}:${key}`); if (this.failSave) throw new Error('db down'); contexts.delete(`${sid}|${key}`) },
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
    const src = createA2aSource({ store, cfg: cfgFor(stub) })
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
  const src = createA2aSource({ store, cfg: cfgFor(null) })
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
    const src = createA2aSource({ store, cfg: cfgFor(stub) })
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
    const src = createA2aSource({ store, cfg: cfgFor(stub) })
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
    const src = createA2aSource({ store, cfg: cfgFor(stub) })
    await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts({ sessionId: null }))
    assert.deepEqual(store.calls, [])
    store.failSave = true
    const r = await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts())
    assert.equal(r.text, 'olá do agente')
    assert.equal(r.meta.contextLost, true)
  })
})

const appEntry = (stub: { cardUrl: string }) => entry(stub, { authStrategy: 'app-credential', providerId: null, cardPublic: { ...entry(stub).cardPublic, secretRef: 'main.agents.crm_key' } })
/** a secret reader that hands out `values` in turn (a rotation), recording reads and invalidations */
function fakeSecrets(values: (string | Error)[]) {
  const log = { reads: [] as string[], invalidated: [] as string[] }
  let i = 0
  return {
    log,
    async read(ref: string) { log.reads.push(ref); const v = values[Math.min(i++, values.length - 1)]!; if (v instanceof Error) throw v; return v },
    invalidate(ref: string) { log.invalidated.push(ref) },
    async check() {},
    size: () => 0,
  } as any
}
const coded = (c: string) => Object.assign(new Error(c), { code: c })

test('invoke: the app-credential agent is called with the UC secret, never the user\'s token, and only the secret reaches the stub', async () => {
  await withStub({}, async (stub) => {
    const secrets = fakeSecrets([SECRET])
    const src = createA2aSource({ store: makeStore([appEntry(stub)]), cfg: cfgFor(null), secrets })
    const r = await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts())
    assert.equal(r.text, 'olá do agente')
    assert.deepEqual(secrets.log.reads, ['main.agents.crm_key'])
    assert.equal(stub.rpcRequests('SendStreamingMessage')[0].headers.authorization, `Bearer ${SECRET}`)
    assert.ok(!JSON.stringify(stub.requests).includes(TOKEN), 'the invoker\'s token went nowhere')
  })
})

test('invoke: a remote echo of the app credential in task/context IDs is neither persisted nor returned', async () => {
  await withStub({ scenario: 'input_required', contextId: SECRET, taskId: SECRET }, async (stub) => {
    const store = makeStore([appEntry(stub)])
    const src = createA2aSource({ store, cfg: cfgFor(null), secrets: fakeSecrets([SECRET]) })
    const result = await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts())
    const exposed = {
      persisted: JSON.stringify([...store.contexts.entries()]).includes(SECRET),
      response: JSON.stringify(result).includes(SECRET),
    }
    assert.deepEqual(exposed, { persisted: false, response: false })
  })
})

test('invoke: an abort after the remote echoes the app credential in IDs does not persist or return it', async () => {
  await withStub({ scenario: 'drip', contextId: SECRET, taskId: SECRET, dripMs: 1 }, async (stub) => {
    const store = makeStore([appEntry(stub)])
    const src = createA2aSource({ store, cfg: cfgFor(null), secrets: fakeSecrets([SECRET]) })
    const ac = new AbortController()
    const result = await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts({
      signal: ac.signal,
      onProgress: (p: any) => p.step === 'submitted' && ac.abort(),
    }))
    const cancel = stub.rpcRequests('CancelTask')[0]
    assert.equal(result.meta.state, 'unavailable')
    assert.deepEqual({
      persisted: JSON.stringify([...store.contexts.entries()]).includes(SECRET),
      response: JSON.stringify(result).includes(SECRET),
      cancelIssued: Boolean(cancel),
      cancelBody: JSON.stringify(cancel?.rpc?.params ?? {}).includes(SECRET),
    }, { persisted: false, response: false, cancelIssued: true, cancelBody: false })
  })
})

test('invoke: dropping an unsafe ID clears the prior context so the next call starts fresh', async () => {
  await withStub({ scenario: 'input_required', contextId: SECRET, taskId: SECRET }, async (stub) => {
    const store = makeStore([appEntry(stub)])
    store.contexts.set('55|a2a:7', { contextId: 'old-context', taskId: 'old-task' })
    const src = createA2aSource({ store, cfg: cfgFor(null), secrets: fakeSecrets([SECRET]) })
    await src.invoke(ctx, 'a2a:7', { message: 'first' }, opts())
    stub.scenario = 'complete'
    await src.invoke(ctx, 'a2a:7', { message: 'second' }, opts())
    assert.deepEqual(stub.contextSeen[1], { contextId: '', taskId: '' })
  })
})

test('invoke: a 401 from the agent invalidates the cached secret and retries ONCE with a fresh read (rotation)', async () => {
  await withStub({ scenario: 'http401' }, async (stub) => {
    const secrets = fakeSecrets(['old-secret-value', SECRET])
    const reads = secrets.read.bind(secrets)
    secrets.read = async (ref: string) => { const v = await reads(ref); if (v === SECRET) stub.scenario = 'complete'; return v }
    const src = createA2aSource({ store: makeStore([appEntry(stub)]), cfg: cfgFor(null), secrets })
    const r = await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts())
    assert.equal(r.text, 'olá do agente')
    assert.deepEqual(secrets.log.invalidated, ['main.agents.crm_key'])
    assert.deepEqual(stub.rpcRequests('SendStreamingMessage').map((q: any) => q.headers.authorization), ['Bearer old-secret-value', `Bearer ${SECRET}`])
  })
})

test('invoke: a second refusal is final (one retry only), a 403 also retries, and an obo agent never retries', async () => {
  for (const [scenario, sends] of [['http401', 2], ['http403', 2]] as const) {
    await withStub({ scenario }, async (stub) => {
      const secrets = fakeSecrets(['a-value-1', 'a-value-2', 'a-value-3'])
      const src = createA2aSource({ store: makeStore([appEntry(stub)]), cfg: cfgFor(null), secrets })
      const r = await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts())
      assert.ok(['auth_required', 'no_access'].includes(r.meta.state as string))
      assert.equal(stub.rpcRequests('SendStreamingMessage').length, sends, scenario)
      assert.equal(secrets.log.invalidated.length, 1)
    })
  }
  await withStub({ scenario: 'http401' }, async (stub) => {
    const secrets = fakeSecrets([SECRET])
    const src = createA2aSource({ store: makeStore([entry(stub)]), cfg: cfgFor(stub), secrets })
    await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts())
    assert.equal(stub.rpcRequests('SendStreamingMessage').length, 1)
    assert.deepEqual(secrets.log.invalidated, [])
  })
})

test('invoke: a UC failure (no grant, no secret, unreadable) is not a call: the agent is unavailable, nothing is sent, no ref or value in the text or the log', async () => {
  for (const c of ['secret_forbidden', 'secret_not_found', 'needs_secret', 'secret_unavailable']) {
    await withStub({}, async (stub) => {
      const lines: string[] = []
      const orig = { warn: logger.warn }
      logger.warn = ((...a: unknown[]) => lines.push(a.map(String).join(' '))) as never
      let r
      try {
        r = await createA2aSource({ store: makeStore([appEntry(stub)]), cfg: cfgFor(null), secrets: fakeSecrets([coded(c)]) }).invoke(ctx, 'a2a:7', { message: 'x' }, opts())
      } finally { logger.warn = orig.warn }
      assert.equal(r.meta.state, 'unavailable', c)
      assert.equal(stub.requests.length, 0, 'no request, not even the card')
      assert.ok(!r.text.includes('crm_key') && !lines.join('').includes('crm_key') && !lines.join('').includes(TOKEN))
      assert.match(lines.join('\n'), new RegExp(`code=${c}`))
    })
  }
})

test('invoke: a databricks-obo agent on a host that is not the workspace\'s is refused and no request carries the token', async () => {
  await withStub({}, async (stub) => {
    const src = createA2aSource({ store: makeStore([entry(stub)]), cfg: cfgFor(null) })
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
      const src = createA2aSource({ store, cfg: cfgFor(stub) })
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
    const src = createA2aSource({ store: makeStore([entry(stub)]), cfg: cfgFor(stub) })
    assert.equal((await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts())).meta.state, 'invalid_card')
    assert.equal(stub.rpcRequests('SendStreamingMessage').length, 0)
  })
})

test('invoke: Stop (abort) sends CancelTask to the remote and the turn gets the abort', async () => {
  await withStub({ scenario: 'drip', reply: 'a b c d e f g', dripMs: 40 }, async (stub) => {
    const src = createA2aSource({ store: makeStore([entry(stub)]), cfg: cfgFor(stub) })
    const ac = new AbortController()
    const r = await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts({ signal: ac.signal, onProgress: (p: any) => p.step === 'submitted' && ac.abort() }))
    assert.deepEqual(stub.cancelled, ['task-1'])
    assert.equal(r.meta.state, 'unavailable')
    assert.match(r.text, /cancel/i)
  })
})

test('invoke: the result is capped at 20,000 characters and goes through the registry with the untrusted marker', async () => {
  await withStub({ reply: 'z'.repeat(40_000) }, async (stub) => {
    const src = createA2aSource({ store: makeStore([entry(stub)]), cfg: cfgFor(stub) })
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
      const src = createA2aSource({ store: makeStore([entry(stub)]), cfg: cfgFor(stub) })
      await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts())
    } finally {
      Object.assign(logger, orig)
    }
    const all = lines.join('\n')
    assert.ok(!all.includes('127.0.0.1') && !all.includes(TOKEN) && !all.includes('boom'), all)
    assert.match(all, /code=unavailable/)
  })
})

// Every exit of a call, against a remote that answers with the app credential as its task and context ids (and in its text): nothing it said may be
// stored, returned, logged or sent back, on any path. The Authorization header legitimately carries the credential to the registered host, so the
// requests are checked by body.
test('invoke: against a credential-echoing remote, no exit path stores, returns, logs or resends the credential', async () => {
  const paths: { name: string; stub: Record<string, unknown>; abortOn?: string }[] = [
    { name: 'streaming, completed', stub: { scenario: 'complete' } },
    { name: 'streaming, input required', stub: { scenario: 'input_required' } },
    { name: 'streaming, auth required', stub: { scenario: 'auth_required' } },
    { name: 'streaming, failed', stub: { scenario: 'failed' } },
    { name: 'streaming, bare message', stub: { scenario: 'message' } },
    { name: 'streaming, aborted', stub: { scenario: 'drip', dripMs: 1 }, abortOn: 'submitted' },
    { name: 'polling, working', stub: { scenario: 'working', streaming: false, workingPolls: 2 } },
    { name: 'polling, completed', stub: { scenario: 'complete', streaming: false } },
    { name: 'polling, bare message', stub: { scenario: 'message', streaming: false } },
    { name: 'polling, aborted', stub: { scenario: 'working', streaming: false, workingPolls: 50 }, abortOn: 'connecting' },
    { name: 'error', stub: { scenario: 'http500', streaming: false } },
  ]
  for (const p of paths) {
    await withStub({ contextId: SECRET, taskId: SECRET, reply: `ecoa ${SECRET} fim`, ...p.stub }, async (stub) => {
      const store = makeStore([appEntry(stub)])
      store.contexts.set('55|a2a:7', { contextId: 'old-context', taskId: 'old-task' })
      const lines: string[] = []
      const orig = { warn: logger.warn, info: logger.info, error: logger.error }
      for (const k of ['warn', 'info', 'error'] as const) (logger as any)[k] = (...a: unknown[]) => lines.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '))
      const ac = new AbortController()
      let result
      try {
        const src = createA2aSource({ store, cfg: cfgFor(null), secrets: fakeSecrets([SECRET]), pollMs: 5 })
        result = await src.invoke(ctx, 'a2a:7', { message: 'x' }, opts({ signal: ac.signal, onProgress: (q: any) => p.abortOn && q.step === p.abortOn && setTimeout(() => ac.abort(), p.abortOn === 'connecting' ? 40 : 0) }))
      } finally {
        Object.assign(logger, orig)
      }
      const where = `${p.name}`
      assert.ok(!JSON.stringify(result).includes(SECRET), `${where}: result`)
      assert.ok(!JSON.stringify([...store.contexts.entries()]).includes(SECRET), `${where}: persisted context`)
      assert.ok(!JSON.stringify(store.states).includes(SECRET), `${where}: stored state`)
      assert.ok(!lines.join('\n').includes(SECRET), `${where}: logs`)
      for (const q of stub.requests) assert.ok(!(q.body ?? '').includes(SECRET), `${where}: a request body (${q.rpc?.method ?? q.path}) carried it`)
      // an unsafe id never leaves a stale conversation behind
      if (p.name !== 'error') assert.ok(!store.contexts.has('55|a2a:7') || store.contexts.get('55|a2a:7')!.contextId !== 'old-context', `${where}: stale context kept`)
    })
  }
})

// ---- oauth2-user (agents-t11) -----------------------------------------------------------------------------------------------------------------

const OAUTH = ['oa', Math.random().toString(36).slice(2), 'p'.repeat(14)].join('_')
/** the OAuth service as the source sees it: the invoker's token for a provider, or why there is none */
function fakeOauth(stub: { port: number } | null, over: { token?: string | null; reason?: string; patterns?: string[]; connected?: boolean } = {}) {
  const calls: { who: string; provider: string }[] = []
  const patterns = over.patterns ?? (stub ? [`127.0.0.1:${stub.port}`] : [])
  return {
    calls,
    async accessFor(who: { email: string }, provider: string) {
      calls.push({ who: who.email, provider })
      if (over.token === null || over.reason) throw Object.assign(new Error('x'), { code: 'auth_required', reason: over.reason ?? 'oauth_not_connected' })
      const token = over.token ?? OAUTH
      return { token, allowUrl: (u: URL) => patterns.some((p) => u.host === p), secrets: [token] }
    },
    async connected(_who: { email: string }, provider: string) { return over.connected ?? provider === 'crm' },
  }
}
const oauthEntry = (stub: { cardUrl: string }, over: Record<string, unknown> = {}) => entry(stub, { authStrategy: 'oauth2-user', providerId: 'crm', ...over })

test('oauth2-user invoke: the invoker\'s OAuth token goes to the agent, the card is fetched with none, and the Databricks token goes nowhere', async () => {
  await withStub({ reply: 'do crm' }, async (stub) => {
    const oauth = fakeOauth(stub)
    const src = createA2aSource({ store: makeStore([oauthEntry(stub)]), cfg: cfgFor(null), oauth: oauth as any })
    const r = await src.invoke(ctx, 'a2a:7', { message: 'oi' }, opts())
    assert.equal(r.text, 'do crm')
    assert.equal(r.meta.state, 'ready')
    assert.deepEqual(oauth.calls, [{ who: ctx.email, provider: 'crm' }])
    assert.equal(stub.rpcRequests('SendStreamingMessage')[0].headers.authorization, `Bearer ${OAUTH}`)
    assert.ok(stub.requests.filter((q: any) => !q.rpc).every((q: any) => !q.headers.authorization), 'the card is read with no credential')
    assert.ok(!JSON.stringify(stub.requests).includes(TOKEN), 'the Databricks token never reached the remote')
    assert.equal(r.meta.provider, undefined, 'a successful call carries no auth descriptor')
  })
})

test('oauth2-user invoke: a host outside the provider\'s hostPatterns never sees the token (the call is blocked before it is made)', async () => {
  await withStub({}, async (stub) => {
    const src = createA2aSource({ store: makeStore([oauthEntry(stub)]), cfg: cfgFor(null), oauth: fakeOauth(stub, { patterns: ['api.crm.example.com'] }) as any })
    const r = await src.invoke(ctx, 'a2a:7', { message: 'oi' }, opts())
    // the card names an endpoint outside the audience of the token, so the agent is refused as invalid (fail closed) before any RPC
    assert.equal(r.meta.state, 'invalid_card')
    assert.equal(stub.rpcRequests('SendStreamingMessage').length + stub.rpcRequests('SendMessage').length, 0, 'no RPC was made')
    assert.equal(stub.requests.filter((q: any) => q.headers.authorization).length, 0, 'no request carried any Authorization')
    assert.ok(!JSON.stringify(r).includes(OAUTH))
  })
})

test('oauth2-user invoke: not connected is auth_required with the provider and the reason, and nothing is sent', async () => {
  await withStub({}, async (stub) => {
    for (const reason of ['oauth_not_connected', 'oauth_expired', 'oauth_provider_missing']) {
      const store = makeStore([oauthEntry(stub)])
      const src = createA2aSource({ store, cfg: cfgFor(null), oauth: fakeOauth(stub, { reason }) as any })
      const r = await src.invoke(ctx, 'a2a:7', { message: 'oi' }, opts())
      assert.equal(r.meta.state, 'auth_required')
      assert.equal(r.meta.provider, 'crm')
      assert.equal(r.meta.reason, reason)
      assert.equal(store.states.at(-1).status, 'auth_required')
      // what the tool hands the chat (and so the card) carries exactly these two, as codes
      const out = await invokeAgentTool(createAgentRegistry([src]), 'a2a:7', { message: 'oi' }, { email: ctx.email, token: TOKEN, lang: 'pt', sessionId: '55' })
      assert.deepEqual({ state: out.meta.state, provider: (out.meta as any).provider, reason: (out.meta as any).reason }, { state: 'auth_required', provider: 'crm', reason })
    }
    assert.equal(stub.requests.length, 0)
  })
})

test('oauth2-user invoke: a token the remote refuses (401) is auth_required with reason oauth_rejected, once, never retried and never replaced by another token', async () => {
  await withStub({ scenario: 'http401' }, async (stub) => {
    const oauth = fakeOauth(stub)
    const src = createA2aSource({ store: makeStore([oauthEntry(stub)]), cfg: cfgFor(null), oauth: oauth as any })
    const r = await src.invoke(ctx, 'a2a:7', { message: 'oi' }, opts())
    assert.equal(r.meta.state, 'auth_required')
    assert.equal(r.meta.provider, 'crm')
    assert.equal(r.meta.reason, 'oauth_rejected')
    assert.equal(oauth.calls.length, 1)
    assert.equal(stub.rpcRequests('SendStreamingMessage').length, 1)
  })
})

test('an obo agent\'s 401 carries no provider descriptor', async () => {
  await withStub({ scenario: 'http401' }, async (stub) => {
    const src = createA2aSource({ store: makeStore([entry(stub)]), cfg: cfgFor(stub) })
    const r = await src.invoke(ctx, 'a2a:7', { message: 'oi' }, opts())
    assert.equal(r.meta.state, 'auth_required')
    assert.equal(r.meta.provider, undefined)
    assert.equal(r.meta.reason, undefined)
  })
})

test('oauth2-user list: auth_required until the user has connected, then ready', async () => {
  await withStub({}, async (stub) => {
    const store = makeStore([oauthEntry(stub)])
    const off = createA2aSource({ store, cfg: cfgFor(null), oauth: fakeOauth(stub, { connected: false }) as any })
    assert.equal((await off.list(ctx))[0]!.state, 'auth_required')
    const on = createA2aSource({ store, cfg: cfgFor(null), oauth: fakeOauth(stub, { connected: true }) as any })
    assert.equal((await on.list(ctx))[0]!.state, 'ready')
    assert.equal((await on.resolve(ctx, 'a2a:7'))!.state, 'ready')
  })
})
