// item 11 / T3: the model↔tool loop, extracted from server/domains/chat/turn.ts with no behaviour change. The turn tests
// (turn.test.ts, turnHeadless.test.ts, the route suites) are the parity net for chat, continue and regenerate;
// these pin the loop's own contract with the model and the tool invoker injected.
import test from 'node:test'
import assert from 'node:assert/strict'
import { runModelToolLoop } from './modelToolLoop.ts'
import { toolCallLabel } from './turn.ts'
import { toolCallLabel as labelFromModule } from './toolLabels.ts'

type Chunk = { delta?: string; toolCalls?: unknown[]; usage?: { prompt_tokens: number; completion_tokens: number }; finishReason?: string }

function fakeRes() {
  return { writableEnded: false }
}

function scripted(rounds: Chunk[][], seen: { tools: unknown[] } = { tools: [] }) {
  let i = 0
  return {
    seen,
    streamChat: async function* (_token: string, _model: string, _msgs: unknown[], opts: { tools?: unknown }) {
      seen.tools.push(opts.tools ?? null)
      for (const c of rounds[Math.min(i, rounds.length - 1)]!) yield c
      i++
    },
  }
}

const call = (id: string, name: string, args: unknown) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })

function params(over: Record<string, unknown> = {}) {
  const events: Record<string, unknown>[] = []
  return {
    events,
    p: {
      req: { token: 't', email: 'a@example.com' },
      res: fakeRes(),
      send: (e: Record<string, unknown>) => events.push(e),
      model: 'm',
      temperature: 0.2,
      reasoningEffort: null,
      apiMessages: [{ role: 'user', content: 'oi' }] as unknown[],
      toolDefs: [{ type: 'function', function: { name: 'echo' } }] as unknown[] | null,
      toolResolvers: new Map([['echo', { kind: 'python' }]]),
      sessionId: null,
      chartState: null,
      lang: 'pt',
      signal: undefined as AbortSignal | undefined,
      ...over,
    },
  }
}

test('toolCallLabel moved to toolLabels.ts and is still exported by turn.ts (same function)', () => {
  assert.equal(toolCallLabel, labelFromModule)
})

test('a tool round then a final round: marker in the display answer, plain content to the model, events in order', async () => {
  const { streamChat } = scripted([[{ toolCalls: [call('c1', 'echo', { code: 'print(1)' })] }], [{ delta: 'feito', usage: { prompt_tokens: 3, completion_tokens: 2 } }]])
  const { p, events } = params()
  const invoked: unknown[] = []
  const invokeTool = async (_t: string, _r: unknown, args: unknown) => {
    invoked.push(args)
    return { resultText: '42' }
  }
  const out = await runModelToolLoop(p, { streamChat, invokeTool })
  assert.deepEqual(invoked, [{ code: 'print(1)' }])
  assert.equal(out.answer, '\n\n{{toolcall:c1}}\n\nfeito')
  assert.deepEqual(out.toolCallIds, ['c1'])
  assert.equal(out.toolTrace.length, 1)
  assert.equal(out.toolTrace[0]!.result, '42')
  assert.deepEqual(out.usage, { prompt_tokens: 3, completion_tokens: 2 })
  assert.equal(out.stoppedEarly, null)
  assert.equal(out.error, null)
  assert.deepEqual(events.map((e) => e.type), ['tool_call', 'tool_result', 'token'])
  // the model's history gets the assistant tool_calls and the tool result, never the chip marker
  const roles = (p.apiMessages as { role: string; content?: string }[]).map((m) => m.role)
  assert.deepEqual(roles, ['user', 'assistant', 'tool'])
})

test('a model forged {{toolcall:…}} marker is stripped from the display text', async () => {
  const { streamChat } = scripted([[{ delta: 'x {{toolcall:evil}} y' }]])
  const { p } = params({ toolDefs: null })
  const out = await runModelToolLoop(p, { streamChat, invokeTool: async () => ({ resultText: '' }) })
  assert.ok(!out.answer.includes('{{toolcall:evil}}'))
})

test('the same call 3 times forces a synthesis round without tools and flags stoppedEarly=loop', async () => {
  const same = [{ toolCalls: [call('a', 'echo', { q: 1 })] }]
  const seen = { tools: [] as unknown[] }
  const { streamChat } = scripted([same, [{ toolCalls: [call('b', 'echo', { q: 1 })] }], [{ toolCalls: [call('c', 'echo', { q: 1 })] }], [{ delta: 'fim' }]], seen)
  const { p } = params()
  const out = await runModelToolLoop(p, { streamChat, invokeTool: async () => ({ resultText: 'ok' }) })
  assert.equal(out.stoppedEarly, 'loop')
  assert.equal(seen.tools.length, 4)
  assert.equal(seen.tools[3], null)
  assert.ok(seen.tools[0])
  assert.ok((p.apiMessages as { role: string }[]).some((m) => m.role === 'system'))
})

test('a tool that throws becomes an error result the model sees; the loop continues', async () => {
  const { streamChat } = scripted([[{ toolCalls: [call('c1', 'echo', {})] }], [{ delta: 'ok' }]])
  const { p } = params()
  const out = await runModelToolLoop(p, { streamChat, invokeTool: async () => { throw new Error('boom') } })
  assert.equal(out.toolTrace[0]!.status, 'error')
  assert.equal(out.toolTrace[0]!.result, 'ERROR: boom')
  assert.equal(out.error, null)
})

test('an unknown tool name is an error result, not a crash', async () => {
  const { streamChat } = scripted([[{ toolCalls: [call('c1', 'nope', {})] }], [{ delta: 'ok' }]])
  const { p } = params()
  const out = await runModelToolLoop(p, { streamChat, invokeTool: async () => ({ resultText: '' }) })
  assert.match(out.toolTrace[0]!.result, /ERROR/)
})

test('a model failure ends the loop with `error` set and an error event', async () => {
  const streamChat = async function* () {
    throw new Error('gateway down')
    yield {} as Chunk
  }
  const { p, events } = params({ toolDefs: null })
  const out = await runModelToolLoop(p, { streamChat, invokeTool: async () => ({ resultText: '' }) })
  assert.equal(out.error?.message, 'gateway down')
  assert.ok(events.some((e) => e.type === 'error'))
})

test('an aborted signal ends the loop cancelled, with no error event', async () => {
  const ac = new AbortController()
  const streamChat = async function* () {
    yield { delta: 'parc' }
    ac.abort()
    throw new Error('aborted')
  }
  const { p, events } = params({ toolDefs: null, signal: ac.signal })
  const out = await runModelToolLoop(p, { streamChat, invokeTool: async () => ({ resultText: '' }) })
  assert.equal(out.cancelled, true)
  assert.equal(out.error, null)
  assert.ok(!events.some((e) => e.type === 'error'))
  assert.equal(out.answer, 'parc')
})
