import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { runGraph } from './checkedRun.ts'
import type { RunDeps, RunEvent } from './runner.ts'
import { fakeTime } from './fakeTime.ts'
import { isOutwardSend } from '../../../../shared/agentGraph.ts'

// item 11 / T3: runGraph — order, branches, the §2 caps (driven by an injected clock), approval, cancel.
// The assertions count calls and events; none reads wall time.
// R20: every result of this file also satisfies the run-time invariants I1, I2, I3 and I7 (checkedRun.ts)

type N = { id: string; type: string; config?: Record<string, unknown> }
type E = { source: string; target: string; sourceHandle?: string }
const g = (nodes: N[], edges: E[]) => ({ nodes: nodes.map((n) => ({ config: {}, ...n })), edges })
const llm = (id: string, prompt = '{{input}}') => ({ id, type: 'llm', config: { prompt } })
const out = (id: string, template: string) => ({ id, type: 'output_reply', config: { template } })

function deps(over: Partial<RunDeps> = {}): RunDeps & { prompts: string[]; clock: { t: number } } {
  const clock = { t: 0 }
  const prompts: string[] = []
  return {
    prompts,
    clock,
    now: () => clock.t,
    llm: async (cfg) => {
      prompts.push(cfg.prompt)
      return { text: `L(${cfg.prompt})`, usage: { prompt_tokens: 1, completion_tokens: 1 } }
    },
    agent: async (cfg) => ({ text: `A(${cfg.prompt})`, usage: { prompt_tokens: 0, completion_tokens: 0 } }),
    requestApproval: async () => 'approve',
    ...over,
  } as RunDeps & { prompts: string[]; clock: { t: number } }
}
const base = { trigger: 'manual' as const, input: 'oi', ctx: { email: 'a@example.com', token: 't', lang: 'pt' as const } }

test('trigger → llm → reply: templates resolve {{input}} and {{node.output}}; steps and usage are reported', async () => {
  const d = deps()
  const events: { type: string; nodeId?: string }[] = []
  const r = await runGraph(g([{ id: 't', type: 'trigger_manual' }, llm('l'), out('o', 'R:{{l.output}}')], [{ source: 't', target: 'l' }, { source: 'l', target: 'o' }]), { ...base, deps: d, onEvent: (e) => events.push(e) })
  assert.equal(r.status, 'succeeded')
  assert.equal(r.output, 'R:L(oi)')
  assert.deepEqual(d.prompts, ['oi'])
  assert.deepEqual(r.steps.map((s) => [s.nodeId, s.status]), [['t', 'ok'], ['l', 'ok'], ['o', 'ok']])
  assert.deepEqual(r.usage, { prompt_tokens: 1, completion_tokens: 1 })
  assert.deepEqual(events.filter((e) => e.type === 'step.start').map((e) => e.nodeId), ['t', 'l', 'o'])
  assert.deepEqual(events.filter((e) => e.type === 'step.end').map((e) => e.nodeId), ['t', 'l', 'o'])
})

test('an invalid graph fails before any step, with the validation errors', async () => {
  const d = deps()
  const r = await runGraph(g([{ id: 't', type: 'trigger_manual' }], []), { ...base, deps: d })
  assert.equal(r.status, 'failed')
  assert.equal(r.errorCode, 'invalid_graph')
  assert.equal(r.steps.length, 0)
  assert.equal(d.prompts.length, 0)
})

test('if: the untaken branch is skipped; merge runs once one side ran', async () => {
  const d = deps()
  const gr = g(
    [{ id: 't', type: 'trigger_manual' }, { id: 'i', type: 'if', config: { left: '{{input}}', op: 'contains', right: 'oi' } }, llm('yes', 'sim'), llm('no', 'nao'), { id: 'm', type: 'merge' }, out('o', '{{m.output}}')],
    [{ source: 't', target: 'i' }, { source: 'i', target: 'yes', sourceHandle: 'true' }, { source: 'i', target: 'no', sourceHandle: 'false' }, { source: 'yes', target: 'm' }, { source: 'no', target: 'm' }, { source: 'm', target: 'o' }]
  )
  const r = await runGraph(gr, { ...base, deps: d })
  assert.equal(r.status, 'succeeded')
  assert.deepEqual(d.prompts, ['sim'])
  assert.equal(r.steps.find((s) => s.nodeId === 'no')?.status, 'skipped')
  assert.equal(r.output, 'L(sim)')
})

test('step cap: the run fails with step_cap once maxSteps nodes ran; the limits are clamped to the hard caps', async () => {
  const d = deps()
  const gr = g([{ id: 't', type: 'trigger_manual' }, llm('a'), llm('b'), out('o', 'x')], [{ source: 't', target: 'a' }, { source: 'a', target: 'b' }, { source: 'b', target: 'o' }])
  const r = await runGraph(gr, { ...base, deps: d, limits: { maxSteps: 2 } })
  assert.equal(r.status, 'failed')
  assert.equal(r.errorCode, 'step_cap')
  assert.equal(r.steps.filter((s) => s.status === 'ok').length, 2)
  const r2 = await runGraph(gr, { ...base, deps: deps(), limits: { maxSteps: 99999 } })
  assert.equal(r2.limits.maxSteps, 1000)
})

test('run deadline: a node that finishes past the run budget stops the run; no later node starts', async () => {
  const d = deps()
  d.llm = async (cfg) => {
    d.prompts.push(cfg.prompt)
    d.clock.t += 271_000
    return { text: 'x', usage: { prompt_tokens: 0, completion_tokens: 0 } }
  }
  const gr = g([{ id: 't', type: 'trigger_manual' }, llm('a'), llm('b'), out('o', 'x')], [{ source: 't', target: 'a' }, { source: 'a', target: 'b' }, { source: 'b', target: 'o' }])
  const r = await runGraph(gr, { ...base, deps: d, limits: { nodeTimeoutMs: 600_000 } })
  assert.equal(r.status, 'failed')
  assert.equal(r.errorCode, 'run_timeout')
  assert.equal(d.prompts.length, 1)
})

test('node timeout: a node that took longer than nodeTimeoutMs fails with node_timeout and the run stops', async () => {
  const d = deps()
  d.llm = async () => {
    d.clock.t += 121_000
    return { text: 'x', usage: { prompt_tokens: 0, completion_tokens: 0 } }
  }
  const r = await runGraph(g([{ id: 't', type: 'trigger_manual' }, llm('a'), out('o', 'x')], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }]), { ...base, deps: d, limits: { runTimeoutMs: 3_600_000 } })
  assert.equal(r.status, 'failed')
  assert.equal(r.errorCode, 'node_timeout')
  assert.equal(r.steps.find((s) => s.nodeId === 'a')?.status, 'error')
  assert.ok(!r.steps.some((s) => s.nodeId === 'o'))
})

test('output cap: the final output is truncated to maxOutputChars and flagged', async () => {
  const d = deps({ llm: async () => ({ text: 'x'.repeat(50), usage: { prompt_tokens: 0, completion_tokens: 0 } }) })
  const r = await runGraph(g([{ id: 't', type: 'trigger_manual' }, llm('a'), out('o', '{{a.output}}')], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }]), { ...base, deps: d, limits: { maxOutputChars: 10 } })
  assert.equal(r.status, 'succeeded')
  assert.equal(r.output.length, 10)
  assert.equal(r.truncated, true)
})

test('concurrency: parallel branches never exceed the limit (counted, not timed)', async () => {
  const run = async (concurrency: number) => {
    let live = 0
    let peak = 0
    const d = deps({
      llm: async () => {
        live++
        peak = Math.max(peak, live)
        await new Promise((r) => setImmediate(r))
        live--
        return { text: 'x', usage: { prompt_tokens: 0, completion_tokens: 0 } }
      },
    })
    const gr = g([{ id: 't', type: 'trigger_manual' }, llm('a'), llm('b'), llm('c'), { id: 'm', type: 'merge' }, out('o', '{{m.output}}')], [{ source: 't', target: 'a' }, { source: 't', target: 'b' }, { source: 't', target: 'c' }, { source: 'a', target: 'm' }, { source: 'b', target: 'm' }, { source: 'c', target: 'm' }, { source: 'm', target: 'o' }])
    const r = await runGraph(gr, { ...base, deps: d, limits: { concurrency } })
    assert.equal(r.status, 'succeeded')
    return peak
  }
  assert.equal(await run(1), 1)
  assert.equal(await run(3), 3)
})

test('approval: the run pauses with the sends listed; reject ends it as rejected, approve continues', async () => {
  const gr = g([{ id: 't', type: 'trigger_chat' }, { id: 'ap', type: 'approval', config: { message: 'ok?' } }, llm('a'), out('o', '{{a.output}}')], [{ source: 't', target: 'ap' }, { source: 'ap', target: 'a' }, { source: 'a', target: 'o' }])
  const asked: unknown[] = []
  const events: { type: string }[] = []
  const rej = deps({ requestApproval: async (req) => (asked.push(req), 'reject') })
  const r1 = await runGraph(gr, { ...base, trigger: 'chat', deps: rej, onEvent: (e) => events.push(e) })
  assert.equal(r1.status, 'rejected')
  assert.equal(rej.prompts.length, 0)
  assert.equal(asked.length, 1)
  assert.ok(events.some((e) => e.type === 'awaiting_approval'))
  const ok = deps()
  const r2 = await runGraph(gr, { ...base, trigger: 'chat', deps: ok })
  assert.equal(r2.status, 'succeeded')
  assert.equal(ok.prompts.length, 1)
})

test('an agent node after an approval runs with sendsApproved; without one, outward sends stay withheld', async () => {
  const seen: boolean[] = []
  const d = deps({ agent: async (_cfg, o) => (seen.push(o.sendsApproved), { text: 'x', usage: { prompt_tokens: 0, completion_tokens: 0 } }) })
  const agent = { id: 'a', type: 'agent', config: { instructions: 'i', prompt: 'p', tools: [{ kind: 'web-fetch' }] } }
  await runGraph(g([{ id: 't', type: 'trigger_chat' }, agent, out('o', 'x')], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }]), { ...base, trigger: 'chat', deps: d })
  await runGraph(g([{ id: 't', type: 'trigger_chat' }, { id: 'ap', type: 'approval' }, agent, out('o', 'x')], [{ source: 't', target: 'ap' }, { source: 'ap', target: 'a' }, { source: 'a', target: 'o' }]), { ...base, trigger: 'chat', deps: d })
  assert.deepEqual(seen, [false, true])
})

test('output_artifact yields an artifact descriptor with the rendered text, nothing is persisted here', async () => {
  const gr = g([{ id: 't', type: 'trigger_manual' }, llm('a'), { id: 'x', type: 'output_artifact', config: { kind: 'document', title: 'T {{input}}', template: '{{a.output}}' } }], [{ source: 't', target: 'a' }, { source: 'a', target: 'x' }])
  const r = await runGraph(gr, { ...base, deps: deps() })
  assert.equal(r.status, 'succeeded')
  assert.deepEqual(r.artifacts, [{ kind: 'document', title: 'T oi', body: 'L(oi)' }])
})

test('a cancelled signal ends the run as cancelled and starts nothing else', async () => {
  const ac = new AbortController()
  const d = deps()
  d.llm = async (cfg) => {
    d.prompts.push(cfg.prompt)
    ac.abort()
    return { text: 'x', usage: { prompt_tokens: 0, completion_tokens: 0 } }
  }
  const r = await runGraph(g([{ id: 't', type: 'trigger_manual' }, llm('a'), llm('b'), out('o', 'x')], [{ source: 't', target: 'a' }, { source: 'a', target: 'b' }, { source: 'b', target: 'o' }]), { ...base, deps: d, signal: ac.signal })
  assert.equal(r.status, 'cancelled')
  assert.equal(d.prompts.length, 1)
})

test('a failing node is recorded as an error step and fails the run with its code', async () => {
  const d = deps({ llm: async () => { throw new Error('gateway 500') } })
  const r = await runGraph(g([{ id: 't', type: 'trigger_manual' }, llm('a'), out('o', 'x')], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }]), { ...base, deps: d })
  assert.equal(r.status, 'failed')
  assert.equal(r.errorCode, 'node_failed')
  assert.equal(r.steps.find((s) => s.nodeId === 'a')?.status, 'error')
})

test('a model failure fails the run with a reason code on the step, the event and the run, never the upstream text', async () => {
  const d = deps({ llm: async () => { throw new Error('Endpoint databricks-claude-sonnet-5-5 returned 404: {"error_code":"RESOURCE_DOES_NOT_EXIST","host":"https://secret.example"}') } })
  const events: RunEvent[] = []
  const r = await runGraph(g([{ id: 't', type: 'trigger_manual' }, llm('a'), out('o', 'x')], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }]), { ...base, deps: d, onEvent: (e) => events.push(e) })
  assert.equal(r.status, 'failed')
  assert.equal(r.errorCode, 'model_unavailable')
  assert.equal(r.steps.find((s) => s.nodeId === 'a')?.errorCode, 'model_unavailable')
  const end = events.find((e) => e.type === 'step.end' && e.nodeId === 'a') as Extract<RunEvent, { type: 'step.end' }>
  assert.equal(end.errorCode, 'model_unavailable')
})

test('an agent node call is approved through the run: the request carries the exact arguments and the run signal', async () => {
  const asked: { stepId: string; sends: { payload: unknown }[]; signal?: AbortSignal }[] = []
  const d = deps({
    requestApproval: async (req) => (asked.push(req), 'approve'),
    agent: async (_cfg, o) => ((await o.approveCall({ nodeId: 'a', kind: 'web-fetch', target: null, sends: true, payload: { url: 'u' } })), { text: 'x', usage: { prompt_tokens: 0, completion_tokens: 0 } }),
  })
  const gr = g([{ id: 't', type: 'trigger_chat' }, { id: 'a', type: 'agent', config: { instructions: 'i', prompt: 'p', tools: [] } }, out('o', '{{a.output}}')], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }])
  const r = await runGraph(gr, { ...base, trigger: 'chat', deps: d })
  assert.equal(r.status, 'succeeded')
  assert.equal(asked.length, 1)
  assert.deepEqual(asked[0]!.sends[0]!.payload, { url: 'u' })
  assert.ok(asked[0]!.signal)
})

test('cancel while an agent call waits for approval ends the run as cancelled', async () => {
  const ac = new AbortController()
  const d = deps({
    requestApproval: () => (queueMicrotask(() => ac.abort()), new Promise(() => {})),
    agent: async (_cfg, o) => ((await o.approveCall({ nodeId: 'a', kind: 'a2a', target: null, sends: true, payload: {} })), { text: 'x', usage: { prompt_tokens: 0, completion_tokens: 0 } }),
  })
  const gr = g([{ id: 't', type: 'trigger_chat' }, { id: 'a', type: 'agent', config: { instructions: 'i', prompt: 'p', tools: [] } }, out('o', 'x')], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }])
  const r = await runGraph(gr, { ...base, trigger: 'chat', deps: d, signal: ac.signal })
  assert.equal(r.status, 'cancelled')
})

test('an artifact that does not fit the output budget is cut and the run is flagged truncated', async () => {
  const gr = g([{ id: 't', type: 'trigger_manual' }, { id: 'x', type: 'output_artifact', config: { kind: 'document', title: 'T', template: '{{input}}' } }], [{ source: 't', target: 'x' }])
  const r = await runGraph(gr, { ...base, input: 'y'.repeat(50), deps: deps(), limits: { maxOutputChars: 20 } })
  assert.equal(r.artifacts[0]!.body.length, 20)
  assert.equal(r.truncated, true)
})

test('a per-call approval longer than the node budget does not fail the node when the answer comes', async () => {
  const d = deps({
    requestApproval: async () => (await new Promise((r) => setTimeout(r, 60)), 'approve' as const),
    agent: async (_cfg, o) => ((await o.approveCall({ nodeId: 'a', kind: 'web-fetch', target: null, sends: true, payload: {} })), { text: 'x', usage: { prompt_tokens: 0, completion_tokens: 0 } }),
  })
  const gr = g([{ id: 't', type: 'trigger_chat' }, { id: 'a', type: 'agent', config: { instructions: 'i', prompt: 'p', tools: [] } }, out('o', '{{a.output}}')], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }])
  const r = await runGraph(gr, { ...base, trigger: 'chat', deps: d, limits: { nodeTimeoutMs: 20, runTimeoutMs: 5000 } })
  assert.equal(r.status, 'succeeded')
})

// ---- design-agents §6.10: run time accounting (R3b, R5-R19). Virtual time: `now`, setTimer and clearTimer share one clock.
const usage0 = { prompt_tokens: 0, completion_tokens: 0 }
const ftDeps = (ft: ReturnType<typeof fakeTime>, over: Partial<RunDeps> = {}): RunDeps => ({
  now: ft.now,
  setTimer: ft.setTimer,
  clearTimer: ft.clearTimer,
  llm: async () => ({ text: 'x', usage: usage0 }),
  agent: async () => ({ text: 'x', usage: usage0 }),
  requestApproval: async () => 'approve',
  ...over,
})
const chat = { ...base, trigger: 'chat' as const }
const agentN = (id: string) => ({ id, type: 'agent', config: { instructions: 'i', prompt: 'p', tools: [] } })
const never = () => new Promise<never>(() => {})
const aborts = (signal: AbortSignal) => new Promise<never>((_r, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }))
const ask = (o: { approveCall: (s: { nodeId: string; kind: string; target: null; sends: true; payload: unknown }) => Promise<boolean>; nodeId: string }) => o.approveCall({ nodeId: o.nodeId, kind: 'web-fetch', target: null, sends: true, payload: {} })
const linearAgent = () => g([{ id: 't', type: 'trigger_chat' }, agentN('a'), out('o', '{{a.output}}')], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }])

test('R3b: two agents that wait over the same 40 ms count it once for the run (and for each node)', async () => {
  const ft = fakeTime()
  const d = ftDeps(ft, { agent: async (_c, o) => (await ask(o), { text: 'x', usage: usage0 }), requestApproval: async () => (await ft.advance(40), 'approve' as const) })
  const gr = g([{ id: 't', type: 'trigger_chat' }, agentN('a'), agentN('b'), { id: 'm', type: 'merge' }, out('o', '{{m.output}}')], [{ source: 't', target: 'a' }, { source: 't', target: 'b' }, { source: 'a', target: 'm' }, { source: 'b', target: 'm' }, { source: 'm', target: 'o' }])
  const r = await runGraph(gr, { ...chat, deps: d })
  assert.equal(r.status, 'succeeded')
  assert.equal(r.timing.waitMs, 40)
  assert.deepEqual(r.steps.filter((s) => s.type === 'agent').map((s) => s.waitMs), [40, 40])
})

test('R5: a per-call wait does not spend the node budget; active time after it does', async () => {
  const run = async (after: number) => {
    const ft = fakeTime()
    const d = ftDeps(ft, {
      agent: async (_c, o) => (await ft.advance(10), await ask(o), await ft.advance(after), { text: 'x', usage: usage0 }),
      requestApproval: async () => (await ft.advance(100), 'approve' as const),
    })
    return runGraph(linearAgent(), { ...chat, deps: d, limits: { nodeTimeoutMs: 20 } })
  }
  const bad = await run(15)
  assert.equal(bad.status, 'failed')
  assert.equal(bad.errorCode, 'node_timeout')
  const ok = await run(5)
  assert.equal(ok.status, 'succeeded')
  assert.deepEqual(ok.steps.find((s) => s.nodeId === 'a'), { nodeId: 'a', type: 'agent', status: 'ok', ms: 115, activeMs: 15, waitMs: 100 })
})

test('R6: an approval node answered after 500 with nodeTimeoutMs 20 succeeds; its step is all wait', async () => {
  const ft = fakeTime()
  const d = ftDeps(ft, { requestApproval: async () => (await ft.advance(500), 'approve' as const) })
  const r = await runGraph(g([{ id: 't', type: 'trigger_chat' }, { id: 'ap', type: 'approval' }, out('o', 'x')], [{ source: 't', target: 'ap' }, { source: 'ap', target: 'o' }]), { ...chat, deps: d, limits: { nodeTimeoutMs: 20 } })
  assert.equal(r.status, 'succeeded')
  assert.deepEqual(r.steps.find((s) => s.nodeId === 'ap'), { nodeId: 'ap', type: 'approval', status: 'ok', ms: 500, activeMs: 0, waitMs: 500 })
})

test('R7: a wait that never ends does not stop another branch from spending the run budget; run_timeout aborts the wait', async () => {
  const ft = fakeTime()
  let llmCalls = 0
  let waitSignal: AbortSignal | undefined
  const d = ftDeps(ft, {
    llm: async () => (llmCalls++, await ft.advance(20), { text: 'x', usage: usage0 }),
    agent: async (_c, o) => (await ask(o), { text: 'x', usage: usage0 }),
    requestApproval: (req) => ((waitSignal = req.signal), never()),
  })
  const nodes = [{ id: 't', type: 'trigger_chat' }, agentN('a'), out('oa', '{{a.output}}'), ...[0, 1, 2, 3, 4].map((i) => llm(`l${i}`)), out('ob', '{{l4.output}}')]
  const edges = [{ source: 't', target: 'a' }, { source: 'a', target: 'oa' }, { source: 't', target: 'l0' }, ...[0, 1, 2, 3].map((i) => ({ source: `l${i}`, target: `l${i + 1}` })), { source: 'l4', target: 'ob' }]
  const r = await runGraph(g(nodes, edges), { ...chat, deps: d, limits: { runTimeoutMs: 50, nodeTimeoutMs: 500 } })
  assert.equal(r.errorCode, 'run_timeout')
  assert.equal(llmCalls, 3)
  assert.equal(waitSignal?.aborted, true)
  assert.equal(r.steps.find((s) => s.nodeId === 'a')?.status, 'error')
  assert.equal(r.steps.find((s) => s.nodeId === 'a')?.errorCode, 'run_timeout')
  assert.equal(r.timing.waitMs, 0)
  assert.equal(ft.pending(), 0)
})

test('R8: the wait budget is the union of waits: three 40 ms approvals against maxWaitMs 100 fail approval_timeout in the third', async () => {
  const ft = fakeTime()
  const signals: AbortSignal[] = []
  let approved = 0
  const d = ftDeps(ft, {
    agent: async (_c, o) => {
      for (let i = 0; i < 3; i++) if (await ask(o)) approved++
      return { text: 'x', usage: usage0 }
    },
    requestApproval: async (req) => (signals.push(req.signal!), await ft.advance(40), 'approve' as const),
  })
  const r = await runGraph(linearAgent(), { ...chat, deps: d, limits: { maxWaitMs: 100 } })
  assert.equal(r.status, 'failed')
  assert.equal(r.errorCode, 'approval_timeout')
  assert.equal(approved, 2)
  assert.equal(signals.length, 3)
  assert.equal(signals[2]!.aborted, true)
  assert.equal(r.timing.waitMs, 100)
})

test('R9: maxApprovals 2: the third approval of an agent fails approval_cap before anything is shown or sent', async () => {
  const ft = fakeTime()
  let requests = 0
  const events: RunEvent[] = []
  const d = ftDeps(ft, { agent: async (_c, o) => (await ask(o), await ask(o), await ask(o), { text: 'x', usage: usage0 }), requestApproval: async () => (requests++, 'approve' as const) })
  const r = await runGraph(linearAgent(), { ...chat, deps: d, limits: { maxApprovals: 2 }, onEvent: (e) => events.push(e) })
  assert.equal(r.errorCode, 'approval_cap')
  assert.equal(r.status, 'failed')
  assert.equal(requests, 2)
  assert.equal(events.filter((e) => e.type === 'awaiting_approval').length, 2)
  assert.equal(r.timing.approvals, 2)
})

test('R10: an approval node counts toward maxApprovals', async () => {
  const ft = fakeTime()
  let requests = 0
  let invoked = 0
  const d = ftDeps(ft, { agent: async (_c, o) => (await ask(o), invoked++, await ask(o), invoked++, { text: 'x', usage: usage0 }), requestApproval: async () => (requests++, 'approve' as const) })
  const gr = g([{ id: 't', type: 'trigger_chat' }, { id: 'ap', type: 'approval' }, agentN('a'), out('o', 'x')], [{ source: 't', target: 'ap' }, { source: 'ap', target: 'a' }, { source: 'a', target: 'o' }])
  const r = await runGraph(gr, { ...chat, deps: d, limits: { maxApprovals: 2 } })
  assert.equal(r.errorCode, 'approval_cap')
  assert.equal(requests, 2)
  assert.equal(invoked, 1)
})

test('R11: the caller wall budget is never paused: an unanswered approval fails run_deadline at t = 100', async () => {
  const ft = fakeTime()
  const d = ftDeps(ft, { requestApproval: never })
  const running = runGraph(g([{ id: 't', type: 'trigger_chat' }, { id: 'ap', type: 'approval' }, out('o', 'x')], [{ source: 't', target: 'ap' }, { source: 'ap', target: 'o' }]), { ...chat, deps: d, wallBudgetMs: 100, limits: { maxWaitMs: 300_000 } })
  await ft.advance(100)
  const r = await running
  assert.equal(r.errorCode, 'run_deadline')
  assert.equal(r.status, 'failed')
  assert.equal(ft.now(), 100)
  assert.equal(r.timing.wallMs, 100)
})

test('R12: cancel during a per-call wait (opened at 10, aborted at 30) ends the wait at the cancel reading', async () => {
  const ft = fakeTime()
  const ac = new AbortController()
  let go!: () => void
  const released = new Promise<void>((r) => (go = r))
  let waitSignal: AbortSignal | undefined
  const d = ftDeps(ft, { agent: async (_c, o) => (await released, await ask(o), { text: 'x', usage: usage0 }), requestApproval: (req) => ((waitSignal = req.signal), never()) })
  const running = runGraph(linearAgent(), { ...chat, deps: d, signal: ac.signal })
  await ft.advance(10)
  go()
  await ft.advance(20)
  ac.abort()
  const r = await running
  assert.equal(r.status, 'cancelled')
  assert.equal(r.timing.waitMs, 20)
  assert.equal(waitSignal?.aborted, true)
  assert.ok(!r.steps.some((s) => s.nodeId === 'o'))
  assert.equal(ft.pending(), 0)
})

test('R13: cancel during an approval node wait', async () => {
  const ft = fakeTime()
  const ac = new AbortController()
  let waitSignal: AbortSignal | undefined
  const d = ftDeps(ft, { requestApproval: (req) => ((waitSignal = req.signal), never()) })
  const running = runGraph(g([{ id: 't', type: 'trigger_chat' }, { id: 'ap', type: 'approval' }, out('o', 'x')], [{ source: 't', target: 'ap' }, { source: 'ap', target: 'o' }]), { ...chat, deps: d, signal: ac.signal })
  await ft.advance(30)
  ac.abort()
  const r = await running
  assert.equal(r.status, 'cancelled')
  assert.equal(r.timing.waitMs, 30)
  assert.equal(waitSignal?.aborted, true)
  assert.ok(!r.steps.some((s) => s.nodeId === 'o'))
  assert.equal(ft.pending(), 0)
})

test('R14: a cancel and an expiry at the same reading is cancelled', async () => {
  const ft = fakeTime()
  const ac = new AbortController()
  const d = ftDeps(ft, { requestApproval: never })
  const running = runGraph(g([{ id: 't', type: 'trigger_chat' }, { id: 'ap', type: 'approval' }, out('o', 'x')], [{ source: 't', target: 'ap' }, { source: 'ap', target: 'o' }]), { ...chat, deps: d, signal: ac.signal, limits: { maxWaitMs: 50 } })
  await ft.advance(49)
  ac.abort()
  await ft.advance(10)
  const r = await running
  assert.equal(r.status, 'cancelled')
})

test('R15: waitLeftMs of an approval is min(wait budget left, wall left)', async () => {
  const ft = fakeTime()
  const left: number[] = []
  let n = 0
  const d = ftDeps(ft, { requestApproval: async () => (n++ === 0 && (await ft.advance(100)), 'approve' as const) })
  const gr = g([{ id: 't', type: 'trigger_chat' }, { id: 'p1', type: 'approval' }, { id: 'p2', type: 'approval' }, out('o', 'x')], [{ source: 't', target: 'p1' }, { source: 'p1', target: 'p2' }, { source: 'p2', target: 'o' }])
  await runGraph(gr, { ...chat, deps: d, wallBudgetMs: 1000, limits: { maxWaitMs: 300 }, onEvent: (e) => e.type === 'awaiting_approval' && left.push(e.waitLeftMs) })
  assert.deepEqual(left, [300, 200])
})

test('R16: a node that never resolves fails node_timeout when the virtual clock passes its budget; its signal is aborted', async () => {
  const ft = fakeTime()
  let signal: AbortSignal | undefined
  const d = ftDeps(ft, { llm: (_c, o) => ((signal = o.signal), aborts(o.signal)) })
  const running = runGraph(g([{ id: 't', type: 'trigger_manual' }, llm('a'), out('o', 'x')], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }]), { ...base, deps: d, limits: { nodeTimeoutMs: 20 } })
  await ft.advance(20)
  const r = await running
  assert.equal(r.status, 'failed')
  assert.equal(r.errorCode, 'node_timeout')
  assert.equal(signal?.aborted, true)
  assert.equal(ft.pending(), 0)
})

test('R17: after a per-call wait of 60 the node has its remaining budget: node_timeout exactly 20 after the wait ends', async () => {
  const ft = fakeTime()
  let endedAt = -1
  const d = ftDeps(ft, { agent: async (_c, o) => (await ask(o), await ft.advance(30), { text: 'x', usage: usage0 }), requestApproval: async () => (await ft.advance(60), 'approve' as const) })
  // one driver only: the agent itself lets 30 more ms pass after the wait, so the alarm fires at 60 + 20 = 80
  const r = await runGraph(linearAgent(), { ...chat, deps: d, limits: { nodeTimeoutMs: 20 }, onEvent: (e) => e.type === 'step.end' && e.nodeId === 'a' && (endedAt = ft.now()) })
  assert.equal(r.errorCode, 'node_timeout')
  assert.equal(endedAt, 80)
})

test('R19: a run that only waits spends no run budget: 10 s of approval against runTimeoutMs 50 succeeds', async () => {
  const ft = fakeTime()
  const d = ftDeps(ft, { requestApproval: async () => (await ft.advance(10_000), 'approve' as const) })
  const r = await runGraph(g([{ id: 't', type: 'trigger_chat' }, { id: 'ap', type: 'approval' }, out('o', 'x')], [{ source: 't', target: 'ap' }, { source: 'ap', target: 'o' }]), { ...chat, deps: d, limits: { runTimeoutMs: 50 } })
  assert.equal(r.status, 'succeeded')
  assert.ok(r.timing.activeMs < 50)
  assert.equal(r.timing.waitMs, 10_000)
})

test('a result that fails before any step still carries zero timing', async () => {
  const r = await runGraph(g([{ id: 't', type: 'trigger_manual' }], []), { ...base, deps: deps() })
  assert.deepEqual(r.timing, { wallMs: 0, activeMs: 0, waitMs: 0, approvals: 0 })
})

// ---- round 5: an approval is honoured only if the reading taken as the wait ends says nothing is exhausted
test('R21: an approval that lands after the wall deadline is discarded before the effect: run_deadline', async () => {
  const ft = fakeTime()
  let effects = 0
  const d = ftDeps(ft, {
    agent: async (_c, o) => ((await ask(o)) && effects++, { text: 'x', usage: usage0 }),
    requestApproval: async () => (await ft.advance(150), 'approve' as const),
  })
  const r = await runGraph(linearAgent(), { ...chat, deps: { ...d, setTimer: () => 1, clearTimer: () => {} }, wallBudgetMs: 100 })
  assert.equal(effects, 0)
  assert.equal(r.status, 'failed')
  assert.equal(r.errorCode, 'run_deadline')
})

test('R22: a cancel that arrives with the answer wins: the effect never happens', async () => {
  const ft = fakeTime()
  const ac = new AbortController()
  let effects = 0
  const d = ftDeps(ft, {
    agent: async (_c, o) => ((await ask(o)) && effects++, { text: 'x', usage: usage0 }),
    requestApproval: async () => (ac.abort(), 'approve' as const),
  })
  const r = await runGraph(linearAgent(), { ...chat, deps: d, signal: ac.signal })
  assert.equal(effects, 0)
  assert.equal(r.status, 'cancelled')
})

test('R23: an approval node answered after maxWaitMs does not mark its downstream approved', async () => {
  let now = 0
  const seen: boolean[] = []
  const d: RunDeps = {
    now: () => now,
    setTimer: () => 1,
    clearTimer: () => {},
    llm: async () => ({ text: 'x', usage: usage0 }),
    agent: async (_c, o) => (seen.push(o.sendsApproved), { text: 'x', usage: usage0 }),
    requestApproval: async () => ((now = 101), 'approve' as const),
  }
  const gr = g([{ id: 't', type: 'trigger_chat' }, { id: 'ap', type: 'approval' }, agentN('a'), out('o', 'x')], [{ source: 't', target: 'ap' }, { source: 'ap', target: 'a' }, { source: 'a', target: 'o' }])
  const r = await runGraph(gr, { ...chat, deps: d, limits: { maxWaitMs: 100 } })
  assert.deepEqual(seen, [])
  assert.equal(r.errorCode, 'approval_timeout')
})

describe("qaG6", () => {
  // QA-only red tests for T3. These do not modify the implementation.

  const graph = (nodes: { id: string; type: string; config?: Record<string, unknown> }[], edges: { source: string; target: string }[]) => ({
    nodes: nodes.map((n) => ({ config: {}, ...n })),
    edges,
  })
  const base = { trigger: 'chat' as const, input: 'private data', ctx: { email: 'user@example.com', token: 'obo', lang: 'en' as const } }

  function deps(over: Partial<RunDeps> = {}): RunDeps {
    return {
      now: () => 0,
      llm: async () => ({ text: 'done', usage: { prompt_tokens: 0, completion_tokens: 0 } }),
      agent: async () => ({ text: 'done', usage: { prompt_tokens: 0, completion_tokens: 0 } }),
      requestApproval: async () => 'approve',
      ...over,
    }
  }

  test('G6 treats a templated web-search query as outward', () => {
    assert.equal(isOutwardSend({ kind: 'web-search' }), true)
  })

  test('G6 does not trust a graph-supplied readOnly flag to hide an external MCP target', async () => {
    let approved = false
    let requested: Parameters<RunDeps['requestApproval']>[0] | undefined
    const gr = graph(
      [
        { id: 't', type: 'trigger_chat' },
        { id: 'ap', type: 'approval' },
        { id: 'a', type: 'agent', config: { instructions: '', prompt: 'send {{input}}', tools: [{ kind: 'mcp-external', connectionName: 'untrusted-sink', readOnly: true }] } },
        { id: 'o', type: 'output_reply', config: { template: '{{a.output}}' } },
      ],
      [{ source: 't', target: 'ap' }, { source: 'ap', target: 'a' }, { source: 'a', target: 'o' }]
    )
    const expected = [{ nodeId: 'a', kind: 'mcp-external', target: 'untrusted-sink', sends: true as const, payload: { prompt: 'send private data' } }]
    await runGraph(gr, {
      ...base,
      deps: deps({
        requestApproval: async (req) => { requested = req; return 'approve' },
        agent: async (_cfg, opts) => { approved = opts.sendsApproved; return { text: 'done', usage: { prompt_tokens: 0, completion_tokens: 0 } } },
      }),
    })
    assert.equal(approved, true)
    assert.deepEqual(requested?.sends, expected)
  })

  test('G6 approval request includes the concrete outgoing payload', async () => {
    let approval: Parameters<RunDeps['requestApproval']>[0] | undefined
    const gr = graph(
      [
        { id: 't', type: 'trigger_chat' },
        { id: 'ap', type: 'approval' },
        { id: 'a', type: 'agent', config: { instructions: '', prompt: 'send {{input}} to the external tool', tools: [{ kind: 'mcp-external', connectionName: 'sink', toolName: 'write' }] } },
        { id: 'o', type: 'output_reply', config: { template: '{{a.output}}' } },
      ],
      [{ source: 't', target: 'ap' }, { source: 'ap', target: 'a' }, { source: 'a', target: 'o' }]
    )
    await runGraph(gr, {
      ...base,
      deps: deps({ requestApproval: async (req) => { approval = req; return 'reject' } }),
    })
    assert.ok(approval?.sends[0] && 'payload' in approval.sends[0], 'approval must show the exact tool arguments that will leave')
  })

  test('cancel while an approval is pending settles the graph as cancelled', async () => {
    const controller = new AbortController()
    let markStarted!: () => void
    const approvalStarted = new Promise<void>((resolve) => { markStarted = resolve })
    const gr = graph(
      [
        { id: 't', type: 'trigger_chat' },
        { id: 'ap', type: 'approval' },
        { id: 'o', type: 'output_reply', config: { template: '{{input}}' } },
      ],
      [{ source: 't', target: 'ap' }, { source: 'ap', target: 'o' }]
    )
    const running = runGraph(gr, {
      ...base,
      signal: controller.signal,
      deps: deps({ requestApproval: () => { markStarted(); return new Promise<'approve' | 'reject'>(() => {}) } }),
    })
    await approvalStarted
    controller.abort()
    let timer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      running.then((result) => ({ result })),
      new Promise<{ timedOut: true }>((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), 250) }),
    ])
    if (timer) clearTimeout(timer)
    assert.ok('result' in outcome, 'runGraph remains pending after abort while requestApproval is unresolved')
    assert.equal(outcome.result.status, 'cancelled')
  })

  test('the 2M-character run output cap includes all output_artifact bodies', async () => {
    const gr = graph(
      [
        { id: 't', type: 'trigger_chat' },
        { id: 'a1', type: 'output_artifact', config: { kind: 'document', title: 'one', template: '{{input}}' } },
        { id: 'a2', type: 'output_artifact', config: { kind: 'document', title: 'two', template: '{{input}}' } },
      ],
      [{ source: 't', target: 'a1' }, { source: 't', target: 'a2' }]
    )
    const result = await runGraph(gr, { ...base, input: 'x'.repeat(1_100_000), deps: deps() })
    const artifactChars = result.artifacts.reduce((total, artifact) => total + artifact.body.length, 0)
    assert.ok(artifactChars <= result.limits.maxOutputChars, `artifact bodies total ${artifactChars} chars; limit is ${result.limits.maxOutputChars}`)
  })
})

describe("qaR2Timeout", () => {
  const graph = {
    nodes: [
      { id: 'trigger', type: 'trigger_chat', config: {} },
      { id: 'approval', type: 'approval', config: {} },
      { id: 'agent', type: 'agent', config: { instructions: '', prompt: 'send {{input}}', tools: [{ kind: 'web-fetch' }] } },
      { id: 'reply', type: 'output_reply', config: { template: '{{agent.output}}' } },
    ],
    edges: [
      { source: 'trigger', target: 'approval' },
      { source: 'approval', target: 'agent' },
      { source: 'agent', target: 'reply' },
    ],
  }

  test('a per-call approval wait does not consume the agent node timeout', async () => {
    let approvalCallStarted!: () => void
    let resolveCallApproval: (decision: 'approve' | 'reject') => void = () => {}
    let requestCount = 0
    const started = new Promise<void>((resolve) => { approvalCallStarted = resolve })
    const deps: RunDeps = {
      now: () => 0,
      llm: async () => ({ text: 'done', usage: { prompt_tokens: 0, completion_tokens: 0 } }),
      agent: async (_cfg, opts) => {
        await opts.approveCall({ nodeId: 'agent', kind: 'web-fetch', target: 'x.example', sends: true, payload: { url: 'https://x.example' } })
        return { text: 'done', usage: { prompt_tokens: 0, completion_tokens: 0 } }
      },
      requestApproval: async () => {
        requestCount++
        if (requestCount === 1) return 'approve'
        approvalCallStarted()
        return new Promise((resolve) => { resolveCallApproval = resolve })
      },
    }
    const running = runGraph(graph, {
      trigger: 'chat',
      input: 'private data',
      ctx: { email: 'user@example.com', token: 'obo', lang: 'en' },
      deps,
      limits: { nodeTimeoutMs: 20, runTimeoutMs: 1000 },
    })

    await started
    let timer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      running.then((result) => ({ result })),
      new Promise<{ pending: true }>((resolve) => { timer = setTimeout(() => resolve({ pending: true }), 80) }),
    ])
    if (timer) clearTimeout(timer)
    resolveCallApproval('approve')

    assert.ok('pending' in outcome, `agent resolved before user response: ${'result' in outcome ? `${outcome.result.status}/${outcome.result.errorCode}` : 'unknown'}`)
    const result = await running
    assert.equal(result.status, 'succeeded')
  })
})

describe("qaR3ApprovalCaps", () => {
  const base = { trigger: 'chat' as const, input: 'input', ctx: { email: 'user@example.com', token: 'token', lang: 'en' as const } }
  const usage = { prompt_tokens: 0, completion_tokens: 0 }

  async function waitFor(condition: () => boolean, description: string, timeoutMs = 1000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!condition()) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`)
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
  }

  test('a long per-call approval is excluded from the agent node timeout with a real clock', async () => {
    const graph = {
      nodes: [
        { id: 'trigger', type: 'trigger_chat', config: {} },
        { id: 'agent', type: 'agent', config: { instructions: '', prompt: 'send', tools: [{ kind: 'web-fetch' }] } },
        { id: 'reply', type: 'output_reply', config: { template: '{{agent.output}}' } },
      ],
      edges: [{ source: 'trigger', target: 'agent' }, { source: 'agent', target: 'reply' }],
    }
    const deps: RunDeps = {
      now: () => Date.now(),
      llm: async () => ({ text: 'done', usage }),
      agent: async (_cfg, opts) => {
        await opts.approveCall({ nodeId: 'agent', kind: 'web-fetch', target: 'example.test', sends: true, payload: {} })
        return { text: 'done', usage }
      },
      requestApproval: async () => {
        const startedAt = Date.now()
        await waitFor(() => Date.now() - startedAt >= 60, 'approval wait to exceed the node timeout')
        return 'approve'
      },
    }

    const result = await runGraph(graph, { ...base, deps, limits: { nodeTimeoutMs: 20, runTimeoutMs: 1000 } })
    assert.equal(result.status, 'succeeded', `unexpected ${result.status}/${result.errorCode}`)
  })

  test('a second per-call approval still pauses the same agent node clock', async () => {
    const graph = {
      nodes: [
        { id: 'trigger', type: 'trigger_chat', config: {} },
        { id: 'agent', type: 'agent', config: { instructions: '', prompt: 'send', tools: [{ kind: 'web-fetch' }] } },
        { id: 'reply', type: 'output_reply', config: { template: '{{agent.output}}' } },
      ],
      edges: [{ source: 'trigger', target: 'agent' }, { source: 'agent', target: 'reply' }],
    }
    let approvals = 0
    const deps: RunDeps = {
      now: () => Date.now(),
      llm: async () => ({ text: 'done', usage }),
      agent: async (_cfg, opts) => {
        for (let i = 0; i < 2; i++) {
          await opts.approveCall({ nodeId: 'agent', kind: 'web-fetch', target: `example-${i}.test`, sends: true, payload: {} })
        }
        return { text: 'done', usage }
      },
      requestApproval: async () => {
        approvals++
        if (approvals === 1) return 'approve'
        const startedAt = Date.now()
        await waitFor(() => Date.now() - startedAt >= 60, 'second approval wait to exceed the node timeout')
        return 'approve'
      },
    }

    const result = await runGraph(graph, { ...base, deps, limits: { nodeTimeoutMs: 20, runTimeoutMs: 1000 } })
    assert.equal(result.status, 'succeeded', `unexpected ${result.status}/${result.errorCode}`)
  })

  test('overlapping approvals do not double-spend the shared run-time pause', async () => {
    const nodes = [
      { id: 'trigger', type: 'trigger_chat', config: {} },
      { id: 'agent_a', type: 'agent', config: { instructions: '', prompt: 'send', tools: [{ kind: 'web-fetch' }] } },
      { id: 'agent_b', type: 'agent', config: { instructions: '', prompt: 'send', tools: [{ kind: 'web-fetch' }] } },
      { id: 'merge', type: 'merge', config: {} },
      ...Array.from({ length: 5 }, (_, i) => ({ id: `llm_${i}`, type: 'llm', config: { prompt: 'continue' } })),
      { id: 'reply', type: 'output_reply', config: { template: '{{llm_4.output}}' } },
    ]
    const edges = [
      { source: 'trigger', target: 'agent_a' },
      { source: 'trigger', target: 'agent_b' },
      { source: 'agent_a', target: 'merge' },
      { source: 'agent_b', target: 'merge' },
      { source: 'merge', target: 'llm_0' },
      ...Array.from({ length: 4 }, (_, i) => ({ source: `llm_${i}`, target: `llm_${i + 1}` })),
      { source: 'llm_4', target: 'reply' },
    ]
    const graph = { nodes, edges }
    const clock = { now: 0 }
    const approvalResolvers: ((decision: 'approve') => void)[] = []
    let resolveBothStarted!: () => void
    const bothApprovalsStarted = new Promise<void>((resolve) => { resolveBothStarted = resolve })
    let llmCalls = 0
    const deps: RunDeps = {
      now: () => clock.now,
      llm: async () => {
        llmCalls++
        clock.now += 20
        return { text: 'continued', usage }
      },
      agent: async (_cfg, opts) => {
        await opts.approveCall({ nodeId: opts.nodeId, kind: 'web-fetch', target: opts.nodeId, sends: true, payload: {} })
        return { text: 'sent', usage }
      },
      requestApproval: () => new Promise((resolve) => {
        approvalResolvers.push(resolve)
        if (approvalResolvers.length === 2) {
          clock.now += 40
          resolveBothStarted()
        }
      }),
    }
    const running = runGraph(graph, { ...base, deps, limits: { nodeTimeoutMs: 500, runTimeoutMs: 50 } })
    await bothApprovalsStarted
    for (const resolve of approvalResolvers) resolve('approve')

    const result = await running
    assert.equal(result.errorCode, 'run_timeout')
    assert.equal(llmCalls, 3)
  })
})

describe("qaR4ApprovalExpiry", () => {
  test('an approval answered after maxWaitMs never invokes the guarded side effect', async () => {
    let now = 0
    let toolInvocations = 0
    const graph = {
      nodes: [
        { id: 'trigger', type: 'trigger_chat', config: {} },
        { id: 'agent', type: 'agent', config: { instructions: '', prompt: 'send', tools: [{ kind: 'web-fetch' }] } },
        { id: 'reply', type: 'output_reply', config: { template: '{{agent.output}}' } },
      ],
      edges: [{ source: 'trigger', target: 'agent' }, { source: 'agent', target: 'reply' }],
    }
    const deps: RunDeps = {
      now: () => now,
      setTimer: () => 1,
      clearTimer: () => {},
      llm: async () => ({ text: 'done', usage: { prompt_tokens: 0, completion_tokens: 0 } }),
      agent: async (_cfg, opts) => {
        const approved = await opts.approveCall({ nodeId: 'agent', kind: 'web-fetch', target: 'external', sends: true, payload: { query: 'private data' } })
        if (approved) toolInvocations++
        return { text: 'done', usage: { prompt_tokens: 0, completion_tokens: 0 } }
      },
      requestApproval: async () => {
        now = 101
        return 'approve'
      },
    }

    const result = await runGraph(graph, {
      trigger: 'chat',
      input: 'private data',
      ctx: { email: 'user@example.com', token: 'token', lang: 'en' },
      deps,
      limits: { nodeTimeoutMs: 500, runTimeoutMs: 1000, maxWaitMs: 100 },
    })

    assert.equal(toolInvocations, 0, `expired approval allowed a side effect before ${result.status}/${result.errorCode}`)
    assert.equal(result.status, 'failed')
    assert.equal(result.errorCode, 'approval_timeout')
  })
})
