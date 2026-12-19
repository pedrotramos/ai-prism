// agents-t5: the Studio source of the agent catalog and of the chat tool. It runs the T3 runner with the INVOKER's identity, the real monotonic
// clock and the turn's remaining wall time, tags the usage as studio_agent, and maps run errors to the T4 pt/en/es codes.
//   node --test server/domains/agents/agents/studioSource.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { createStudioSource } from './studioSource.ts'
import { setLogWriter } from '../../../log.ts'
import type { UserCtx } from './sources.ts'
import { fakeStore, GOOD_GRAPH, OWNER, STRANGER, USER } from '../routes/studioAgentsFake.ts'
import type { RunOpts, RunResult } from '../agentFlow/runner.ts'

const ctxOf = (email: string, lang: UserCtx['lang'] = 'pt'): UserCtx => ({ email, groups: [], token: `obo-of-${email}`, isAdmin: false, lang })
const okResult = (over: Partial<RunResult> = {}): RunResult => ({
  status: 'succeeded', output: 'feito', truncated: false, steps: [{ nodeId: 't', type: 'trigger_manual', status: 'ok', ms: 1, activeMs: 1, waitMs: 0 }],
  usage: { prompt_tokens: 10, completion_tokens: 5 }, artifacts: [], limits: {} as RunResult['limits'], timing: { wallMs: 1, activeMs: 1, waitMs: 0, approvals: 0 }, ...over,
})

async function setup(opts: { run?: (g: unknown, o: RunOpts) => Promise<RunResult>; settings?: Parameters<typeof fakeStore>[0] } = {}) {
  const store = fakeStore(opts.settings)
  const who = { email: OWNER, token: `obo-of-${OWNER}` }
  const a = (await store.create(who, { name: 'Weekly report', description: 'resume a semana' })) as { id: number }
  const row = store.agents.get(a.id)!
  row.members.push({ kind: 'user', principal: USER, role: 'user' })
  const saved = (await store.putGraph(who, a.id, GOOD_GRAPH, 0)) as { version: number }
  await store.publish(who, a.id, { version: saved.version, validate: () => [] })
  const seen: { graph: unknown; opts: RunOpts }[] = []
  const tags: { kind: string; agentId: number; runId: number }[] = []
  const source = createStudioSource({
    store,
    runGraph: async (graph, o) => { seen.push({ graph, opts: o }); return (opts.run ?? (async () => okResult()))(graph, o) },
    modelDeps: () => ({ llm: async () => ({ text: '', usage: { prompt_tokens: 0, completion_tokens: 0 } }), agent: async () => ({ text: '', usage: { prompt_tokens: 0, completion_tokens: 0 } }) }),
    defaultModel: () => 'test-model',
    tagUsage: async (t, fn) => { tags.push(t); return fn() },
    priceUsage: () => 0.5,
  })
  return { store, source, seen, tags, id: a.id, key: `studio:${a.id}` as const }
}
const callOpts = (over: Partial<Parameters<ReturnType<typeof createStudioSource>['invoke']>[3]> = {}) => ({ signal: new AbortController().signal, deadline: Date.now() + 600_000, sessionId: null, onProgress: () => {}, ...over })

test('list: the owner and a run-only member get the card; a stranger gets nothing; an unpublished agent is not offered', async () => {
  const s = await setup()
  const mine = await s.source.list(ctxOf(OWNER))
  assert.deepEqual(mine.map((c) => [c.key, c.access, c.source, c.state]), [[s.key, 'owner', 'studio', 'ready']])
  assert.equal(mine[0]!.toolName, `agent_s_${s.id}`)
  assert.equal((await s.source.list(ctxOf(USER)))[0]!.access, 'user')
  assert.deepEqual(await s.source.list(ctxOf(STRANGER)), [])
  const draft = (await s.store.create({ email: OWNER, token: 't' }, { name: 'draft only' })) as { id: number }
  assert.ok(!(await s.source.list(ctxOf(OWNER))).some((c) => c.key === `studio:${draft.id}`))
})

test('list and resolve answer nothing while the Studio switch is off', async () => {
  const s = await setup({ settings: { studio: false } })
  assert.deepEqual(await s.source.list(ctxOf(OWNER)), [])
  assert.equal(await s.source.resolve(ctxOf(OWNER), s.key), null)
})

test('agents_catalog_enabled=false disables listing and resolution', async () => {
  const s = await setup({ settings: { catalog: false } })
  assert.deepEqual(await s.source.list(ctxOf(OWNER)), [])
  assert.equal(await s.source.resolve(ctxOf(OWNER), s.key), null)
})

test('agents_catalog_enabled=false prevents direct invocation', async () => {
  const s = await setup({ settings: { catalog: false } })
  await s.source.invoke(ctxOf(OWNER), s.key, { message: 'run' }, callOpts())
  assert.equal(s.seen.length, 0)
})

test('resolve is the access check: null for a stranger, a missing id and an unpublished agent', async () => {
  const s = await setup()
  assert.equal((await s.source.resolve(ctxOf(USER), s.key))?.key, s.key)
  assert.equal(await s.source.resolve(ctxOf(STRANGER), s.key), null)
  assert.equal(await s.source.resolve(ctxOf(OWNER), 'studio:9999'), null)
  assert.equal(await s.source.resolve(ctxOf(OWNER), 'a2a:1'), null)
})

test('invoke runs the graph as the INVOKER with the monotonic clock and the turn deadline as the wall budget, and tags the usage', async () => {
  const s = await setup()
  const before = Date.now()
  const out = await s.source.invoke(ctxOf(USER), s.key, { message: 'oi' }, callOpts({ deadline: before + 90_000 }))
  const { opts } = s.seen[0]!
  assert.equal(opts.input, 'oi')
  assert.deepEqual([opts.ctx.email, opts.ctx.token], [USER, `obo-of-${USER}`], 'never the owner')
  const t0 = opts.deps.now()
  assert.ok(opts.deps.now() >= t0 && t0 < 1e9, 'performance.now (monotonic, small), not Date.now')
  assert.ok(opts.wallBudgetMs! <= 90_000 && opts.wallBudgetMs! > 80_000, String(opts.wallBudgetMs))
  assert.deepEqual(s.tags.map((x) => [x.kind, x.agentId]), [['studio_agent', s.id]])
  assert.equal(out.text, 'feito')
  assert.equal(out.untrusted, true)
  assert.deepEqual([out.meta.source, out.meta.key, out.meta.version, out.meta.costUsd], ['studio', s.key, 1, 0.5])
  assert.equal(typeof out.meta.runId, 'number')
  const run = await s.store.getRun({ email: USER, token: 't' }, out.meta.runId!)
  assert.deepEqual([run?.status, run?.trigger], ['succeeded', 'chat'], 'the run row belongs to the invoker and says it came from chat')
  assert.equal(await s.store.getRun({ email: OWNER, token: 't' }, out.meta.runId!), null, 'the owner does not see the invoker\'s run')
})

test('a wall budget never exceeds the admin setting and never goes below 1 ms when the turn is already out of time', async () => {
  const s = await setup({ settings: { wallBudgetMs: 120_000 } })
  await s.source.invoke(ctxOf(OWNER), s.key, { message: 'a' }, callOpts({ deadline: Date.now() + 9_000_000 }))
  assert.equal(s.seen[0]!.opts.wallBudgetMs, 120_000)
  await s.source.invoke(ctxOf(OWNER), s.key, { message: 'b' }, callOpts({ deadline: Date.now() - 5 }))
  assert.equal(s.seen[1]!.opts.wallBudgetMs, 1)
})

test('an approval request inside a chat tool call is declined at once (the invoker has no approval UI there)', async () => {
  const s = await setup({ run: async (_g, o) => { const d = await o.deps.requestApproval({ stepId: 's', sends: [] }); return okResult({ output: d }) } })
  const out = await s.source.invoke(ctxOf(OWNER), s.key, { message: 'x' }, callOpts())
  assert.equal(out.text, 'reject')
})

test('progress: step events reach onProgress; the signal reaches the runner', async () => {
  const progress: unknown[] = []
  const ac = new AbortController()
  const s = await setup({ run: async (_g, o) => { o.onEvent?.({ type: 'step.start', nodeId: 'n1' }); o.onEvent?.({ type: 'step.end', nodeId: 'n1', ms: 2, activeMs: 2, waitMs: 0, status: 'ok' }); return okResult() } })
  await s.source.invoke(ctxOf(OWNER), s.key, { message: 'x' }, callOpts({ signal: ac.signal, onProgress: (p) => progress.push(p) }))
  assert.deepEqual(progress, [{ step: 'n1', status: 'start' }, { step: 'n1', status: 'end' }])
  assert.equal(s.seen[0]!.opts.signal, ac.signal)
})

test('run errors map to the user-language text of the T4 codes; no thrown message leaks', async () => {
  for (const [lang, re] of [['pt', /tempo total/], ['en', /total time/], ['es', /tiempo total/]] as const) {
    const s = await setup({ run: async () => okResult({ status: 'failed', output: '', errorCode: 'run_deadline', errorMessage: 'host secret.internal' }) })
    const out = await s.source.invoke(ctxOf(OWNER, lang), s.key, { message: 'x' }, callOpts())
    assert.match(out.text, re, lang)
    assert.ok(!out.text.includes('secret.internal'))
    assert.equal(out.meta.state, undefined)
  }
  const boom = await setup({ run: async () => { throw new Error('db password=hunter2') } })
  const out = await boom.source.invoke(ctxOf(OWNER, 'en'), boom.key, { message: 'x' }, callOpts())
  assert.match(out.text, /went wrong/)
  assert.ok(!out.text.includes('hunter2'))
  const row = await boom.store.getRun({ email: OWNER, token: 't' }, out.meta.runId!)
  assert.equal(row?.status, 'failed', 'the run row is finished whatever fails')
})

test('runner exception details are not written to logs', async () => {
  const lines: string[] = []
  const previousWriter = setLogWriter((line) => lines.push(line))
  try {
    const s = await setup({ run: async () => { throw new Error('password=QA-R2-CANARY') } })
    await s.source.invoke(ctxOf(OWNER, 'en'), s.key, { message: 'x' }, callOpts())
    assert.ok(lines.every((line) => !line.includes('QA-R2-CANARY')), 'runner exception details must not be logged')
  } finally {
    setLogWriter(previousWriter)
  }
})

test('invoke of an agent the caller cannot reach throws not_found; a cancelled run says so', async () => {
  const s = await setup()
  await assert.rejects(() => s.source.invoke(ctxOf(STRANGER), s.key, { message: 'x' }, callOpts()), (e: { code?: string }) => e.code === 'not_found')
  const c = await setup({ run: async () => okResult({ status: 'cancelled', output: '' }) })
  const out = await c.source.invoke(ctxOf(OWNER), c.key, { message: 'x' }, callOpts())
  assert.match(out.text, /cancel/i)
})

test('the result text is capped at 60,000 characters', async () => {
  const s = await setup({ run: async () => okResult({ output: 'y'.repeat(80_000) }) })
  const out = await s.source.invoke(ctxOf(OWNER), s.key, { message: 'x' }, callOpts())
  assert.equal(out.text.length, 60_000)
})

test('the default usage tagger gives the chat turn its ledger kind back after a run that throws', async () => {
  const { runWithUsageScope, currentUsageScope } = await import('../../../usage.ts')
  const store = fakeStore()
  const who = { email: OWNER, token: 't' }
  const a = (await store.create(who, { name: 'x' })) as { id: number }
  const saved = (await store.putGraph(who, a.id, GOOD_GRAPH, 0)) as { version: number }
  await store.publish(who, a.id, { version: saved.version, validate: () => [] })
  const source = createStudioSource({ store, runGraph: async () => { throw new Error('boom') }, modelDeps: () => ({ llm: async () => ({ text: '', usage: { prompt_tokens: 0, completion_tokens: 0 } }), agent: async () => ({ text: '', usage: { prompt_tokens: 0, completion_tokens: 0 } }) }), defaultModel: () => 'm', priceUsage: () => null })
  const kinds: (string | null)[] = []
  await runWithUsageScope({ email: OWNER, token: 't', kind: 'chat' as never, sessionId: null }, async () => {
    kinds.push(currentUsageScope()?.kind ?? null)
    await source.invoke(ctxOf(OWNER), `studio:${a.id}`, { message: 'x' }, callOpts())
    kinds.push(currentUsageScope()?.kind ?? null)
  })
  assert.deepEqual(kinds, ['chat', 'chat'])
})

test('an unreadable settings read is OFF for list, resolve and invoke (fail closed), logged once by code only', async () => {
  const lines: string[] = []
  const prev = (await import('../../../log.ts')).setLogWriter((l: string) => lines.push(l))
  try {
    const s = await setup()
    s.store.settings = async () => { throw Object.assign(new Error('pg://user:CANARY-R3@host'), { code: 'ECONNREFUSED' }) }
    assert.deepEqual(await s.source.list(ctxOf(OWNER)), [])
    assert.equal(await s.source.resolve(ctxOf(OWNER), s.key), null)
    const out = await s.source.invoke(ctxOf(OWNER, 'en'), s.key, { message: 'x' }, callOpts())
    assert.match(out.text, /turned off/)
    assert.equal(s.seen.length, 0)
    assert.ok(lines.some((l) => l.includes('ECONNREFUSED')), 'the code is logged')
    assert.ok(lines.every((l) => !l.includes('CANARY-R3')), 'the message never is')
    assert.equal(lines.filter((l) => l.includes('code=ECONNREFUSED')).length, 3, 'each failed settings read emits one code-only warning')
    const disabled = await setup({ settings: { catalog: false } })
    assert.deepEqual(out, await disabled.source.invoke(ctxOf(OWNER, 'en'), disabled.key, { message: 'x' }, callOpts()))
  } finally {
    ;(await import('../../../log.ts')).setLogWriter(prev)
  }
})
