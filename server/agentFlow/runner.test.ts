// item 11 / T3: runGraph — order, branches, the §2 caps (driven by an injected clock), approval, cancel.
// The assertions count calls and events; none reads wall time.
import test from 'node:test'
import assert from 'node:assert/strict'
import { runGraph } from './runner.ts'
import type { RunDeps } from './runner.ts'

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
const base = { trigger: 'manual' as const, input: 'oi', ctx: { email: 'a@x.com', token: 't', lang: 'pt' as const } }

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

test('the signal handed to a node is aborted when the node exceeds its budget (real timer, short budget)', async () => {
  const d = deps()
  let sawAbort = false
  d.llm = (cfg, o) =>
    new Promise((_res, rej) => {
      o.signal.addEventListener('abort', () => {
        sawAbort = true
        rej(new Error('aborted'))
      })
    })
  const r = await runGraph(g([{ id: 't', type: 'trigger_manual' }, llm('a'), out('o', 'x')], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }]), { ...base, deps: d, limits: { nodeTimeoutMs: 20 } })
  assert.equal(sawAbort, true)
  assert.equal(r.errorCode, 'node_timeout')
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

test('after a per-call approval the node timeout resumes with what was left: a node that then hangs still fails node_timeout', async () => {
  const d = deps({
    requestApproval: async () => (await new Promise((r) => setTimeout(r, 60)), 'approve' as const),
    agent: async (_cfg, o) => {
      await o.approveCall({ nodeId: 'a', kind: 'web-fetch', target: null, sends: true, payload: {} })
      await new Promise((_res, rej) => o.signal.addEventListener('abort', () => rej(new Error('aborted'))))
      return { text: 'x', usage: { prompt_tokens: 0, completion_tokens: 0 } }
    },
  })
  const gr = g([{ id: 't', type: 'trigger_chat' }, { id: 'a', type: 'agent', config: { instructions: 'i', prompt: 'p', tools: [] } }, out('o', 'x')], [{ source: 't', target: 'a' }, { source: 'a', target: 'o' }])
  const r = await runGraph(gr, { ...base, trigger: 'chat', deps: d, limits: { nodeTimeoutMs: 20, runTimeoutMs: 5000 } })
  assert.equal(r.status, 'failed')
  assert.equal(r.errorCode, 'node_timeout')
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
