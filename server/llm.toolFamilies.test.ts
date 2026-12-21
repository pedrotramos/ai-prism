// sched-intent: "any model". Every catalog family receives the SAME tools, in a shape its endpoint accepts. Probed live on ws3 (2026-12-18, docs in the PR):
//   - GPT-6.1 Terra / GPT-6 Luna / GPT-5.6 (all): chat/completions accepts function tools only with reasoning_effort:'none' (the default reasoning answers 400
//     "Function tools with reasoning_effort are not supported"); the app swallowed that 400 and silently re-sent the turn WITHOUT tools.
//   - GPT-6.1 Sol / GPT-6 Astra: 'none' is not a value either, so function tools exist only on /serving-endpoints/responses.
//   - Claude, Gemini, Kimi, GLM, Grok, Llama, Qwen: tools on chat/completions as before.
//
//   node --test server/llm.toolFamilies.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

type Loose = any
process.env.DATABRICKS_HOST = 'https://gateway.invalid'
process.env.SCHEDULES_ENABLED = '1'
const llm: Loose = await import('./llm.ts')
const { MODELS, streamChat } = llm
const { scheduleToolDef } = (await import('./domains/schedules/scheduleTool.ts')) as Loose

const { def } = scheduleToolDef()
const tools = [def]
const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'Agende isso a cada hora' }]
const chatModels = MODELS.filter((m: Loose) => (m.modality || 'chat') === 'chat' && m.tools)

async function sent(model: string, messages: Loose[] = msgs, opts: Loose = {}, sse = 'data: [DONE]\n\n'): Promise<{ url: string; body: Loose; chunks: Loose[] }> {
  const real = globalThis.fetch
  let url = ''
  let body: Loose = {}
  globalThis.fetch = (async (u: string, init: Loose) => {
    url = String(u)
    body = JSON.parse(String(init?.body))
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as Loose
  const chunks: Loose[] = []
  try {
    for await (const c of streamChat('tok', model, messages, { tools, temperature: 0.7, ...opts })) chunks.push(c)
  } finally {
    globalThis.fetch = real
  }
  return { url, body, chunks }
}

test('every tool-capable catalog model carries propose_schedule in a shape its endpoint accepts', async () => {
  assert.ok(chatModels.length >= 15)
  for (const m of chatModels) {
    const { url, body } = await sent(m.id)
    if (m.toolsViaResponses) {
      assert.match(url, /\/serving-endpoints\/responses$/, m.id)
      assert.equal(body.tools[0].name, 'propose_schedule', m.id)
      assert.equal(body.tools[0].type, 'function', m.id)
      assert.ok(body.tools[0].parameters, m.id)
    } else {
      assert.match(url, /\/serving-endpoints\/chat\/completions$/, m.id)
      assert.equal(body.tools[0].function.name, 'propose_schedule', m.id)
    }
    // the only reasoning value the gateway lets a GPT chat/completions turn carry together with function tools is 'none'
    if (/gpt-/.test(m.id) && !m.toolsViaResponses) assert.equal(body.reasoning_effort, 'none', `${m.id} must send reasoning_effort:none with tools`)
  }
})

test('the GPT-6 / GPT-5.6 families are flagged: Sol and Astra via Responses, the rest via reasoning_effort:none', () => {
  const by = (id: string) => MODELS.find((m: Loose) => m.id === id)
  for (const id of ['databricks-gpt-6-1-sol', 'databricks-gpt-6-astra']) assert.equal(by(id).toolsViaResponses, true, id)
  for (const id of ['databricks-gpt-6-1-terra', 'databricks-gpt-6-luna', 'databricks-gpt-5-6-sol', 'databricks-gpt-5-6-terra', 'databricks-gpt-5-6-luna']) assert.equal(by(id).toolsReasoningNone, true, id)
})

test('a user-chosen effort cannot re-break tools: with tools the GPT chat/completions body keeps reasoning_effort:none', async () => {
  const { body } = await sent('databricks-gpt-6-1-terra', msgs, { reasoningEffort: 'high' })
  assert.equal(body.reasoning_effort, 'none')
})

test('without tools the body is unchanged (no reasoning_effort forced on a plain GPT turn)', async () => {
  const { body } = await sent('databricks-gpt-6-1-terra', msgs, { tools: undefined })
  assert.equal('reasoning_effort' in body, false)
})

// ---- the Responses adapter (Sol / Astra) -------------------------------------------------------------------------------------------------------------------

const sse = (...events: Loose[]) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')

test('Responses adapter: messages become input items, tool history becomes function_call / function_call_output', async () => {
  const history = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'preço do BTC' },
    { role: 'assistant', content: 'vou buscar', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"btc"}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'US$ 100.000' },
    { role: 'user', content: 'e agende' },
  ]
  const { body } = await sent('databricks-gpt-6-1-sol', history)
  assert.equal(body.model, 'databricks-gpt-6-1-sol')
  assert.equal(body.stream, true)
  const items: Loose[] = body.input
  assert.deepEqual(items[0], { role: 'system', content: 'sys' })
  assert.equal(items.find((i) => i.type === 'function_call').call_id, 'call_1')
  assert.equal(items.find((i) => i.type === 'function_call').name, 'web_search')
  assert.deepEqual(items.find((i) => i.type === 'function_call_output'), { type: 'function_call_output', call_id: 'call_1', output: 'US$ 100.000' })
  assert.equal(items[items.length - 1].role, 'user')
  assert.equal(body.max_output_tokens > 0, true)
  assert.equal('temperature' in body, false)
})

test('Responses adapter: text deltas, a function call and the usage come back as the chat chunks the tool loop reads', async () => {
  const stream = sse(
    { type: 'response.output_text.delta', delta: 'Vou ' },
    { type: 'response.output_text.delta', delta: 'agendar.' },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'call_9', name: 'propose_schedule', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"name":' },
    { type: 'response.function_call_arguments.done', output_index: 1, arguments: '{"name":"BTC","prompt":"p","frequency":"hourly"}' },
    { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 120, output_tokens: 33 } } }
  )
  const { chunks } = await sent('databricks-gpt-6-1-sol', msgs, {}, stream)
  assert.equal(chunks.filter((c) => c.delta).map((c) => c.delta).join(''), 'Vou agendar.')
  const last = chunks[chunks.length - 1]
  assert.deepEqual(last.usage, { prompt_tokens: 120, completion_tokens: 33 })
  assert.equal(last.toolCalls.length, 1)
  assert.equal(last.toolCalls[0].id, 'call_9')
  assert.equal(last.toolCalls[0].function.name, 'propose_schedule')
  assert.equal(JSON.parse(last.toolCalls[0].function.arguments).frequency, 'hourly')
  assert.equal(last.finishReason, 'tool_calls')
})
